//! The remit command line. What it asks the server comes from the contract. Only signing in
//! and out is written here.

#[path = "../../../build/rust-client/mod.rs"]
mod api;
mod oauth;
mod store;

use api::client::GetConfig;
use api::http::{Client, Error};
use api::runtime::visible;
use clap::{Arg, ArgAction, ArgMatches, Command};
use clap_complete::Shell;
use serde_json::json;
use std::io::Write;
use std::process::ExitCode;
use store::{Place, SignIn};

const ENVIRONMENT: &str = "\
A script can use a token of its own, which `remit login --print` prints:
  REMIT_TOKEN   The token to use, instead of the sign-in on this computer
  REMIT_SERVER  The address of the server that the token is for";

/// The field of the contract that erases mail for good.
const PERMANENT: &str = "permanent";

const CERTIFICATE: &str = "\
A server of your own signs its own certificate, unless you chose another way.
This computer has to trust it once, as your browser does:
  1. Run `remit cert` on the server. It writes the file reader-root.crt.
  2. Copy that file to this computer in a way you trust, such as scp.
  3. Add it to the certificates that this computer trusts.
     On macOS:
       sudo security add-trusted-cert -d \\
         -k /Library/Keychains/System.keychain reader-root.crt
     On Debian and Ubuntu:
       sudo cp reader-root.crt /usr/local/share/ca-certificates/
       sudo update-ca-certificates
     On Fedora and Arch:
       sudo trust anchor reader-root.crt";

/// Why a command stops, for a person.
struct Failure {
    text: String,
    code: ExitCode,
}

impl From<String> for Failure {
    fn from(text: String) -> Self {
        let code = ExitCode::FAILURE;
        Self { text, code }
    }
}

impl<R: std::fmt::Debug> From<Error<R>> for Failure {
    fn from(error: Error<R>) -> Self {
        let code = error.exit_code();
        let text = error.to_string();
        Self { text, code }
    }
}

/// Where the commands go, and with which token.
struct Session {
    server: String,
    api: String,
    place: Place,
    token: String,
}

fn main() -> ExitCode {
    match run(&command().get_matches()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(Failure { text, code }) => {
            eprintln!("{text}");
            code
        }
    }
}

fn command() -> Command {
    Command::new("remit")
        .version(env!("CARGO_PKG_VERSION"))
        .about("Read and manage your remit mail and calendar")
        .after_help(ENVIRONMENT)
        .subcommand_required(true)
        .arg_required_else_help(true)
        .subcommands(own_commands())
        .subcommands(api::cli::subcommands().into_iter().map(without_yes))
}

/// Leaves `--yes` out of the help of a command that can erase mail for good.
fn without_yes(command: Command) -> Command {
    let command = command.mut_subcommands(without_yes);
    let can_erase = command.get_arguments().any(|own| own.get_id() == PERMANENT);
    match can_erase {
        true => command.mut_arg("yes", |yes| yes.hide(true)),
        false => command,
    }
}

fn can_erase(command: &api::cli::Command) -> bool {
    let mut arguments = command.arguments.iter();
    arguments.any(|own| own.name == PERMANENT)
}

fn needs_a_person(command: &api::cli::Command) -> Failure {
    let name = command.name.join(" ");
    Failure {
        text: format!(
            "{name} can erase mail for good, so a person has to say yes in a terminal, \
             and --yes doesn't count. Nothing was sent."
        ),
        code: 2.into(),
    }
}

fn own_commands() -> [Command; 4] {
    let flag = |name, help| {
        Arg::new(name)
            .long(name)
            .action(ArgAction::SetTrue)
            .help(help)
    };
    let server = Arg::new("server").help(
        "The address where you open remit, such as mail.example.org. \
         Without one it is the server you signed in to before",
    );
    let print = "Print a token for a script, and keep nothing on this computer";
    let shell = Arg::new("shell").required(true);
    [
        Command::new("login")
            .about("Sign in to your remit server, by approving a code in the app")
            .args([server, flag("print", print)])
            .after_long_help(CERTIFICATE),
        Command::new("logout").about("Sign out, on the server and on this computer"),
        Command::new("status")
            .about("Show where you are signed in, and whether the server still accepts it")
            .arg(flag("json", "Print it as JSON")),
        Command::new("completion")
            .about("Print the script that lets your shell complete the commands")
            .arg(shell.value_parser(clap::value_parser!(Shell))),
    ]
}

fn run(matches: &ArgMatches) -> Result<(), Failure> {
    if let Some((command, arguments)) = api::cli::find(matches) {
        if can_erase(command) && arguments.get_flag("yes") {
            return Err(needs_a_person(command));
        }
        let session = session()?.ok_or_else(not_signed_in)?;
        let client = Client::new(&session.api, Some(&session.token));
        return wait(command.run(&client, arguments)).map_err(|error| match &error {
            // Without a terminal it would say to add `--yes`.
            Error::Invalid(reason) if can_erase(command) && reason.contains("--yes") => {
                needs_a_person(command)
            }
            _ => session.explain(error),
        });
    }
    match matches.subcommand() {
        Some(("login", arguments)) => login(arguments),
        Some(("logout", _)) => logout(),
        Some(("status", arguments)) => status(arguments.get_flag("json")),
        Some(("completion", arguments)) => completion(arguments),
        _ => unreachable!("clap knows no other command"),
    }
}

/// Only requests run in here. The keyring starts a runtime of its own, and that panics
/// inside another one.
fn wait<T>(work: impl Future<Output = T>) -> T {
    let mut runtime = tokio::runtime::Builder::new_current_thread();
    let runtime = runtime.enable_all().build().expect("the runtime starts");
    runtime.block_on(work)
}

fn environment(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|value| !value.is_empty())
}

fn session() -> Result<Option<Session>, Failure> {
    let Some(token) = environment("REMIT_TOKEN") else {
        if environment("REMIT_SERVER").is_some() {
            let text = "REMIT_SERVER needs a token. Put it in REMIT_TOKEN, or leave REMIT_SERVER \
                        out to use the sign-in on this computer.";
            return Err(text.to_owned().into());
        }
        let Some(sign_in) = store::sign_in()? else {
            return Ok(None);
        };
        let found = store::token(&sign_in)?;
        return Ok(found.map(|(token, place)| Session {
            server: sign_in.server,
            api: sign_in.api,
            place,
            token,
        }));
    };
    let (server, api) = match (environment("REMIT_SERVER"), store::sign_in()?) {
        (Some(address), _) => {
            let server = oauth::address(&address)?;
            let api = wait(oauth::Door::find(&server))?.api;
            (server, api)
        }
        (None, Some(sign_in)) => (sign_in.server, sign_in.api),
        (None, None) => {
            let text = "REMIT_TOKEN needs a server. Put its address in REMIT_SERVER.";
            return Err(text.to_owned().into());
        }
    };
    Ok(Some(Session {
        server,
        api,
        place: Place::Environment,
        token,
    }))
}

fn is_signed_out<R>(error: &Error<R>) -> bool {
    matches!(error, Error::Refused { reply, .. } if reply.status == 401)
}

impl Session {
    /// Says how to sign in again when the server doesn't accept the token any more.
    fn explain<R: std::fmt::Debug>(&self, error: Error<R>) -> Failure {
        let is_signed_out = is_signed_out(&error);
        let mut failure = Failure::from(error);
        if is_signed_out {
            let server = &self.server;
            failure.text += &match self.place {
                Place::Environment => format!(
                    "\n{server} doesn't accept the token in REMIT_TOKEN. \
                     Get a new one with: remit login {server} --print"
                ),
                _ => format!(
                    "\nYou are signed out of {server}. Sign in again with: remit login {server}"
                ),
            };
        }
        failure
    }
}

fn not_signed_in() -> Failure {
    let text = "You aren't signed in. Sign in with: remit login <address of your remit server>";
    text.to_owned().into()
}

fn login(arguments: &ArgMatches) -> Result<(), Failure> {
    let before = store::sign_in()?;
    let server = match (arguments.get_one::<String>("server"), &before) {
        (Some(address), _) => oauth::address(address)?,
        (None, Some(before)) => before.server.clone(),
        (None, None) => return Err(not_signed_in()),
    };
    let door = wait(oauth::Door::find(&server))?;
    let (client_id, token) = wait(door.sign_in())?;
    if arguments.get_flag("print") {
        println!("{token}");
        eprintln!(
            "This token works until you disconnect it in the app, under Settings, Connected apps.\n\
             A script finds it in REMIT_TOKEN, and needs REMIT_SERVER={server} too."
        );
        return Ok(());
    }
    if let Some(before) = before
        && let Err(reason) = sign_out(&before)
    {
        eprintln!("{reason}");
    }
    let sign_in = SignIn {
        server,
        api: door.api,
        client_id,
    };
    let place = store::save(&sign_in, &token)?;
    eprintln!("You are signed in to {}, {place}.", sign_in.server);
    Ok(())
}

fn logout() -> Result<(), Failure> {
    let Some(sign_in) = store::sign_in()? else {
        eprintln!("You weren't signed in.");
        return Ok(());
    };
    sign_out(&sign_in)?;
    eprintln!("You are signed out of {}.", sign_in.server);
    Ok(())
}

/// Ends a sign-in on the server and here. When one of them fails it still does the other.
fn sign_out(sign_in: &SignIn) -> Result<(), String> {
    let server = &sign_in.server;
    let told = store::token(sign_in).and_then(|found| match found {
        Some((token, _)) => wait(async {
            let door = oauth::Door::find(server).await?;
            door.sign_out(&sign_in.client_id, &token).await
        }),
        None => Err("The token of your sign-in is gone from this computer.".to_owned()),
    });
    let forgotten = store::forget(sign_in);
    let Err(reason) = told else {
        return forgotten;
    };
    let here = match forgotten {
        Ok(()) => "This computer has forgotten your sign-in.".to_owned(),
        Err(reason) => reason,
    };
    Err(format!(
        "{reason}\n{here}\n{server} still has your sign-in. \
         Disconnect it in the app, under Settings, Connected apps."
    ))
}

fn status(is_json: bool) -> Result<(), Failure> {
    let session = session()?;
    if session.is_none() && is_json {
        println!("{}", json!({ "signedIn": false }));
    }
    let session = session.ok_or_else(not_signed_in)?;
    let client = Client::new(&session.api, Some(&session.token));
    let answer = wait(client.send(&GetConfig {}));
    let Session { server, place, .. } = &session;
    // Any other error doesn't say whether the sign-in still works.
    let is_known = answer.is_ok() || answer.as_ref().is_err_and(is_signed_out);
    if is_json && is_known {
        println!(
            "{}",
            json!({ "server": server, "signedIn": answer.is_ok() })
        );
    }
    let config = answer.map_err(|error| session.explain(error))?;
    if !is_json {
        println!("You are signed in to {server}, {place}.");
        for account in config.accounts {
            println!("  {}", visible(&account.email));
        }
    }
    Ok(())
}

fn completion(arguments: &ArgMatches) -> Result<(), Failure> {
    let shell = arguments.get_one::<Shell>("shell").expect("it is required");
    let mut script = Vec::new();
    clap_complete::generate(*shell, &mut command(), "remit", &mut script);
    let written = std::io::stdout().write_all(&script);
    written.map_err(|error| error.to_string().into())
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_command_that_can_erase_mail_is_known_by_its_field() {
        for name in [["messages", "delete"], ["folders", "delete"]] {
            let mut commands = super::api::commands::COMMANDS.iter();
            assert!(commands.any(|own| own.name == name && super::can_erase(own)));
        }
    }

    /// A new operation can get a name that is taken here.
    #[test]
    fn no_command_of_the_contract_has_a_name_from_here() {
        for own in super::own_commands() {
            let generated = super::api::cli::subcommands();
            let mut names = generated.iter().map(clap::Command::get_name);
            assert!(names.all(|name| name != own.get_name()), "{own}");
        }
    }
}

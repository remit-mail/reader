//! The remit command line. What it asks the server comes from the contract. Written here are
//! signing in and out, finding, reading, writing, sending and moving mail, saving a copy of all
//! of it, and the question before something is erased.

#[path = "../../../build/rust-client/mod.rs"]
mod api;
mod compose;
mod edit;
mod export;
mod files;
mod last;
mod mail;
mod names;
mod numbers;
mod oauth;
mod outbox;
mod store;
mod tidy;
mod upgrade;
mod writing;

use api::client::{ExportConfig, GetConfig, GetMailbox, ListAccountOpenChanges};
use api::http::{Client, Error, Operation, Reply};
use api::runtime::visible;
use api::types::{AccountOpenChange, Uuid};
use clap::error::ErrorKind;
use clap::{Arg, ArgAction, ArgMatches, Command};
use clap_complete::Shell;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::ffi::OsString;
use std::io::Write;
use std::path::Path;
use std::process::ExitCode;
use store::{Place, SignIn};

/// The release says which day it is from. A build of your own doesn't.
const VERSION: &str = match option_env!("REMIT_VERSION") {
    Some(version) => version,
    None => env!("CARGO_PKG_VERSION"),
};

const ENVIRONMENT: &str = "\
A script can use a token of its own, which `remit login --print` prints:
  REMIT_TOKEN   The token to use, instead of the sign-in on this computer
  REMIT_SERVER  The address of the server that the token is for";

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
#[derive(Debug)]
struct Failure {
    text: String,
    code: ExitCode,
}

impl Failure {
    fn wrong_use(text: String) -> Self {
        let code = 2.into();
        Self { text, code }
    }
}

impl std::fmt::Display for Failure {
    fn fmt(&self, to: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        to.write_str(&self.text)
    }
}

impl std::error::Error for Failure {}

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
    let matches = match command().try_get_matches() {
        Ok(matches) => matches,
        Err(error) => {
            // A lookup in the middle of the arguments, which has a reason and a code of its own.
            let source = std::error::Error::source(&error);
            if let Some(failure) = source.and_then(|source| source.downcast_ref::<Failure>()) {
                eprintln!("{failure}");
                return failure.code;
            }
            let _ = error.print();
            let typed = std::env::args_os().skip(1);
            let typed: Vec<_> = typed
                .map(|word| word.to_string_lossy().into_owned())
                .collect();
            if let Some(now) = renamed(error.kind(), &typed) {
                eprintln!("\nThis is another command now: remit {now}");
            }
            return if error.use_stderr() {
                ExitCode::from(2)
            } else {
                ExitCode::SUCCESS
            };
        }
    };
    match run(&matches) {
        Ok(()) => ExitCode::SUCCESS,
        Err(Failure { text, code }) => {
            eprintln!("{text}");
            code
        }
    }
}

fn command() -> Command {
    let hide = |option: Arg| option.hide(true);
    let command = Command::new("remit")
        .version(VERSION)
        .about("Read and manage your remit mail and calendar")
        .after_help(ENVIRONMENT)
        .subcommand_required(true)
        .arg_required_else_help(true)
        .subcommands(own_commands())
        .subcommands(mail::commands())
        .subcommands(compose::commands())
        .subcommand(edit::command())
        .subcommands(outbox::commands())
        .subcommands(tidy::commands())
        .subcommands(api::cli::subcommands().into_iter().map(take_addresses))
        // Only the app makes and mails something in one request. The server refuses these.
        .mut_subcommand("drafts", |drafts| {
            drafts.mut_subcommand("create", |create| create.mut_arg("send-immediately", hide))
        })
        .mut_subcommand("events", |events| {
            events.mut_subcommand("create", |create| create.mut_arg("attendees", hide))
        })
        // Only a person can answer this, in the app. The server refuses it too.
        .mut_subcommand("accounts", |accounts| {
            accounts.mut_subcommand("update", |update| {
                update
                    .mut_arg("outside-classification", hide)
                    .mut_arg("outside-classification-base-url", hide)
            })
        })
        .mut_subcommand("accounts", |accounts| {
            let accounts =
                accounts.about("List your mail accounts, or add, change and remove them");
            accounts
                .subcommand_required(false)
                .arg_required_else_help(false)
        })
        // The settings are one file, the same as from `remit config save` on a server.
        .mut_subcommand("config", |config| {
            config
                .mut_subcommand("export", |export| {
                    let export = export.mut_arg("json", hide);
                    export.after_help("Save them with: remit config export > remit.json")
                })
                .mut_subcommand("import", |import| {
                    import.mut_arg("document", |document| {
                        document.value_name("file").value_parser(settings).help(
                            "The file that `remit config export` made, or - for standard input",
                        )
                    })
                })
        });
    let command = mail::add_to_attachments(command);
    export::add_to_generated(tidy::add_to_generated(command))
}

/// Lets every command of the contract that wants the id of an account take its address too.
fn take_addresses(command: Command) -> Command {
    let command = command.mut_args(|own| {
        let is_id = own.get_id().as_str().ends_with("account-id");
        // The argument that clears one takes no value.
        if !is_id || !own.get_action().takes_values() {
            return own;
        }
        let has_help = own
            .get_help()
            .is_some_and(|help| !help.to_string().is_empty());
        let own = own.value_parser(account_id);
        match has_help {
            true => own,
            false => own.help("The address of the account, or its id"),
        }
    });
    command.mut_subcommands(take_addresses)
}

/// Looks an address up while the arguments are read, because standard input can be one of them
/// and can't be read a second time.
fn account_id(typed: &str) -> Result<Value, Failure> {
    if !typed.contains('@') {
        return Ok(typed.into());
    }
    let session = session()?.ok_or_else(not_signed_in)?;
    let names = wait(names::Names::of_accounts(&session, &session.client()))?;
    Ok(names.account(typed)?.account_id.0.clone().into())
}

fn settings(path: &str) -> Result<Value, String> {
    let text = writing::text_of(path).map_err(|failure| failure.text)?;
    serde_json::from_str(&text).map_err(|error| format!("it isn't a file with settings: {error}"))
}

/// The commands that a server had before this program, and what does the same now.
const BEFORE: [(&str, &str); 7] = [
    ("accounts add", "accounts create"),
    ("accounts test", "accounts test-connection"),
    ("sync", "sync start <account>"),
    ("filters", "filters list <account>"),
    (
        "folder-role",
        "folders role <account> <role> --mailbox-id <folder-id>",
    ),
    ("config import --apply", IMPORT),
    ("config import --merge", IMPORT),
];
const IMPORT: &str = "config import --document <file> --mode apply [--on-existing merge]";

fn renamed(kind: ErrorKind, typed: &[String]) -> Option<&'static str> {
    let is_old = |before: &str| {
        let is_wrong = match before.contains("--") {
            true => kind == ErrorKind::UnknownArgument,
            false => kind == ErrorKind::InvalidSubcommand,
        };
        let words: Vec<_> = before.split(' ').collect();
        is_wrong && typed.len() >= words.len() && words.iter().zip(typed).all(|(a, b)| a == b)
    };
    let found = BEFORE.iter().find(|(before, _)| is_old(before));
    found.map(|(_, now)| *now)
}

fn own_commands() -> [Command; 5] {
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
        Command::new("upgrade").about("Replace this program with the newest one"),
    ]
}

fn run(matches: &ArgMatches) -> Result<(), Failure> {
    if let Some(("accounts", own)) = matches.subcommand()
        && own.subcommand().is_none()
    {
        return run(&command().get_matches_from(["remit", "accounts", "list"]));
    }
    if let Some((command, arguments)) = api::cli::find(matches) {
        let session = session()?.ok_or_else(not_signed_in)?;
        let client = session.client();
        if command.name == ["config", "export"] {
            let exported = wait(session.send(&client, &ExportConfig {}))?;
            let text = serde_json::to_string_pretty(&exported.document).expect("it is plain JSON");
            return mail::tell(&mail::json_text(&text));
        }
        let run = |arguments: &ArgMatches| {
            wait(command.run(&client, arguments)).map_err(|error| session.explain(error))
        };
        let Some(confirmation) = confirmation(&session, command, arguments)? else {
            return run(arguments);
        };
        let typed = with_confirmation(std::env::args_os(), command.name.len(), confirmation);
        let matches = self::command().get_matches_from(typed);
        let (_, arguments) = api::cli::find(&matches).expect("it is the same command");
        return run(arguments);
    }
    match matches.subcommand() {
        Some(("login", arguments)) => login(arguments),
        Some(("logout", _)) => logout(),
        Some(("status", arguments)) => status(arguments.get_flag("json")),
        Some(("completion", arguments)) => completion(arguments),
        Some(("upgrade", _)) => Err(upgrade::upgrade().into()),
        Some((name, arguments)) => {
            let session = session()?.ok_or_else(not_signed_in)?;
            match name {
                "export" => wait(export::run(&session, arguments)),
                "move" | "trash" | "erase" | "undo" | "labels" => {
                    wait(tidy::run(&session, name, arguments))
                }
                _ => wait(mail::run(&session, name, arguments)),
            }
        }
        None => unreachable!("clap asks for a command"),
    }
}

/// What the server wants to hear before it erases something for good. A person sees it above
/// the question that the command asks, and `--force` only skips that question: when it is no
/// longer right, the server refuses.
/// A mail account can need a second one, for its open calendar changes.
fn confirmation(
    session: &Session,
    command: &api::cli::Command,
    arguments: &ArgMatches,
) -> Result<Option<Confirmation>, Failure> {
    let value = |name| arguments.get_one::<Value>(name);
    let text = |name| value(name).and_then(Value::as_str).unwrap_or_default();
    let is_erasing = matches!(
        command.name,
        ["messages" | "folders" | "accounts", "delete"] | ["accounts", "remove-sign-in"]
    );
    if !is_erasing || value("confirmation").is_some() {
        return Ok(None);
    }
    let is_folder = command.name[0] == "folders";
    let is_on = |permanent: Option<&Value>| permanent == Some(&Value::Bool(true));
    if is_folder && !is_on(value("permanent")) {
        return Ok(Some(Confirmation::of("0".to_owned())));
    }
    // Nobody can answer, so the command stops at its question by itself.
    if !arguments.get_flag("force") && !mail::can_ask() {
        return Ok(None);
    }
    // One of its own, because the connections of a client end with the runtime that made them.
    let client = session.client();
    let (what, confirmation) = match command.name[0] {
        "messages" => {
            let input = arguments.get_one::<String>("input");
            // A pipe can be read only once, and the command reads it. The server then asks for
            // `--confirmation`.
            if input.is_some_and(|path| !Path::new(path).is_file()) {
                return Ok(None);
            }
            let input = input.and_then(|path| std::fs::read_to_string(path).ok());
            // The command itself says what is wrong with the file.
            let body: Value = input
                .and_then(|text| serde_json::from_str(&text).ok())
                .unwrap_or_default();
            if !is_on(value("permanent").or_else(|| body.get("permanent"))) {
                return Ok(None);
            }
            let ids: BTreeSet<_> = match arguments.get_many::<Value>("message-ids") {
                Some(ids) => ids.filter_map(Value::as_str).collect(),
                None => {
                    let ids = body["messageIds"].as_array().into_iter().flatten();
                    ids.filter_map(Value::as_str).collect()
                }
            };
            let count = ids.len();
            let what = format!(
                "This erases {} from the mail server for good. One that isn't in Trash stays.",
                messages(count)
            );
            (what, count.to_string())
        }
        "folders" => {
            let folder = wait(client.send(&GetMailbox {
                account_id: Uuid(text("account-id").to_owned()),
                mailbox_id: Uuid(text("mailbox-id").to_owned()),
            }));
            let folder = folder.map_err(|error| session.explain(error))?;
            let what = format!(
                "This deletes the folder \"{}\", and erases the {} in it from the mail server for good.",
                visible(&folder.full_path.0),
                messages(folder.message_count)
            );
            (what, folder.message_count.to_string())
        }
        _ => {
            let config = wait(client.send(&GetConfig {}));
            let config = config.map_err(|error| session.explain(error))?;
            let id = text("account-id");
            let mut accounts = config.accounts.into_iter();
            let Some(account) = accounts.find(|account| account.account_id.0 == id) else {
                return Err(format!("You have no mail account with the id {id}.").into());
            };
            let is_open = account
                .sign_in
                .is_some_and(|sign_in| sign_in.open_changes > 0);
            let open = is_open.then(|| {
                let changes = wait(client.send(&ListAccountOpenChanges {
                    account_id: Uuid(id.to_owned()),
                }));
                changes.map_err(|error| session.explain(error))
            });
            let open = open.transpose()?;
            let lost = open
                .as_ref()
                .map_or_else(String::new, |open| lost(&open.items));
            let changes = open.map(|open| open.confirmation);
            if command.name[1] == "remove-sign-in" {
                eprintln!(
                    "This takes the sign-in off {}, and its connected calendars from remit. \
                     The calendars at the provider and the mail stay.{lost}",
                    visible(&account.email)
                );
                let nothing = || "0".to_owned();
                return Ok(Some(Confirmation::of(changes.unwrap_or_else(nothing))));
            }
            eprintln!(
                "This removes {} from remit, and erases its drafts and the mail that waits to be \
                 sent for good. The mail and the calendars at the provider stay.{lost}",
                visible(&account.email)
            );
            // The server still checks the one that was typed.
            let is_typed = value("changes-confirmation").is_some();
            return Ok(Some(Confirmation {
                what: account.email,
                changes: changes.filter(|_| !is_typed),
            }));
        }
    };
    eprintln!("{what}");
    Ok(Some(Confirmation::of(confirmation)))
}

struct Confirmation {
    what: String,
    /// For the calendar changes that go with a mail account.
    changes: Option<String>,
}

impl Confirmation {
    fn of(what: String) -> Self {
        let changes = None;
        Self { what, changes }
    }
}

/// The calendar changes that go for good, below what else a removal does.
fn lost(changes: &[AccountOpenChange]) -> String {
    let lines = changes.iter().map(|change| {
        let title = match visible(&change.summary.0) {
            title if title.is_empty() => "(no title)".to_owned(),
            title => title,
        };
        format!("\n  {}  {title}", visible(&change.start.0))
    });
    let lines: String = lines.collect();
    format!("\nThese calendar changes may not have reached the provider, and are lost:{lines}")
}

fn messages(count: impl std::fmt::Display) -> String {
    match count.to_string().as_str() {
        "1" => "1 message".to_owned(),
        count => format!("{count} messages"),
    }
}

/// What was typed, with the confirmation right after the words of the command.
fn with_confirmation(
    typed: impl Iterator<Item = OsString>,
    words: usize,
    confirmation: Confirmation,
) -> Vec<OsString> {
    let mut typed: Vec<_> = typed.collect();
    let changes = confirmation.changes;
    let changes = changes.map(|changes| format!("--changes-confirmation={changes}"));
    let what = format!("--confirmation={}", confirmation.what);
    let both = std::iter::once(what).chain(changes).map(OsString::from);
    typed.splice(words + 1..words + 1, both);
    typed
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

/// Whether the server may have done it, although it didn't say so.
fn is_doubtful<R>(error: &Error<R>) -> bool {
    match error {
        Error::Invalid(_) => false,
        Error::Lost { source, .. } => !source.is_connect(),
        // Something before the server can give up on it, or say that it is too busy.
        Error::Refused { reply, .. } => {
            !(400..500).contains(&reply.status) || matches!(reply.status, 408 | 429)
        }
        Error::Unreadable { .. } | Error::Incomplete(_) | Error::Output(_) => true,
    }
}

/// The reason that the server gives for a refusal, for a program.
fn code(reply: &Reply) -> String {
    let body: Value = reply.json().unwrap_or_default();
    body["code"].as_str().unwrap_or_default().to_owned()
}

fn is_signed_out<R>(error: &Error<R>) -> bool {
    matches!(error, Error::Refused { reply, .. } if reply.status == 401)
}

impl Session {
    fn client(&self) -> Client {
        Client::new(&self.api, Some(&self.token))
    }

    async fn send<O: Operation>(&self, client: &Client, operation: &O) -> Result<O::Answer, Failure>
    where
        O::Refusal: std::fmt::Debug,
    {
        let answer = client.send(operation).await;
        answer.map_err(|error| self.explain(error))
    }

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
    // On the machine of a server, `remit` knows its address and whether the connector is on.
    let steps = environment("REMIT_SIGN_IN_STEPS")
        .unwrap_or_else(|| "Sign in with: remit login <address of your remit server>".to_owned());
    let mut text = format!("You aren't signed in. {steps}");
    if environment("REMIT_PASSWORD").is_some() {
        text += "\nREMIT_EMAIL and REMIT_PASSWORD don't sign in any more. \
                 A script uses REMIT_TOKEN and REMIT_SERVER: remit login --print";
    }
    text.into()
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
    let answer = wait(session.client().send(&GetConfig {}));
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
            let state = account.connection_state.value();
            let error = account.last_error.unwrap_or_default();
            let line = format!("{}  {state}  {error}", account.email);
            println!("  {}", visible(line.trim_end()));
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
    /// An address can look like an option, and `--` can come before the ids.
    #[test]
    fn a_confirmation_reaches_the_command_whatever_was_typed() {
        let id = "a".repeat(25);
        let typed = ["remit", "accounts", "delete", "--", id.as_str()];
        let typed = typed.iter().map(Into::into);
        let confirmation = super::Confirmation {
            what: "-o@remit.test".to_owned(),
            changes: Some("2-ab".to_owned()),
        };
        let typed = super::with_confirmation(typed, 2, confirmation);
        let matches = super::command().get_matches_from(typed);
        let (_, arguments) = super::api::cli::find(&matches).unwrap();
        for (name, value) in [
            ("confirmation", "-o@remit.test"),
            ("changes-confirmation", "2-ab"),
            ("account-id", id.as_str()),
        ] {
            let found = arguments.get_one::<serde_json::Value>(name);
            assert_eq!(found.and_then(|found| found.as_str()), Some(value));
        }
    }

    #[test]
    fn a_command_from_before_says_what_it_is_now() {
        for (typed, now) in [
            ("accounts add --email a@b.c", Some("accounts create")),
            (
                "accounts test --email a@b.c",
                Some("accounts test-connection"),
            ),
            ("sync a@b.c", Some("sync start <account>")),
            ("sync start", None),
            ("filters a@b.c", Some("filters list <account>")),
            ("config import --apply", Some(super::IMPORT)),
            ("config import --other", None),
        ] {
            let typed: Vec<_> = typed.split(' ').map(str::to_owned).collect();
            let words = ["remit".to_owned()].into_iter().chain(typed.clone());
            let error = super::command().try_get_matches_from(words).unwrap_err();
            assert_eq!(super::renamed(error.kind(), &typed), now, "{typed:?}");
        }
    }

    /// A new operation can get a name that is taken here.
    #[test]
    fn no_command_of_the_contract_has_a_name_from_here() {
        for own in super::own_commands()
            .into_iter()
            .chain(super::mail::commands())
            .chain(super::compose::commands())
            .chain([super::edit::command()])
            .chain(super::outbox::commands())
            .chain(super::tidy::commands())
        {
            let generated = super::api::cli::subcommands();
            let mut names = generated.iter().map(clap::Command::get_name);
            assert!(names.all(|name| name != own.get_name()), "{own}");
        }
        let mut names = super::api::commands::COMMANDS.iter().map(|own| own.name);
        let inner: [&[_]; 5] = [
            &["attachments", "save"],
            &["trash"],
            &["trash", "empty"],
            &["labels", "delete"],
            &["export"],
        ];
        assert!(names.all(|name| !inner.contains(&name)));
    }
}

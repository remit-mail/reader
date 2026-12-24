//! Short forms of commands of the contract, which take the names and files that a person has.
//! The machine of a server had these before this program, so scripts there use them.

use crate::api::client::{CreateAccount, ExportConfig, ImportConfig, TestConnection};
use crate::api::runtime::visible;
use crate::mail::{flag, json_text, tell};
use crate::names::Names;
use crate::{Failure, Session, environment};
use clap::builder::Resettable;
use clap::{Arg, ArgMatches, Command, value_parser};
use serde_json::{Value, json};
use std::io::{IsTerminal, Read};

const PASSWORD: &str = "REMIT_ACCOUNT_PASSWORD";
const ACCOUNT: &str = "The account: its address or its name";

pub fn command() -> Command {
    Command::new("folder-role")
        .about("Choose the folder of an account that is Trash, Sent, Junk and so on")
        .hide(true)
        .args([
            Arg::new("account").required(true).help(ACCOUNT),
            Arg::new("role").required(true),
            Arg::new("folder")
                .required(true)
                .help("The path of the folder, or `none`"),
        ])
}

/// Puts the short forms next to the commands that the contract has there.
pub fn add_to_generated(command: Command) -> Command {
    let on_account = |own: Command| {
        own.arg(Arg::new("account").required(true).help(ACCOUNT))
            .subcommand_required(false)
            .subcommand_negates_reqs(true)
            .args_conflicts_with_subcommands(true)
    };
    command
        .mut_subcommand("accounts", |own| {
            own.about("List your mail accounts, or add, change and remove them")
                .subcommand_required(false)
                .arg_required_else_help(false)
                .subcommands([
                    account_command("add", "Add a mail account"),
                    account_command("test", "Test the connection of a mail account"),
                ])
        })
        .mut_subcommand("sync", |own| {
            on_account(own.about("Fetch the new mail of an account now"))
        })
        .mut_subcommand("filters", |own| {
            on_account(own.about("List the filters of an account, or change them"))
        })
        .mut_subcommand("config", |own| {
            own.about("Save all your settings to a file, and load them again")
                .mut_subcommand("export", |own| {
                    own.about("Print all your settings, without passwords")
                        .long_about(None::<&'static str>)
                        .after_help("Save them with: remit config export > remit.json")
                })
                .mut_subcommand("import", |own| {
                    let own = own.about("Check a file with settings, or load it").args([
                        flag(
                            "apply",
                            "Load the settings. Without it, this only checks them",
                        )
                        .conflicts_with_all(["document", "input", "mode"]),
                        flag("merge", "Load them over the settings that are here already")
                            .conflicts_with_all(["document", "input", "on-existing"]),
                    ]);
                    // Without it, the settings come from standard input.
                    own.mut_arg("document", |own| {
                        own.required_unless_present(Resettable::Reset)
                    })
                    .after_help("Load a file with: remit config import --apply < remit.json")
                })
        })
}

fn account_command(name: &'static str, about: &'static str) -> Command {
    let option = |name| Arg::new(name).long(name);
    let port = |name, usual| {
        let port = option(name).default_value(usual);
        port.value_parser(value_parser!(u16).range(1..))
    };
    Command::new(name)
        .about(about)
        .hide(true)
        .args([
            option("email").required(true),
            option("username"),
            option("display-name"),
            option("imap-host").required(true),
            port("imap-port", "993"),
            option("smtp-host"),
            port("smtp-port", "465"),
        ])
        .after_help(format!("The password comes from {PASSWORD}."))
}

/// Whether this is one of the short forms.
pub fn is_short(matches: &ArgMatches) -> bool {
    let Some((name, own)) = matches.subcommand() else {
        return false;
    };
    match (name, own.subcommand()) {
        ("folder-role" | "accounts" | "sync" | "filters", None) => true,
        ("accounts", Some((name, _))) => matches!(name, "add" | "test"),
        ("config", Some(("export", own))) => !own.get_flag("json"),
        ("config", Some(("import", own))) => {
            let mut whole = ["document", "input", "mode", "on-existing"].iter();
            !whole.any(|name| own.contains_id(name))
        }
        _ => false,
    }
}

/// Does what was asked, or gives the whole command that does it.
pub async fn run(session: &Session, matches: &ArgMatches) -> Result<Option<Vec<String>>, Failure> {
    let (name, own) = matches.subcommand().expect("there is a short form");
    let words = match (name, own.subcommand()) {
        ("accounts", None) => vec!["accounts".to_owned(), "list".to_owned()],
        ("config", Some(("export", _))) => return export(session).await,
        ("config", Some((_, own))) => return import(session, own).await,
        (_, Some((name, own))) => return account(session, name, own).await,
        (name, None) => on_account(session, name, own).await?,
    };
    Ok(Some(words))
}

async fn on_account(
    session: &Session,
    name: &str,
    matches: &ArgMatches,
) -> Result<Vec<String>, Failure> {
    let text = |name| matches.get_one::<String>(name).expect("it is required");
    let names = Names::read(session, &session.client()).await?;
    let account = names.account(text("account"))?;
    let id = account.account_id.0.as_str();
    let words = match name {
        "sync" => vec!["sync", "start", id],
        "filters" => vec!["filters", "list", id],
        _ => {
            let mut words = vec!["folders", "role", id, text("role")];
            match text("folder").as_str() {
                "none" => words.push("--no-mailbox-id"),
                path => {
                    let folder = names.folder(path, Some(account))?;
                    words.extend(["--mailbox-id", folder.mailbox_id.0.as_str()]);
                }
            }
            words
        }
    };
    Ok(words.into_iter().map(str::to_owned).collect())
}

async fn export(session: &Session) -> Result<Option<Vec<String>>, Failure> {
    let exported = session.send(&session.client(), &ExportConfig {}).await?;
    let text = serde_json::to_string_pretty(&exported.document).expect("it is plain JSON");
    tell(&json_text(&text))?;
    Ok(None)
}

async fn import(session: &Session, matches: &ArgMatches) -> Result<Option<Vec<String>>, Failure> {
    let mut text = String::new();
    let mut input = std::io::stdin();
    if !input.is_terminal() {
        let read = input.read_to_string(&mut text);
        read.map_err(|error| error.to_string())?;
    }
    let document: Value = serde_json::from_str(&text).unwrap_or_default();
    if !document.is_object() {
        let text = "Give it a file that `remit config export` made: \
                    remit config import < remit.json";
        return Err(Failure::wrong_use(text.to_owned()));
    }
    let is_on = |name| matches.get_flag(name);
    let body = json!({
        "document": document,
        "mode": if is_on("apply") { "apply" } else { "validate" },
        "onExisting": if is_on("merge") { "merge" } else { "abort" },
    });
    let body = serde_json::from_value(body).expect("it has every field");
    let report = session.send(&session.client(), &ImportConfig { body });
    let report = report.await?;
    for (kind, notes) in [("error", &report.errors), ("warning", &report.warnings)] {
        for note in notes {
            tell(&format!("{kind}: {}\n", visible(&note.message)))?;
        }
    }
    if !report.valid {
        return Err("These settings can't be loaded, so nothing changed."
            .to_owned()
            .into());
    }
    if !report.applied {
        tell("These settings can be loaded. Nothing changed yet: add --apply to load them.\n")?;
        return Ok(None);
    }
    tell("The settings are loaded.\n")?;
    let waiting = report.accounts_needing_credentials.len();
    if waiting > 0 {
        tell(&format!(
            "Accounts that need their password or sign-in again: {waiting}\n"
        ))?;
    }
    Ok(None)
}

async fn account(
    session: &Session,
    name: &str,
    matches: &ArgMatches,
) -> Result<Option<Vec<String>>, Failure> {
    let password = environment(PASSWORD).ok_or_else(|| {
        Failure::wrong_use(format!("Put the password of the account in {PASSWORD}."))
    })?;
    let text = |name| matches.get_one::<String>(name);
    let port = |name| *matches.get_one::<u16>(name).expect("it has a default");
    let email = text("email").expect("it is required");
    let (imap, smtp) = (port("imap-port"), port("smtp-port"));
    let mut body = json!({
        "email": email,
        "username": text("username").unwrap_or(email),
        "password": password,
        "imapHost": text("imap-host"),
        "imapPort": imap,
        "imapTls": imap == 993,
        "imapStartTls": imap != 993,
    });
    if let Some(name) = text("display-name") {
        body["displayName"] = name.as_str().into();
    }
    if let Some(host) = text("smtp-host") {
        body["smtpHost"] = host.as_str().into();
        body["smtpPort"] = smtp.into();
        body["smtpTls"] = (smtp == 465).into();
        body["smtpStartTls"] = (smtp != 465).into();
    }
    let client = session.client();
    if name == "add" {
        let body = serde_json::from_value(body).expect("it has every field");
        let added = session.send(&client, &CreateAccount { body }).await?;
        let id = visible(&added.account_id.0);
        tell(&format!("Added {} ({id}).\n", visible(&added.email)))?;
        return Ok(None);
    }
    let body = serde_json::from_value(body).expect("it has every field");
    let tested = session.send(&client, &TestConnection { body }).await?;
    let results = [
        ("IMAP", Some(tested.imap_success), tested.imap_error),
        ("SMTP", tested.smtp_success, tested.smtp_error),
    ];
    let mut is_working = true;
    for (kind, result, error) in results {
        match result {
            None => {}
            Some(true) => tell(&format!("{kind}: ok\n"))?,
            Some(false) => {
                is_working = false;
                let error = visible(&error.unwrap_or_default());
                tell(&format!("{kind}: failed: {error}\n"))?;
            }
        }
    }
    match is_working {
        true => Ok(None),
        false => Err("The connection doesn't work.".to_owned().into()),
    }
}

//! Finding mail, reading it, and saving what is attached to it. These take more than one
//! operation of the contract, or give each mail a number.

use crate::api::cli;
use crate::api::client::{
    DescribeMessage, GetMessageText, GetRawMessage, ListAllThreads, ListThreadMessages,
};
use crate::api::commands::COMMANDS;
use crate::api::http::{self, Client, Error, Operation};
use crate::api::runtime::{date, is_control, visible};
use crate::api::types::{
    DescribeMessageResponse, EnvelopeAddressResponse, MessageTextSource, ThreadMessageResponse,
    Uuid,
};
use crate::names::Names;
use crate::numbers::{self, Mail, Numbers};
use crate::{Failure, Session, compose, edit, files, outbox};
use clap::{Arg, ArgAction, ArgMatches, Command};
use serde_json::{Map, Value, json};
use std::io::{ErrorKind, IsTerminal, Write};
use std::path::PathBuf;

/// What `inbox` and `search` say with an argument of their own, or don't need.
const OWN: [&str; 9] = [
    "accountId",
    "mailboxId",
    "labelId",
    "everywhere",
    "wholeFolderId",
    "query",
    "count",
    "results",
    "limit",
];

const ABOUT_LISTS: &str = "\
Every mail in the list gets a number. Use it to go on, until the next list:
  remit read 2               Read the second mail
  remit thread 2             Read its whole conversation
  remit attachments save 2   Save its attachments

A date such as 2026-12-31 works too, and starts at midnight in UTC.";

pub const MAIL: &str = "The number of the mail in the last list, its link, or its message id";

/// How many mails a person sees before the question whether to go on.
const SCREEN: u32 = 20;

/// The command of the contract that lists mail. `inbox` and `search` have its filters.
fn listing() -> &'static cli::Command {
    let mut commands = COMMANDS.iter();
    let listing = commands.find(|command| command.name == ["messages", "list"]);
    listing.expect("the contract lists mail")
}

fn filters() -> impl Iterator<Item = &'static cli::Argument> {
    let is_filter = |own: &&cli::Argument| own.field.is_some_and(|field| !OWN.contains(&field));
    listing().arguments.iter().filter(is_filter)
}

pub fn commands() -> Vec<Command> {
    let generated = Command::new("remit").subcommands(cli::subcommands());
    let messages = generated.find_subcommand("messages");
    let list = messages.and_then(|messages| messages.find_subcommand("list"));
    let list = list.expect("the contract lists mail");
    let shared = || {
        let by_name = [
            (
                "account",
                "Only mail of this account: its address or its name",
            ),
            (
                "folder",
                "Only mail in this folder: its path, its name or its role, such as Trash",
            ),
            ("label", "Only mail with this label"),
        ];
        let by_name = by_name.map(|(name, help)| Arg::new(name).long(name).help(help));
        let is_shared = |own: &&Arg| {
            let id = own.get_id().as_str();
            id == "json" || filters().any(|filter| filter.name == id)
        };
        by_name
            .into_iter()
            .chain(list.get_arguments().filter(is_shared).cloned())
    };
    let words = "Words to look for in the subject, the sender and the first text of a mail. \
                 Every word has to match. Without any, only the filters count";
    let count = "Only say how many conversations match";
    vec![
        Command::new("inbox")
            .about("List the inbox of all accounts together, newest first")
            .args(shared())
            .after_help(ABOUT_LISTS),
        Command::new("search")
            .about("Search in every folder of all accounts, except Trash")
            .arg(Arg::new("words").num_args(0..).help(words))
            .args(shared())
            .arg(flag("count", count))
            .after_help(ABOUT_LISTS),
        Command::new("thread")
            .about("Read a whole conversation, oldest mail first")
            .arg(
                Arg::new("mail")
                    .required(true)
                    .help("The number of a mail in the last list, its link, or its thread id"),
            )
            .arg(flag("json", "Print what the server sent for the list of its mail, unchanged"))
            .after_help(
                "Every mail gets a number for `remit read` and `remit attachments save`. \
                 The numbers of the last list stay as they are.",
            ),
        Command::new("read")
            .about("Read a mail, without marking it as read")
            .arg(Arg::new("mail").required(true).help(MAIL))
            .arg(flag("raw", "Print the mail as it was sent, with all its headers"))
            .arg(flag(
                "json",
                "Print what the server sent, unchanged. It says why a mail is spam, and which rule moved it",
            )),
    ]
}

/// Puts `attachments save` next to the commands that the contract has for attachments.
pub fn add_to_attachments(command: Command) -> Command {
    let save = Command::new("save")
        .about("Save the attachments of a mail")
        .arg(Arg::new("mail").required(true).help(MAIL))
        .arg(
            Arg::new("attachments")
                .num_args(0..)
                .help("The number or the name of each attachment, as `remit read` shows them. Without any, all of them"),
        )
        .arg(
            Arg::new("to")
                .long("to")
                .value_name("folder")
                .default_value(".")
                .value_parser(clap::value_parser!(PathBuf))
                .help("The folder to save them in. A file that is there already stays, and the new one gets another name"),
        )
        .arg(flag("json", "Print where each file is as JSON"));
    command.mut_subcommand("attachments", |own| {
        own.about("Save the attachments of a mail, or send files along with a draft")
            .subcommand(save)
    })
}

pub fn flag(name: &'static str, help: &'static str) -> Arg {
    let flag = Arg::new(name).long(name).action(ArgAction::SetTrue);
    flag.help(help)
}

pub async fn run(session: &Session, name: &str, matches: &ArgMatches) -> Result<(), Failure> {
    let client = session.client();
    let reader = Reader { session, client };
    let mail = |matches: &ArgMatches| {
        let text = matches.get_one::<String>("mail").expect("it is required");
        numbers::mail(text).map_err(Failure::wrong_use)
    };
    match name {
        "inbox" => reader.list(matches, None).await,
        "search" => {
            let words = matches.get_many::<String>("words").into_iter().flatten();
            let words: Vec<_> = words.map(String::as_str).collect();
            reader.list(matches, Some(words.join(" "))).await
        }
        "thread" => reader.thread(mail(matches)?, matches).await,
        "read" => reader.read(mail(matches)?, matches).await,
        "attachments" => {
            let (_, matches) = matches.subcommand().expect("`save` is the only one here");
            reader.save(mail(matches)?, matches).await
        }
        "write" | "reply" | "forward" => compose::run(&reader, name, matches).await,
        "edit" => edit::run(&reader, matches).await,
        "send" | "outbox" => outbox::run(&reader, name, matches).await,
        name => unreachable!("there is no command {name}"),
    }
}

pub struct Reader<'a> {
    pub session: &'a Session,
    pub client: Client,
}

impl Reader<'_> {
    async fn send<O: Operation>(&self, operation: &O) -> Result<O::Answer, Failure>
    where
        O::Refusal: std::fmt::Debug,
    {
        self.session.send(&self.client, operation).await
    }

    /// Sends an operation, and gives the text of the answer next to the answer itself.
    async fn page<O: Operation>(&self, fields: &Value) -> Result<(String, O::Answer), Failure>
    where
        O::Refusal: std::fmt::Debug,
    {
        let answer = self.try_page::<O>(fields).await;
        answer.map_err(|error| self.session.explain(error))
    }

    async fn try_page<O: Operation>(
        &self,
        fields: &Value,
    ) -> Result<(String, O::Answer), Error<O::Refusal>> {
        let reply = self.client.call(&O::CALL, fields).await?;
        let text = reply.text.clone();
        Ok((text, http::read::<O>(reply)?))
    }

    pub async fn ask<O: Operation>(&self, operation: &O) -> Result<(String, O::Answer), Failure>
    where
        O::Refusal: std::fmt::Debug,
    {
        self.page::<O>(&fields(operation)).await
    }

    pub async fn try_ask<O: Operation>(
        &self,
        operation: &O,
    ) -> Result<(String, O::Answer), Error<O::Refusal>> {
        self.try_page::<O>(&fields(operation)).await
    }

    /// Lists mail. With `words`, even empty ones, it is a search.
    async fn list(&self, matches: &ArgMatches, words: Option<String>) -> Result<(), Failure> {
        let is_json = matches.get_flag("json");
        let is_count = words.is_some() && matches.get_flag("count");
        let wanted = |name| matches.get_one::<String>(name);
        let [account, folder, label] = ["account", "folder", "label"].map(wanted);
        let mut fields = asked(matches);
        let has_names = account.or(folder).or(label).is_some();
        let names = match has_names || !(is_json || is_count) {
            true => Some(Names::read(self.session, &self.client).await?),
            false => None,
        };
        if let Some(names) = &names {
            let account = account.map(|name| names.account(name)).transpose()?;
            if let Some(account) = account {
                let muted = account.muted.as_ref().is_some_and(|muted| muted.value);
                if muted && folder.is_none() {
                    eprintln!("This account is muted, so only --folder shows its mail.");
                }
                fields.insert("accountId".to_owned(), json!(account.account_id));
            }
            if let Some(name) = folder {
                let folder = names.folder(name, account)?;
                fields.insert("wholeFolderId".to_owned(), json!(folder.mailbox_id));
            }
            if let Some(name) = label {
                fields.insert("labelId".to_owned(), json!(names.label(name)?.label_id));
            }
        }
        if let Some(words) = words {
            fields.insert("everywhere".to_owned(), true.into());
            fields.insert("query".to_owned(), words.into());
        }
        if is_count {
            fields.insert("count".to_owned(), true.into());
            fields.insert("results".to_owned(), false.into());
        }
        let names = names.filter(|_| !is_json && !is_count);
        let can_ask = names.is_some() && is_terminal();
        if can_ask {
            fields.insert("limit".to_owned(), SCREEN.into());
        }
        let mut numbers = match names {
            Some(_) => Some(Numbers::start()?),
            None => None,
        };
        let mut fields = Value::from(fields);
        let mut is_empty = true;
        loop {
            let (text, page) = self.page::<ListAllThreads>(&fields).await?;
            if is_json {
                print_json(&text)?;
            } else if let Some(count) = page.count {
                print(&counted(count, page.has_more_than_count == Some(true)))?;
            }
            if let (Some(names), Some(numbers)) = (&names, &mut numbers) {
                for mail in page.items.iter().flatten() {
                    is_empty = false;
                    print(&row(numbers.give(ids(mail))?, mail, names))?;
                }
            }
            let Some(token) = page.continuation_token else {
                break;
            };
            if can_ask && !is_empty && !wants_more()? {
                break;
            }
            fields["continuationToken"] = token.0.into();
        }
        if is_empty && names.is_some() {
            eprintln!("The list is empty.");
        }
        Ok(())
    }

    async fn thread(&self, mail: Mail, matches: &ArgMatches) -> Result<(), Failure> {
        let mut fields = json!({ "threadId": mail.thread });
        let mut numbers = match matches.get_flag("json") {
            true => None,
            false => Some(Numbers::go_on()?),
        };
        let (mut is_empty, mut is_whole) = (true, true);
        loop {
            let (text, page) = self.page::<ListThreadMessages>(&fields).await?;
            match &mut numbers {
                None => print_json(&text)?,
                Some(numbers) => {
                    for mail in &page.items {
                        let number = numbers.give(ids(mail))?;
                        let gap = if is_empty { "" } else { "\n" };
                        is_empty = false;
                        print(&format!("{gap}Mail {number}\n"))?;
                        is_whole &= self.show(mail.message_id.clone(), "    ").await?;
                    }
                }
            }
            let Some(token) = page.continuation_token else {
                break;
            };
            fields["continuationToken"] = token.0.into();
        }
        match numbers {
            Some(_) if is_empty => Err("There is no mail in this conversation.".to_owned().into()),
            _ if is_whole => Ok(()),
            _ => Err("Not every mail could be shown whole.".to_owned().into()),
        }
    }

    async fn read(&self, mail: Mail, matches: &ArgMatches) -> Result<(), Failure> {
        let message_id = Uuid(mail.message);
        let is_json = matches.get_flag("json");
        let fields = json!({ "messageId": message_id });
        if matches.get_flag("raw") {
            let (text, answer) = self.page::<GetRawMessage>(&fields).await?;
            return match is_json {
                true => print_json(&text),
                false => print_raw(&answer.raw),
            };
        }
        if is_json {
            return print_json(&self.page::<DescribeMessage>(&fields).await?.0);
        }
        match self.show(message_id, "").await? {
            true => Ok(()),
            false => Err("The mail couldn't be shown whole.".to_owned().into()),
        }
    }

    /// Prints a mail, with this before every line of its text. Says whether the text was there.
    async fn show(&self, message_id: Uuid, indent: &str) -> Result<bool, Failure> {
        let message = DescribeMessage {
            message_id: message_id.clone(),
            body: None,
        };
        print(&head(&self.send(&message).await?))?;
        let answer = self.client.send(&GetMessageText { message_id }).await;
        let (text, is_whole) = match answer {
            Ok(answer) => {
                let note = match answer.source {
                    MessageTextSource::Html => {
                        "This mail has only HTML. The text is made from it.\n\n"
                    }
                    MessageTextSource::None => "This mail has no text.\n",
                    _ => "",
                };
                (format!("{note}{}", answer.text), true)
            }
            // The text isn't there yet, or never will be. The rest of the mail still is.
            Err(Error::Refused { reply, refusal }) if matches!(reply.status, 409 | 422) => {
                let error = Error::Refused { reply, refusal };
                (format!("The text can't be shown: {error}"), false)
            }
            Err(error) => return Err(self.session.explain(error)),
        };
        print(&format!("\n{}", lines(&text, indent)))?;
        Ok(is_whole)
    }

    async fn save(&self, mail: Mail, matches: &ArgMatches) -> Result<(), Failure> {
        let message = DescribeMessage {
            message_id: Uuid(mail.message),
            body: None,
        };
        let message = self.send(&message).await?;
        let all = files::attachments(&message.body_parts);
        let wanted = matches.get_many::<String>("attachments");
        let wanted: Vec<_> = wanted.into_iter().flatten().map(String::as_str).collect();
        let chosen = files::choose(&all, &wanted).map_err(Failure::wrong_use)?;
        let folder = matches.get_one::<PathBuf>("to").expect("it has a default");
        let door = files::Files::new(&self.session.api, &self.session.token);
        let mut saved = Vec::new();
        for attachment in chosen {
            let path = door.save(attachment, folder).await?;
            if !matches.get_flag("json") {
                print(&format!("Saved {}\n", visible(&path.to_string_lossy())))?;
            }
            saved.push(json!({ "partPath": attachment.part_path, "path": path.to_string_lossy() }));
        }
        match matches.get_flag("json") {
            true => print_json(&Value::from(saved).to_string()),
            false => Ok(()),
        }
    }
}

fn fields(operation: &impl Operation) -> Value {
    serde_json::to_value(operation).expect("an operation is plain JSON")
}

/// What the filters of the contract got, by the names that the request has for them.
fn asked(matches: &ArgMatches) -> Map<String, Value> {
    let asked = |own: &'static cli::Argument| {
        let mut values: Vec<_> = matches.get_many::<Value>(own.name)?.cloned().collect();
        let value = match own.items {
            Some(_) => values.into(),
            None => values.pop()?,
        };
        let value = match own.field? {
            "before" | "after" => at_midnight(value),
            _ => value,
        };
        Some((own.field?.to_owned(), value))
    };
    filters().filter_map(asked).collect()
}

/// The API wants a time with a zone. The dates that a person sees here are in UTC.
fn at_midnight(value: Value) -> Value {
    match value.as_str() {
        Some(day) if day.len() == 10 => format!("{day}T00:00:00Z").into(),
        _ => value,
    }
}

fn ids(mail: &ThreadMessageResponse) -> Mail {
    Mail {
        thread: mail.thread_id.0.clone(),
        message: mail.message_id.0.clone(),
    }
}

fn counted(count: i32, has_more: bool) -> String {
    match (count, has_more) {
        (_, true) => format!("More than {count} conversations. The server stops counting there.\n"),
        (1, _) => "1 conversation\n".to_owned(),
        _ => format!("{count} conversations\n"),
    }
}

/// A mail in a list. Its link ends with the id of the mail.
fn row(number: usize, mail: &ThreadMessageResponse, names: &Names) -> String {
    let from = [&mail.from_name, &mail.from_email].into_iter().flatten();
    let from = from.into_iter().find(|name| !name.trim().is_empty());
    let from = from.map_or("(no sender)".to_owned(), |name| visible(name));
    let marks = [
        (!mail.is_read, "unread"),
        (mail.has_stars, "starred"),
        (mail.has_attachment, "attachment"),
    ];
    let marks = marks.into_iter().filter(|(is_on, _)| *is_on);
    let labels = mail.labels.iter().flatten();
    let marks: Vec<_> = marks
        .map(|(_, mark)| mark.to_owned())
        .chain(labels.map(|label| format!("label {}", visible(&label.name.0))))
        .collect();
    let marks = match marks.as_slice() {
        [] => String::new(),
        marks => format!("  [{}]", marks.join(", ")),
    };
    format!(
        "{number:>4}  {}  {from:<24}  {}{marks}\n      {}  {}\n",
        moment(mail.sent_date),
        subject(mail.subject.as_deref()),
        names.place(&mail.mailbox_id.0),
        visible(&mail.link),
    )
}

/// Everything above the text of a mail.
pub fn head(mail: &DescribeMessageResponse) -> String {
    let DescribeMessageResponse {
        message, envelope, ..
    } = mail;
    let people = |all: &[EnvelopeAddressResponse]| {
        let all: Vec<_> = all.iter().map(person).collect();
        all.join(", ")
    };
    let from = people(&envelope.from);
    let mut reply_to = people(&envelope.reply_to);
    // Many mail servers fill it in with the sender.
    if reply_to == from {
        reply_to.clear();
    }
    let labels = message.labels.iter().flatten();
    let labels: Vec<_> = labels.map(|label| visible(&label.name.0)).collect();
    let lines = [
        ("From", from),
        ("Reply to", reply_to),
        ("To", people(&envelope.to)),
        ("Cc", people(&envelope.cc)),
        ("Bcc", people(&envelope.bcc)),
        ("Date", moment(envelope.date)),
        ("Subject", subject(envelope.subject.as_deref())),
        ("Labels", labels.join(", ")),
        ("Message id", visible(&message.message_id.0)),
        ("Link", visible(message.link.as_deref().unwrap_or_default())),
    ];
    let lines = lines.into_iter().filter(|(_, value)| !value.is_empty());
    let mut text: String = lines
        .map(|(name, value)| format!("{:<12}{value}\n", format!("{name}:")))
        .collect();
    let attachments = files::attachments(&mail.body_parts);
    if !attachments.is_empty() {
        text += "Attachments:\n";
        text += &files::list(&attachments);
    }
    text
}

pub fn person(person: &EnvelopeAddressResponse) -> String {
    let address = visible(&person.normalized_email);
    match person.display_name.as_deref().map(str::trim) {
        None | Some("") => address,
        Some(name) => format!("{} <{address}>", visible(name)),
    }
}

pub fn subject(subject: Option<&str>) -> String {
    let subject = subject.filter(|subject| !subject.trim().is_empty());
    subject.map_or("(no subject)".to_owned(), visible)
}

pub fn moment(milliseconds: i64) -> String {
    date(milliseconds.div_euclid(1000)).unwrap_or_else(|| "(no date)".to_owned())
}

/// The text of a mail, which can hold anything. A tab only leaves space.
pub fn lines(text: &str, indent: &str) -> String {
    let line = |line: &str| {
        let parts: Vec<_> = line.split('\t').map(visible).collect();
        let line = format!("{indent}{}", parts.join("\t"));
        format!("{}\n", line.trim_end())
    };
    text.lines().map(line).collect()
}

/// Whether somebody can see a question, and answer it.
pub fn can_ask() -> bool {
    std::io::stdin().is_terminal() && std::io::stderr().is_terminal()
}

/// Whether the output goes to that person too.
pub fn is_terminal() -> bool {
    can_ask() && std::io::stdout().is_terminal()
}

/// Asks a person something, and gives what they type. Nothing at the end of the input.
pub fn ask(question: &str) -> Result<String, String> {
    eprint!("{question} ");
    let mut answer = String::new();
    let read = std::io::stdin().read_line(&mut answer);
    let length = read.map_err(|error| error.to_string())?;
    if length == 0 {
        eprintln!();
    }
    Ok(answer.trim().to_owned())
}

pub fn yes(question: &str) -> Result<bool, String> {
    let answer = ask(&format!("{question} [y/N]"))?.to_lowercase();
    Ok(matches!(answer.as_str(), "y" | "yes"))
}

fn wants_more() -> Result<bool, Failure> {
    eprint!("There is more. Press Enter to go on, or q and Enter to stop: ");
    let mut answer = String::new();
    let read = std::io::stdin().read_line(&mut answer);
    let length = read.map_err(|error| error.to_string())?;
    // At the end of the input there is nobody to go on for.
    Ok(length > 0 && answer.trim().is_empty())
}

pub fn print(text: &str) -> Result<(), Failure> {
    write(text.as_bytes())
}

pub fn print_json(text: &str) -> Result<(), Failure> {
    print(&json_text(text))
}

/// The result of a change has to arrive, so a reader that has gone is an error too.
pub fn tell(text: &str) -> Result<(), Failure> {
    let mut out = std::io::stdout();
    let written = out.write_all(text.as_bytes()).and_then(|()| out.flush());
    written.map_err(|error| Error::<()>::Output(error).into())
}

/// What the server sent, for the output. A terminal gets a character that it would obey as its
/// JSON escape, which is the same value.
pub fn json_text(text: &str) -> String {
    let escape = |character: char| match character {
        '\n' | '\t' => character.to_string(),
        _ if is_control(character) => format!("\\u{:04x}", u32::from(character)),
        _ => character.to_string(),
    };
    match std::io::stdout().is_terminal() {
        true => format!("{}\n", text.chars().map(escape).collect::<String>()),
        false => format!("{text}\n"),
    }
}

/// Prints the source of a mail, of which the API sends each byte as a character. A file or
/// another program gets those bytes.
fn print_raw(raw: &str) -> Result<(), Failure> {
    let bytes: Result<Vec<u8>, _> = raw.chars().map(u8::try_from).collect();
    let bytes = bytes.map_err(|_| "The server sent something that isn't a mail.".to_owned())?;
    match std::io::stdout().is_terminal() {
        true => print(&lines(&String::from_utf8_lossy(&bytes), "")),
        false => write(&bytes),
    }
}

/// A reader that has seen enough, such as `head`, ends the command. Nothing here changes
/// anything on the server.
fn write(bytes: &[u8]) -> Result<(), Failure> {
    let mut out = std::io::stdout();
    match out.write_all(bytes).and_then(|()| out.flush()) {
        Err(error) if error.kind() == ErrorKind::BrokenPipe => std::process::exit(0),
        written => written.map_err(|error| error.to_string().into()),
    }
}

#[cfg(test)]
mod tests {
    use super::{at_midnight, counted, lines, subject};

    #[test]
    fn a_terminal_never_gets_what_it_would_obey() {
        let text = "\u{1b}[2J\u{9b}31m\ttab\r\nover\rwritten\u{202e}\u{7}\u{8}";
        let shown = lines(text, "  ");
        assert_eq!(
            shown,
            "  \\u{1b}[2J\\u{9b}31m\ttab\n  over\\rwritten\\u{202e}\\u{7}\\u{8}\n"
        );
        assert_eq!(subject(Some("a\nb\t\u{1b}")), "a\\nb\\t\\u{1b}");
    }

    #[test]
    fn a_day_starts_at_midnight() {
        assert_eq!(at_midnight("2026-12-31".into()), "2026-12-31T00:00:00Z");
        let time = "2026-12-31T10:00:00+01:00";
        assert_eq!(at_midnight(time.into()), time);
    }

    #[test]
    fn a_count_says_when_it_stopped() {
        assert_eq!(counted(1000, false), "1000 conversations\n");
        assert!(counted(1000, true).starts_with("More than 1000 "));
    }
}

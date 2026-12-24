//! Writing a mail, answering one and forwarding one. Each is a draft on the server first, and
//! then goes out by its id, so that sending twice never makes two mails.

use crate::api::cli;
use crate::api::client::{
    CompleteOutboxAttachment, CreateMessageDraft, CreateOutboxMessage, DescribeMessage,
    GetMessageText, GetOutboxMessage, MintOutboxAttachment, SendOutboxMessage,
};
use crate::api::http::Operation;
use crate::api::runtime::visible;
use crate::api::types::{
    CreateMessageDraftInput, CreateOutboxMessageInput, MessageDraftKind, MessageTextSource,
    MintOutboxAttachmentInput, OutboxMessageResponse, String256, Uuid,
};
use crate::mail::{MAIL, Reader, flag, head, is_terminal, lines, print, print_json};
use crate::names::Names;
use crate::outbox::{self, ask, yes};
use crate::writing::{Writing, text_of};
use crate::{Failure, files, numbers, unsure};
use clap::builder::Resettable;
use clap::{Arg, ArgAction, ArgMatches, Command};
use serde_json::Value;
use std::hash::Hash;
use std::path::{Path, PathBuf};

const ABOUT_SENDING: &str = "\
In a terminal you write the text in the editor that EDITOR says. Then you see who gets the mail \
before you say yes. Without a yes it is kept as a draft: `remit outbox` shows it, and \
`remit send` sends it.

A script gives the text with --text-body or --text-file, and sends with --yes. When the answer \
of the server gets lost, the same command goes on with the same mail, for half a day.";

/// The option with the text, and the one with the file that it is in.
pub fn text(command: &str) -> [Arg; 2] {
    let file = "Take the text from a file, or from standard input for -";
    let file = Arg::new("text-file")
        .long("text-file")
        .value_name("file")
        .help(file);
    [
        option(command, "text-body").conflicts_with("text-file"),
        file,
    ]
}

/// The options of every command that can send.
pub fn shared() -> [Arg; 3] {
    let attach = "A file to send along. Repeat it for more files";
    [
        Arg::new("attach")
            .long("attach")
            .value_name("file")
            .action(ArgAction::Append)
            .value_parser(clap::value_parser!(PathBuf))
            .help(attach),
        flag("yes", "Send it without a question"),
        flag("json", "Print what the server sent last, unchanged"),
    ]
}

pub fn commands() -> Vec<Command> {
    let to = |help: &str| {
        option("from-message", "to-addresses")
            .visible_alias("to")
            .help(help.to_owned())
    };
    let account = |help| Arg::new("account").long("account").help(help);
    let copies = |command| {
        [
            option(command, "cc-addresses").visible_alias("cc"),
            option(command, "bcc-addresses").visible_alias("bcc"),
        ]
    };
    let mail = || Arg::new("mail").required(true).help(MAIL);
    vec![
        Command::new("write")
            .about("Write a mail")
            .arg(to("The address of somebody who gets it. Repeat it for more people"))
            .args(copies("create"))
            .args([
                option("create", "subject"),
                account("The account to send from: its address or its name. Needed when you have more than one"),
            ])
            .args(text("create"))
            .args(shared())
            .after_help(ABOUT_SENDING),
        Command::new("reply")
            .about("Answer a mail, with the original below your text")
            .arg(mail())
            .arg(flag("all", "Answer everybody who got it, and not only the sender"))
            .arg(to("Somebody else who gets your answer too"))
            .args(copies("from-message"))
            .arg(account("The account to send from. Without it, the one that got the mail"))
            .args(text("from-message"))
            .args(shared())
            .after_help(ABOUT_SENDING),
        Command::new("forward")
            .about("Send a mail on to somebody else, without its attachments")
            .arg(mail())
            .arg(to("The address of somebody who gets it. Repeat it for more people"))
            .args(copies("from-message"))
            .arg(account("The account to send from. Without it, the one that got the mail"))
            .args(text("from-message"))
            .args(shared())
            .after_help(ABOUT_SENDING),
    ]
}

/// An option of the contract, from one of the commands for drafts.
pub fn option(command: &str, name: &str) -> Arg {
    let generated = Command::new("remit").subcommands(cli::subcommands());
    let drafts = generated.find_subcommand("drafts");
    let command = drafts.and_then(|drafts| drafts.find_subcommand(command));
    let mut options = command.into_iter().flat_map(Command::get_arguments);
    let option = options.find(|option| option.get_id() == name);
    let option = option.expect("the contract has it").clone();
    // In the help it stands where the command here puts it.
    option.display_order(Resettable::Reset)
}

pub fn value(matches: &ArgMatches, name: &str) -> Option<String> {
    let value = matches.get_one::<Value>(name)?;
    value.as_str().map(str::to_owned)
}

pub fn addresses(matches: &ArgMatches, name: &str) -> Result<Option<Vec<String>>, Failure> {
    let Some(values) = matches.get_many::<Value>(name) else {
        return Ok(None);
    };
    let all = values.filter_map(Value::as_str).map(str::to_owned);
    all.map(address).collect::<Result<_, _>>().map(Some)
}

/// The server takes any text, and a mail to nobody only fails after it was sent.
fn address(text: String) -> Result<String, Failure> {
    match text.contains('@') {
        true => Ok(text),
        false => Err(Failure::wrong_use(format!(
            "\"{}\" isn't an address.",
            visible(&text)
        ))),
    }
}

/// The files to send along, checked before the person writes anything.
pub fn attached(matches: &ArgMatches) -> Result<Vec<&Path>, Failure> {
    let attached = matches.get_many::<PathBuf>("attach").into_iter().flatten();
    let attached: Vec<_> = attached.map(PathBuf::as_path).collect();
    for path in &attached {
        size(path).map_err(Failure::wrong_use)?;
    }
    Ok(attached)
}

pub async fn run(reader: &Reader<'_>, name: &str, matches: &ArgMatches) -> Result<(), Failure> {
    let attached = attached(matches)?;
    let given = match given_text(matches)? {
        // A forward can do without a word of its own.
        None if name == "forward" && !is_terminal() => Some(String::new()),
        None if !is_terminal() => {
            let text =
                "Give the text with --text-body or --text-file. The editor needs a terminal.";
            return Err(Failure::wrong_use(text.to_owned()));
        }
        given => given,
    };
    let made = match name {
        "write" => write(reader, given, matches).await?,
        name => answer(reader, name == "forward", given, matches).await?,
    };
    match made {
        Made::New(mark, draft) => finish(reader, &mark, *draft, &attached, matches).await,
        Made::Before(id) => outbox::go_on(reader, id, matches.get_flag("json")).await,
    }
}

pub fn given_text(matches: &ArgMatches) -> Result<Option<String>, Failure> {
    match matches.get_one::<String>("text-file") {
        Some(path) => text_of(path).map(Some),
        None => Ok(value(matches, "text-body")),
    }
}

fn ask_recipients() -> Result<Vec<String>, Failure> {
    if !is_terminal() {
        return Err(Failure::wrong_use(
            "Say who gets the mail with --to.".to_owned(),
        ));
    }
    let answer = ask("To:")?;
    let all = answer.split(',').map(str::trim);
    all.map(str::to_owned).map(address).collect()
}

/// The server's answer about a draft, as text and as what it holds.
pub type Draft = (String, OutboxMessageResponse);

enum Made {
    /// A draft, with the mark that finds the same mail again.
    New(String, Box<Draft>),
    /// The same mail is there already, and nobody knows whether it was sent.
    Before(Uuid),
}

/// Makes the draft of a new mail.
async fn write(
    reader: &Reader<'_>,
    given: Option<String>,
    matches: &ArgMatches,
) -> Result<Made, Failure> {
    let names = Names::read(reader.session, &reader.client).await?;
    let account = matches.get_one::<String>("account").map(String::as_str);
    let account = names.sender(account)?;
    let to_addresses = match addresses(matches, "to-addresses")? {
        Some(all) => all,
        None => ask_recipients()?,
    };
    let subject = match value(matches, "subject") {
        None if is_terminal() => Some(ask("Subject:")?),
        subject => subject,
    };
    let signature = match account.signature_plain_text.as_deref() {
        None | Some("") => String::new(),
        Some(signature) => format!("\n\n-- \n{signature}"),
    };
    let (writing, text) = match given {
        Some(text) => (None, format!("{}{signature}", text.trim_end())),
        None => {
            let writing = Writing::open("write")?;
            let below = format!(
                "To: {}\nSubject: {}\n",
                visible(&to_addresses.join(", ")),
                visible(subject.as_deref().unwrap_or_default()),
            );
            let text = writing.edit(&signature, &below)?;
            let Some(text) = text.filter(|text| !text.is_empty()) else {
                return Err(nothing_written(&writing));
            };
            (Some(writing), text)
        }
    };
    let body = CreateOutboxMessageInput {
        account_id: account.account_id.clone(),
        to_addresses,
        cc_addresses: addresses(matches, "cc-addresses")?,
        bcc_addresses: addresses(matches, "bcc-addresses")?,
        subject,
        text_body: Some(text),
        html_body: None,
        in_reply_to: None,
        references: None,
        missing_original_id: None,
        send_immediately: None,
    };
    make(reader, &CreateOutboxMessage { body }, matches, writing).await
}

/// Makes the draft of an answer or a forward. The server adds the signature and the original.
async fn answer(
    reader: &Reader<'_>,
    is_forward: bool,
    given: Option<String>,
    matches: &ArgMatches,
) -> Result<Made, Failure> {
    let mail = matches.get_one::<String>("mail").expect("it is required");
    let message_id = Uuid(numbers::mail(mail).map_err(Failure::wrong_use)?.message);
    let account_id = match matches.get_one::<String>("account") {
        Some(name) => {
            let names = Names::read(reader.session, &reader.client).await?;
            Some(names.account(name)?.account_id.clone())
        }
        None => None,
    };
    let mut to_addresses = addresses(matches, "to-addresses")?;
    if is_forward && to_addresses.is_none() {
        to_addresses = Some(ask_recipients()?);
    }
    let operation = DescribeMessage {
        message_id: message_id.clone(),
    };
    let (_, original) = reader.ask(&operation).await?;
    let (writing, text) = match given {
        Some(text) => (None, text),
        None => {
            let operation = GetMessageText {
                message_id: message_id.clone(),
            };
            let (_, quoted) = reader.ask(&operation).await?;
            if is_forward && quoted.source == MessageTextSource::None {
                let text = "This mail has no text, and a forward leaves attachments behind. \
                            So nothing of it would arrive.";
                return Err(text.to_owned().into());
            }
            let kind = if is_forward { "forward" } else { "reply" };
            let writing = Writing::open(&format!("{kind} {message_id}"))?;
            let below = format!(
                "Below your text comes your signature, and then the original:\n\n{}\n{}",
                head(&original),
                lines(&quoted.text, ""),
            );
            let text = match writing.edit("", &below)? {
                None if !is_forward => return Err(nothing_written(&writing)),
                text => text.unwrap_or_default(),
            };
            (Some(writing), text)
        }
    };
    let kind = match is_forward {
        true => MessageDraftKind::Forward,
        false if matches.get_flag("all") => MessageDraftKind::ReplyAll,
        false => MessageDraftKind::Reply,
    };
    let body = CreateMessageDraftInput {
        kind,
        text_body: Some(text),
        to_addresses,
        cc_addresses: addresses(matches, "cc-addresses")?,
        bcc_addresses: addresses(matches, "bcc-addresses")?,
        account_id,
    };
    let made = make(
        reader,
        &CreateMessageDraft { message_id, body },
        matches,
        writing,
    )
    .await?;
    let stays = files::attachments(&original.body_parts);
    if is_forward && !stays.is_empty() {
        eprint!(
            "These attachments of the original don't go along:\n{}",
            files::list(&stays)
        );
    }
    Ok(made)
}

fn nothing_written(writing: &Writing) -> Failure {
    let removed = writing.remove().err();
    let text = removed.unwrap_or_else(|| "You wrote nothing, so nothing was sent.".to_owned());
    text.into()
}

/// Makes a draft on the server. What the person wrote stays here until the server has it.
async fn make<O>(
    reader: &Reader<'_>,
    operation: &O,
    matches: &ArgMatches,
    writing: Option<Writing>,
) -> Result<Made, Failure>
where
    O: Operation<Answer = OutboxMessageResponse>,
    O::Refusal: std::fmt::Debug,
{
    let fields = serde_json::to_string(operation).expect("an operation is plain JSON");
    let mark = mark(reader, &(O::CALL.path, fields), matches)?;
    let before = unsure::find(&mark)?;
    let made = match before {
        Some(id) => Made::Before(id),
        None => {
            let draft = reader.try_ask(operation).await;
            let draft = draft.map_err(|error| {
                let is_doubtful = outbox::is_doubtful(&error);
                let mut failure = reader.session.explain(error);
                if is_doubtful {
                    failure.text +=
                        "\n`remit outbox` shows whether the draft is there. Nothing was sent.";
                }
                if let Some(writing) = &writing {
                    failure.text = writing.kept(&failure.text);
                }
                failure
            })?;
            outbox::forget_numbers()?;
            Made::New(mark, Box::new(draft))
        }
    };
    if let Some(writing) = writing {
        writing.remove()?;
    }
    Ok(made)
}

/// What finds the same mail again when somebody repeats the command.
pub fn mark(
    reader: &Reader<'_>,
    fields: &impl Hash,
    matches: &ArgMatches,
) -> Result<String, String> {
    let attached = matches.get_many::<PathBuf>("attach").into_iter().flatten();
    // With what is in them, so that a report of today isn't taken for the one of yesterday.
    let attached = attached.map(|path| std::fs::read(path).map(|content| (path, content)));
    let attached: std::io::Result<Vec<_>> = attached.collect();
    let attached = attached.map_err(|error| error.to_string())?;
    Ok(unsure::mark(&(&reader.session.api, fields, attached)))
}

/// Puts the files with a draft, and sends it when the person says so.
pub async fn finish(
    reader: &Reader<'_>,
    mark: &str,
    draft: Draft,
    attached: &[&Path],
    matches: &ArgMatches,
) -> Result<(), Failure> {
    let (mut text, mut mail) = draft;
    let id = mail.outbox_message_id.clone();
    for (done, path) in attached.iter().enumerate() {
        let result = attach(reader, &id, path).await;
        result.map_err(|mut failure| {
            let missing = attached[done..].iter();
            let missing: String = missing
                .map(|path| format!(" --attach {}", visible(&path.to_string_lossy())))
                .collect();
            failure.text += &format!(
                "\n{} isn't with the mail, so nothing was sent. The mail is kept as draft {id}. \
                 To go on: remit edit {id}{missing}",
                visible(&path.to_string_lossy())
            );
            failure
        })?;
    }
    if !attached.is_empty() {
        let operation = GetOutboxMessage {
            outbox_message_id: id.clone(),
        };
        (text, mail) = reader.ask(&operation).await?;
    }
    let is_json = matches.get_flag("json");
    let is_sent = matches.get_flag("yes") || {
        is_terminal() && {
            eprint!("\n{}", outbox::head(&mail));
            yes("Send it?")?
        }
    };
    if !is_sent {
        return match is_json {
            true => print_json(&text),
            false => print(&format!(
                "It is kept as a draft, and not sent. Send it with: remit send {id}\n"
            )),
        };
    }
    eprintln!("Sending draft {id}.");
    unsure::note(mark, &id)?;
    let operation = SendOutboxMessage {
        outbox_message_id: id,
        without_original: None,
        may_have_arrived: None,
    };
    outbox::send(reader, &operation, is_json).await
}

fn size(path: &Path) -> Result<i64, String> {
    let name = visible(&path.to_string_lossy());
    let file = std::fs::metadata(path).map_err(|error| format!("{name}: {error}"))?;
    match file.len() {
        _ if !file.is_file() => Err(format!("{name} isn't a file.")),
        0 => Err(format!(
            "{name} is empty, and an empty file can't go along."
        )),
        size => i64::try_from(size).map_err(|error| format!("{name}: {error}")),
    }
}

async fn attach(reader: &Reader<'_>, outbox_message_id: &Uuid, path: &Path) -> Result<(), Failure> {
    let size_bytes = size(path)?;
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let kind = mime_guess::from_path(path).first_or_octet_stream();
    let body = MintOutboxAttachmentInput {
        filename: String256(name.clone().into_owned()),
        content_type: String256(kind.to_string()),
        size_bytes,
    };
    let operation = MintOutboxAttachment {
        outbox_message_id: outbox_message_id.clone(),
        body,
    };
    let (_, room) = reader.ask(&operation).await?;
    let content = std::fs::read(path).map_err(|error| error.to_string())?;
    if i64::try_from(content.len()) != Ok(size_bytes) {
        return Err("The file changed while it was read.".to_owned().into());
    }
    let door = files::Files::new(&reader.session.api, &reader.session.token);
    door.put(&name, &room.upload_url.0, content).await?;
    let operation = CompleteOutboxAttachment {
        outbox_message_id: outbox_message_id.clone(),
        outbox_attachment_id: room.outbox_attachment_id,
    };
    reader.ask(&operation).await.map(drop)
}

//! Writing a mail, answering one and forwarding one. Each is a draft on the server first, and
//! then goes out by its id, so that sending twice never makes two mails.

use crate::api::cli;
use crate::api::client::{
    CompleteOutboxAttachment, CreateMessageDraft, CreateOutboxMessage, DescribeMessage,
    GetMessageText, GetOutboxMessage, MintOutboxAttachment,
};
use crate::api::http::Operation;
use crate::api::runtime::visible;
use crate::api::types::{
    CreateMessageDraftInput, CreateOutboxMessageInput, MessageDraftKind, MintOutboxAttachmentInput,
    MintOutboxAttachmentResponse, OutboxMessageResponse, String256, Uuid,
};
use crate::mail::{MAIL, Reader, ask, flag, head, is_terminal, lines};
use crate::names::Names;
use crate::writing::{Writing, text_of};
use crate::{Failure, files, is_doubtful, numbers, outbox};
use clap::builder::Resettable;
use clap::{Arg, ArgAction, ArgMatches, Command};
use serde_json::Value;
use std::path::{Path, PathBuf};

const ABOUT_SENDING: &str = "\
You write the text in the editor that EDITOR says. Then you see who gets the mail before you say \
yes. Without a yes it is kept as a draft: `remit outbox` shows it, and `remit send` sends it.

With --text-body or --text-file, such as in a script, nothing is sent. The mail is kept as a \
draft, and --json has its id as outboxMessageId. `remit send` with that id sends it, and is safe \
to repeat.";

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

/// The options of every command that makes or changes a draft.
pub fn shared() -> [Arg; 2] {
    let attach = "A file to send along. Repeat it for more files";
    [
        Arg::new("attach")
            .long("attach")
            .value_name("file")
            .action(ArgAction::Append)
            .value_parser(clap::value_parser!(PathBuf))
            .help(attach),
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
            .about("Send a mail on to somebody else, with its files")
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

/// The account that a person chose with `--account`.
pub async fn account(reader: &Reader<'_>, matches: &ArgMatches) -> Result<Option<Uuid>, Failure> {
    let Some(name) = matches.get_one::<String>("account") else {
        return Ok(None);
    };
    let names = Names::of_accounts(reader.session, &reader.client).await?;
    Ok(Some(names.account(name)?.account_id.clone()))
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

/// Where the text comes from.
enum Text {
    Given(String),
    Editor(Writing),
}

pub async fn run(reader: &Reader<'_>, name: &str, matches: &ArgMatches) -> Result<(), Failure> {
    let attached = attached(matches)?;
    let is_json = matches.get_flag("json");
    let text = match given_text(matches)? {
        Some(text) => Text::Given(text),
        // A forward can do without a word of its own.
        None if name == "forward" && !is_terminal() => Text::Given(String::new()),
        None if !is_terminal() => {
            let text =
                "Give the text with --text-body or --text-file. The editor needs a terminal.";
            return Err(Failure::wrong_use(text.to_owned()));
        }
        None => Text::Editor(match name {
            "write" => Writing::open(name)?,
            name => Writing::open(&format!("{name}-{}", mail(matches)?))?,
        }),
    };
    if let Text::Editor(writing) = &text
        && let Some(id) = writing.draft()?
    {
        return outbox::go_on(reader, id, writing, is_json).await;
    }
    let draft = match name {
        "write" => write(reader, &text, matches).await?,
        name => answer(reader, name == "forward", &text, matches).await?,
    };
    let draft = attach(reader, draft, &attached).await;
    match text {
        Text::Given(_) => outbox::kept(&draft?, is_json),
        Text::Editor(writing) => {
            if draft.is_err() {
                writing.remove()?;
            }
            let draft = draft?;
            writing.note(&draft.1.outbox_message_id)?;
            outbox::offer(reader, &draft, Some(&writing), is_json).await
        }
    }
}

fn mail(matches: &ArgMatches) -> Result<Uuid, Failure> {
    let mail = matches.get_one::<String>("mail").expect("it is required");
    let mail = numbers::mail(mail).map_err(Failure::wrong_use)?;
    Ok(Uuid(mail.message))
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

/// Makes the draft of a new mail.
async fn write(reader: &Reader<'_>, text: &Text, matches: &ArgMatches) -> Result<Draft, Failure> {
    let cc_addresses = addresses(matches, "cc-addresses")?;
    let bcc_addresses = addresses(matches, "bcc-addresses")?;
    let names = Names::read(reader.session, &reader.client).await?;
    let account = names.one_account(matches.get_one("account"))?;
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
    let written = match text {
        Text::Given(text) => format!("{}{signature}", text.trim_end()),
        Text::Editor(writing) => {
            let below = format!(
                "To: {}\nSubject: {}\n",
                visible(&to_addresses.join(", ")),
                visible(subject.as_deref().unwrap_or_default()),
            );
            let text = writing.edit(&signature, &below)?;
            let Some(text) = text.filter(|text| !text.is_empty()) else {
                return Err(nothing_written(writing));
            };
            text
        }
    };
    let body = CreateOutboxMessageInput {
        account_id: account.account_id.clone(),
        to_addresses,
        cc_addresses,
        bcc_addresses,
        subject,
        text_body: Some(written),
        html_body: None,
        in_reply_to: None,
        references: None,
        missing_original_id: None,
        send_immediately: None,
        draft_key: None,
    };
    make(reader, &CreateOutboxMessage { body }, text).await
}

/// Makes the draft of an answer or a forward. The server adds the signature and the original.
async fn answer(
    reader: &Reader<'_>,
    is_forward: bool,
    text: &Text,
    matches: &ArgMatches,
) -> Result<Draft, Failure> {
    let message_id = mail(matches)?;
    let cc_addresses = addresses(matches, "cc-addresses")?;
    let bcc_addresses = addresses(matches, "bcc-addresses")?;
    let account_id = account(reader, matches).await?;
    let mut to_addresses = addresses(matches, "to-addresses")?;
    if is_forward && to_addresses.is_none() {
        to_addresses = Some(ask_recipients()?);
    }
    let written = match text {
        Text::Given(text) => text.clone(),
        Text::Editor(writing) => {
            let operation = DescribeMessage {
                message_id: message_id.clone(),
                body: None,
            };
            let (_, original) = reader.ask(&operation).await?;
            let operation = GetMessageText {
                message_id: message_id.clone(),
            };
            let (_, quoted) = reader.ask(&operation).await?;
            let below = format!(
                "Below your text comes your signature, and then the original:\n\n{}\n{}",
                head(&original),
                lines(&quoted.text, ""),
            );
            match writing.edit("", &below)? {
                None if !is_forward => return Err(nothing_written(writing)),
                text => text.unwrap_or_default(),
            }
        }
    };
    let kind = match is_forward {
        true => MessageDraftKind::Forward,
        false if matches.get_flag("all") => MessageDraftKind::ReplyAll,
        false => MessageDraftKind::Reply,
    };
    let body = CreateMessageDraftInput {
        kind,
        text_body: Some(written),
        to_addresses,
        cc_addresses,
        bcc_addresses,
        account_id,
    };
    let (answer, made) = make(reader, &CreateMessageDraft { message_id, body }, text).await?;
    let left = made.attachments_left_behind.unwrap_or_default();
    if !left.is_empty() {
        eprint!(
            "Not everything goes along:\n{}",
            lines(&left.join("\n"), "  ")
        );
    }
    let mail = serde_json::from_str(&answer).expect("it has all of a draft");
    Ok((answer, mail))
}

fn nothing_written(writing: &Writing) -> Failure {
    let removed = writing.remove().err();
    let text = removed.unwrap_or_else(|| "You wrote nothing, so nothing was sent.".to_owned());
    text.into()
}

/// Makes a draft on the server. What the person wrote stays here when that fails.
async fn make<O: Operation>(
    reader: &Reader<'_>,
    operation: &O,
    text: &Text,
) -> Result<(String, O::Answer), Failure>
where
    O::Refusal: std::fmt::Debug,
{
    let draft = reader.try_ask(operation).await.map_err(|error| {
        let is_doubtful = is_doubtful(&error);
        let mut failure = reader.session.explain(error);
        if is_doubtful {
            failure.text += "\n`remit outbox` shows whether the draft is there. Nothing was sent.";
        }
        if let Text::Editor(writing) = text {
            failure.text = writing.kept(&failure.text);
        }
        failure
    })?;
    outbox::forget_numbers()?;
    Ok(draft)
}

/// Puts the files with a draft, and gives the draft as it is then.
pub async fn attach(
    reader: &Reader<'_>,
    draft: Draft,
    attached: &[&Path],
) -> Result<Draft, Failure> {
    let id = &draft.1.outbox_message_id;
    for (done, path) in attached.iter().enumerate() {
        let stop = |mut failure: Failure, half: &str| {
            let missing = attached[done..].iter();
            let missing: String = missing
                .map(|path| to_paste("attach", &path.to_string_lossy()))
                .collect();
            failure.text += &format!(
                "\n{} isn't with the mail, so nothing was sent. The mail is kept as draft {id}. \
                 To go on: remit edit {id}{half}{missing}",
                visible(&path.to_string_lossy())
            );
            failure
        };
        let room = room(reader, id, path).await;
        let room = room.map_err(|failure| stop(failure, ""))?;
        // The server keeps the place of a file that didn't arrive whole.
        let half = to_paste("remove", &room.filename.0);
        let filled = fill(reader, path, room).await;
        filled.map_err(|failure| stop(failure, &half))?;
    }
    if attached.is_empty() {
        return Ok(draft);
    }
    let operation = GetOutboxMessage {
        outbox_message_id: id.clone(),
    };
    reader.ask(&operation).await.map_err(|mut failure| {
        failure.text += &format!(
            "\nNothing was sent. The mail is kept as draft {id}. To send it: remit send {id}"
        );
        failure
    })
}

/// An option in a command that a person can paste, whatever the file is called. The `=` is for
/// a name that starts with a dash.
fn to_paste(option: &str, file: &str) -> String {
    format!(" --{option}='{}'", visible(file).replace('\'', r"'\''"))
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

async fn room(
    reader: &Reader<'_>,
    outbox_message_id: &Uuid,
    path: &Path,
) -> Result<MintOutboxAttachmentResponse, Failure> {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let kind = mime_guess::from_path(path).first_or_octet_stream();
    let body = MintOutboxAttachmentInput {
        filename: String256(name.into_owned()),
        content_type: String256(kind.to_string()),
        size_bytes: size(path)?,
    };
    let operation = MintOutboxAttachment {
        outbox_message_id: outbox_message_id.clone(),
        may_have_arrived: None,
        body,
    };
    reader.ask(&operation).await.map(|(_, room)| room)
}

async fn fill(
    reader: &Reader<'_>,
    path: &Path,
    room: MintOutboxAttachmentResponse,
) -> Result<(), Failure> {
    let content = std::fs::read(path).map_err(|error| error.to_string())?;
    if i64::try_from(content.len()) != Ok(room.size_bytes) {
        return Err("The file changed while it was read.".to_owned().into());
    }
    let door = files::Files::new(&reader.session.api, &reader.session.token);
    door.put(&room.filename.0, &room.upload_url.0, content)
        .await?;
    let operation = CompleteOutboxAttachment {
        outbox_message_id: room.outbox_message_id,
        outbox_attachment_id: room.outbox_attachment_id,
        may_have_arrived: None,
    };
    reader.ask(&operation).await.map(drop)
}

#[cfg(test)]
mod tests {
    use super::to_paste;
    use std::process::Command;

    #[test]
    fn a_shell_reads_the_name_of_a_file_as_it_is() {
        for file in [
            "Annual report.pdf",
            "Kim's \"$HOME\" `id` \\ *.pdf",
            "-n.pdf",
        ] {
            let line = format!("printf '%s|'{}", to_paste("attach", file));
            let printed = Command::new("sh").arg("-c").arg(line).output().unwrap();
            let printed = String::from_utf8(printed.stdout).unwrap();
            assert_eq!(printed, format!("--attach={file}|"));
        }
    }
}

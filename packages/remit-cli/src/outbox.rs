//! Sending a draft by its id, and seeing what became of it. The server sends one draft once,
//! so an answer that got lost never makes a second mail.

use crate::api::client::{GetOutboxMessage, ListOutboxMessages, SendOutboxMessage};
use crate::api::http::Error;
use crate::api::runtime::visible;
use crate::api::types::{OutboxMessageResponse, OutboxMessageStatus, Uuid};
use crate::mail::{Reader, flag, is_terminal, lines, moment, print, print_json, subject};
use crate::numbers::{ID_LENGTH, is_id};
use crate::{Failure, store, unsure};
use clap::{Arg, ArgMatches, Command};
use std::path::PathBuf;

pub const DRAFT: &str = "The number of the mail in the last `remit outbox`, or its id";

pub fn commands() -> [Command; 2] {
    let draft = || Arg::new("draft").help(DRAFT);
    [
        Command::new("send")
            .about("Send a draft, or try again to send a mail that failed")
            .arg(draft().required(true))
            .arg(crate::compose::option("send", "without-original"))
            .arg(flag("json", "Print what the server sent, unchanged"))
            .after_help(
                "A mail that is on its way or was sent never goes again, so this is safe to repeat.",
            ),
        Command::new("outbox")
            .about("List your drafts, and the mail that waits, failed or may have been sent")
            .arg(draft().help(format!("{DRAFT}. With it you see the whole mail")))
            .arg(flag("json", "Print what the server sent, unchanged"))
            .after_help(
                "Every mail in the list gets a number for `remit send`, until the next list. \
                 A mail that was sent leaves the list once it is in Sent.",
            ),
    ]
}

pub async fn run(reader: &Reader<'_>, name: &str, matches: &ArgMatches) -> Result<(), Failure> {
    let is_json = matches.get_flag("json");
    let draft = matches.get_one::<String>("draft").map(|text| id(text));
    let draft = draft.transpose().map_err(Failure::wrong_use)?;
    match (name, draft) {
        ("send", Some(id)) => {
            let without = matches.get_one::<serde_json::Value>("without-original");
            let without_original = without.and_then(serde_json::Value::as_bool);
            send_again(reader, id, without_original, is_json).await
        }
        (_, Some(outbox_message_id)) => {
            let (text, mail) = reader.ask(&GetOutboxMessage { outbox_message_id }).await?;
            match is_json {
                true => print_json(&text),
                false => print(&whole(&mail)),
            }
        }
        _ => list(reader, is_json).await,
    }
}

/// Sends a draft that has an id already. A mail that may have arrived needs a person who
/// sees the question.
async fn send_again(
    reader: &Reader<'_>,
    outbox_message_id: Uuid,
    without_original: Option<bool>,
    is_json: bool,
) -> Result<(), Failure> {
    let operation = GetOutboxMessage { outbox_message_id };
    let found = reader.client.send(&operation).await;
    let mail = found.map_err(|error| explain(reader, &operation.outbox_message_id, error))?;
    let mut may_have_arrived = None;
    if mail.status == OutboxMessageStatus::Unfiled {
        may_have_arrived = Some(is_terminal());
    }
    if may_have_arrived == Some(true) {
        eprintln!("{}", whole(&mail));
        if !yes("This mail may already have arrived. Send it again?")? {
            eprintln!("Nothing was sent.");
            return Ok(());
        }
    }
    let operation = SendOutboxMessage {
        outbox_message_id: operation.outbox_message_id,
        without_original,
        may_have_arrived,
    };
    send(reader, &operation, is_json).await
}

/// Goes on with a mail whose send had no answer. When it went out, that is what was asked.
pub async fn go_on(reader: &Reader<'_>, id: Uuid, is_json: bool) -> Result<(), Failure> {
    eprintln!(
        "You sent this mail before, as draft {id}, and its answer got lost. Going on with that one."
    );
    let operation = GetOutboxMessage {
        outbox_message_id: id.clone(),
    };
    let (text, mail) = match reader.try_ask(&operation).await {
        Err(Error::Refused { reply, .. }) if reply.status == 404 => {
            unsure::forget(&id)?;
            eprintln!(
                "It isn't in the outbox any more: it was sent, or somebody deleted it. Look in Sent. \
                 To send it once more, run the command again."
            );
            return Ok(());
        }
        found => found.map_err(|error| explain(reader, &id, error))?,
    };
    let is_on_its_way = matches!(
        mail.status,
        OutboxMessageStatus::Queued | OutboxMessageStatus::Sending | OutboxMessageStatus::Sent
    );
    if !is_on_its_way {
        return send_again(reader, id, None, is_json).await;
    }
    unsure::forget(&id)?;
    told(&text, &mail, is_json)
}

/// Sends a draft once. When the answer gets lost it says so, and leaves the rest to a person.
pub async fn send(
    reader: &Reader<'_>,
    operation: &SendOutboxMessage,
    is_json: bool,
) -> Result<(), Failure> {
    let id = &operation.outbox_message_id;
    let answer = reader.try_ask(operation).await;
    if !matches!(&answer, Err(error) if is_doubtful(error)) {
        unsure::forget(id)?;
    }
    let (text, mail) = answer.map_err(|error| explain(reader, id, error))?;
    told(&text, &mail, is_json)
}

fn told(text: &str, mail: &OutboxMessageResponse, is_json: bool) -> Result<(), Failure> {
    if is_json {
        return print_json(text);
    }
    print(&format!(
        "On its way to {}: {}\n`remit outbox` shows it until it is in Sent, and says why when it fails.\n",
        recipients(mail),
        subject(mail.subject.as_deref()),
    ))
}

/// Whether the server can have done it all the same.
pub fn is_doubtful<R>(error: &Error<R>) -> bool {
    match error {
        Error::Refused { reply, .. } => !(400..500).contains(&reply.status) || reply.status == 429,
        _ => true,
    }
}

/// The server's own sentence, and what a person can do about it.
pub fn explain<R: std::fmt::Debug>(reader: &Reader, id: &Uuid, error: Error<R>) -> Failure {
    let advice = match &error {
        Error::Refused { reply, .. } if reply.status == 404 => {
            "It isn't in the outbox any more: it was sent, or somebody deleted it. \
             Look in Sent before you write it again."
                .to_owned()
        }
        Error::Refused { reply, .. } if code(&reply.text) == "forward_original_missing" => {
            format!("To send it all the same, run `remit send {id} --without-original`.")
        }
        error if is_doubtful(error) => {
            format!("To be sure, run `remit send {id}`. That never sends it twice.")
        }
        _ => String::new(),
    };
    let mut failure = reader.session.explain(error);
    if !advice.is_empty() {
        failure.text += &format!("\n{advice}");
    }
    failure
}

fn code(text: &str) -> String {
    let body: serde_json::Value = serde_json::from_str(text).unwrap_or_default();
    body["code"].as_str().unwrap_or_default().to_owned()
}

async fn list(reader: &Reader<'_>, is_json: bool) -> Result<(), Failure> {
    let mut operation = ListOutboxMessages {
        continuation_token: None,
    };
    let mut ids = Vec::new();
    loop {
        let (text, page) = reader.ask(&operation).await?;
        if is_json {
            print_json(&text)?;
        } else {
            let shown = ids.len();
            ids.extend(
                page.items
                    .iter()
                    .map(|mail| mail.outbox_message_id.0.clone()),
            );
            // First the numbers, so that what is on the screen always has one.
            store::write_text(&path()?, &ids.join("\n"))?;
            for (mail, number) in page.items.iter().zip(shown + 1..) {
                print(&row(number, mail))?;
            }
        }
        operation.continuation_token = page.continuation_token.map(|token| token.0);
        if operation.continuation_token.is_none() {
            break;
        }
    }
    if ids.is_empty() && !is_json {
        eprintln!("The outbox is empty.");
    }
    Ok(())
}

fn path() -> Result<PathBuf, String> {
    Ok(store::base("XDG_STATE_HOME", ".local/state")?.join("remit/outbox"))
}

/// Forgets the numbers. A new draft is above the others, so the old ones would point at the
/// wrong mail.
pub fn forget_numbers() -> Result<(), String> {
    store::write_text(&path()?, "")
}

/// The draft that a person points at: its number in the last list, or its id.
pub fn id(text: &str) -> Result<Uuid, String> {
    if is_id(text) {
        return Ok(Uuid(text.to_owned()));
    }
    if text.len() >= ID_LENGTH || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(format!(
            "\"{}\" isn't the number or the id of a mail in the outbox. `remit outbox` shows them.",
            visible(text)
        ));
    }
    let path = path()?;
    let ids = match std::fs::read_to_string(&path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        ids => ids.map_err(|error| format!("{}: {error}", path.display()))?,
    };
    numbered(text, &ids)
}

fn numbered(number: &str, ids: &str) -> Result<Uuid, String> {
    let index = number
        .parse::<usize>()
        .ok()
        .and_then(|own| own.checked_sub(1));
    let found = index.and_then(|index| ids.lines().nth(index));
    let found = found.map(|id| Uuid(id.to_owned()));
    found.ok_or_else(|| {
        format!("The last `remit outbox` has no mail {number}. Run it again to see the numbers.")
    })
}

fn row(number: usize, mail: &OutboxMessageResponse) -> String {
    format!(
        "{number:>4}  {}  {:<18}  {}  {}\n      {}\n{}",
        moment(mail.updated_at),
        status(&mail.status),
        recipients(mail),
        subject(mail.subject.as_deref()),
        mail.outbox_message_id,
        reason(mail, "      "),
    )
}

/// Why it isn't sent, when there is a reason.
fn reason(mail: &OutboxMessageResponse, indent: &str) -> String {
    let missing = mail.missing_original_id.as_ref();
    let missing = missing.map(|_| "Nothing of the mail that it forwards is in it.");
    let reasons = mail.last_error.as_deref().into_iter().chain(missing);
    reasons.map(|reason| lines(reason, indent)).collect()
}

fn status(status: &OutboxMessageStatus) -> String {
    let text = match status {
        OutboxMessageStatus::Draft => "Draft",
        OutboxMessageStatus::Queued => "Waiting",
        OutboxMessageStatus::Sending => "Sending",
        OutboxMessageStatus::Sent => "Sent",
        OutboxMessageStatus::Unfiled => "May have been sent",
        OutboxMessageStatus::Failed => "Failed",
        OutboxMessageStatus::Blocked => "Can't be sent",
        OutboxMessageStatus::Unknown(other) => return visible(other),
    };
    text.to_owned()
}

fn recipients(mail: &OutboxMessageResponse) -> String {
    let all = [&mail.to_addresses, &mail.cc_addresses, &mail.bcc_addresses];
    match people(&all.into_iter().flatten().cloned().collect::<Vec<_>>()) {
        all if all.is_empty() => "(nobody)".to_owned(),
        all => all,
    }
}

fn people(all: &[String]) -> String {
    visible(&all.join(", "))
}

/// Everything above the text of a draft.
pub fn head(mail: &OutboxMessageResponse) -> String {
    let files = mail
        .attachments
        .iter()
        .map(|file| visible(&file.filename.0));
    let lines = [
        ("From", visible(&mail.from_address)),
        ("To", people(&mail.to_addresses)),
        ("Cc", people(&mail.cc_addresses)),
        ("Bcc", people(&mail.bcc_addresses)),
        ("Subject", subject(mail.subject.as_deref())),
        ("Attachments", files.collect::<Vec<_>>().join(", ")),
    ];
    let lines = lines.into_iter().filter(|(_, value)| !value.is_empty());
    lines
        .map(|(name, value)| format!("{:<13}{value}\n", format!("{name}:")))
        .collect()
}

pub fn whole(mail: &OutboxMessageResponse) -> String {
    let text = match (&mail.text_body, &mail.html_body) {
        (Some(text), _) if !text.is_empty() => lines(text, ""),
        (_, Some(html)) if !html.is_empty() => {
            "This mail has only HTML. The app shows it.\n".to_owned()
        }
        _ => "This mail has no text.\n".to_owned(),
    };
    format!(
        "{:<13}{}\n{:<13}{}\n{}{}\n{text}",
        "Status:",
        status(&mail.status),
        "Id:",
        mail.outbox_message_id,
        reason(mail, ""),
        head(mail),
    )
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

#[cfg(test)]
mod tests {
    use super::{id, numbered};

    #[test]
    fn a_number_is_a_place_in_the_last_outbox() {
        let (first, second) = ("a".repeat(25), "b".repeat(25));
        let ids = format!("{first}\n{second}");
        assert_eq!(numbered("2", &ids).unwrap().0, second);
        for number in ["0", "3", "99999999999999999999"] {
            assert!(numbered(number, &ids).is_err(), "{number}");
        }
        assert!(numbered("1", "").is_err());
        assert_eq!(id(&first).unwrap().0, first);
        assert!(id("invoice").is_err());
    }
}

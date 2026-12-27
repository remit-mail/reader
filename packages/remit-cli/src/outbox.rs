//! Sending a draft by its id, and seeing what became of it. The server sends one draft once,
//! so an answer that got lost never makes a second mail.

use crate::api::cli;
use crate::api::client::{GetOutboxMessage, ListOutboxMessages, SendOutboxMessage};
use crate::api::http::Error;
use crate::api::runtime::visible;
use crate::api::types::{OutboxMessageResponse, OutboxMessageStatus, Uuid};
use crate::compose::Draft;
use crate::mail::{Reader, flag, json_text, lines, moment, print, print_json, subject, tell, yes};
use crate::numbers::{ID_LENGTH, is_id};
use crate::writing::Writing;
use crate::{Failure, code, is_doubtful, store};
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
            .arg(cli::force())
            .arg(flag("json", "Print what the server sent, unchanged"))
            .after_help(
                "A mail that is on its way or was sent never goes again, so this is safe to \
                 repeat. It asks first when a mail may already have arrived.",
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
        ("send", Some(id)) => send_again(reader, id, matches).await,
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

/// Sends a draft that has an id already, and asks first when it may have arrived.
async fn send_again(
    reader: &Reader<'_>,
    outbox_message_id: Uuid,
    matches: &ArgMatches,
) -> Result<(), Failure> {
    let operation = GetOutboxMessage { outbox_message_id };
    let found = reader.client.send(&operation).await;
    let mail = found.map_err(|error| explain(reader, &operation.outbox_message_id, error))?;
    let may_have_arrived = may_have_arrived_before(&mail).then_some(true);
    if may_have_arrived.is_some() && !cli::agrees(&again(&mail), matches)? {
        eprintln!("Nothing was sent.");
        return Ok(());
    }
    let without = matches.get_one::<serde_json::Value>("without-original");
    let operation = SendOutboxMessage {
        outbox_message_id: operation.outbox_message_id,
        without_original: without.and_then(serde_json::Value::as_bool),
        may_have_arrived,
    };
    send(reader, &operation, matches.get_flag("json")).await
}

/// Goes on with the mail that this command made before, as the server has it now.
pub async fn go_on(
    reader: &Reader<'_>,
    id: Uuid,
    writing: &Writing,
    is_json: bool,
) -> Result<(), Failure> {
    eprintln!(
        "You didn't finish the last mail of this command, draft {id}. Going on with that one."
    );
    let operation = GetOutboxMessage {
        outbox_message_id: id.clone(),
    };
    let draft = match reader.try_ask(&operation).await {
        Err(Error::Refused { reply, .. }) if reply.status == 404 => {
            // It can also be a draft of another server, or of somebody else on this one.
            let folder = writing.set_aside(&id)?;
            eprintln!(
                "It isn't in this outbox under that id: it was sent, it got another account and \
                 with it a new id, somebody deleted it, or you made it with another sign-in. Look \
                 in Sent and in `remit outbox`, also with that sign-in.\n\
                 Your text is still on this computer, in {}. Delete that folder if you don't need \
                 it any more.\n\
                 To write another mail, run the command again.",
                folder.display()
            );
            return Ok(());
        }
        found => found.map_err(|error| explain(reader, &id, error))?,
    };
    let is_on_its_way = matches!(
        draft.1.status,
        OutboxMessageStatus::Queued | OutboxMessageStatus::Sending | OutboxMessageStatus::Sent
    );
    if is_on_its_way {
        writing.remove()?;
        return told(&draft, is_json);
    }
    offer(reader, &draft, Some(writing), is_json).await
}

/// Asks a person whether a draft goes out. The writing keeps its id until the server took it
/// or the person said no, so that the same command asks the server about this one.
pub async fn offer(
    reader: &Reader<'_>,
    draft: &Draft,
    writing: Option<&Writing>,
    is_json: bool,
) -> Result<(), Failure> {
    let mail = &draft.1;
    let is_sent = agrees(mail)?;
    if is_sent {
        eprintln!("Sending draft {}.", mail.outbox_message_id);
        let operation = SendOutboxMessage {
            outbox_message_id: mail.outbox_message_id.clone(),
            without_original: None,
            may_have_arrived: may_have_arrived_before(mail).then_some(true),
        };
        send(reader, &operation, is_json).await?;
    }
    if let Some(writing) = writing {
        writing.remove()?;
    }
    if !is_sent {
        return kept(draft, is_json);
    }
    Ok(())
}

/// Whether sending it again can deliver it twice. A server from before this was in its answer
/// says it only with the status.
pub fn may_have_arrived_before(mail: &OutboxMessageResponse) -> bool {
    mail.may_have_arrived
        .unwrap_or(mail.status == OutboxMessageStatus::Unfiled)
}

fn agrees(mail: &OutboxMessageResponse) -> Result<bool, String> {
    if may_have_arrived_before(mail) {
        return yes(&again(mail));
    }
    eprint!("\n{}", head(mail));
    yes("Send it?")
}

fn again(mail: &OutboxMessageResponse) -> String {
    let mail = whole(mail);
    format!("\n{mail}\nThis mail may already have arrived. Send it again?")
}

/// Says where a mail is that wasn't sent.
pub fn kept((text, mail): &Draft, is_json: bool) -> Result<(), Failure> {
    match mail.status {
        _ if is_json => tell(&json_text(text)),
        _ if may_have_arrived_before(mail) => tell("Nothing was sent.\n"),
        _ => {
            let id = &mail.outbox_message_id;
            // A server from before the link was in its answer doesn't send one.
            let link = mail.link.iter();
            let link: String = link
                .map(|link| format!("Link: {}\n", visible(link)))
                .collect();
            tell(&format!(
                "It is kept as a draft, and not sent. Send it with: remit send {id}\n{link}"
            ))
        }
    }
}

/// Sends a draft once. When the answer gets lost it says so, and leaves the rest to a person.
async fn send(
    reader: &Reader<'_>,
    operation: &SendOutboxMessage,
    is_json: bool,
) -> Result<(), Failure> {
    let sent = reader.try_ask(operation).await;
    let sent = sent.map_err(|error| explain(reader, &operation.outbox_message_id, error))?;
    told(&sent, is_json)
}

fn told((text, mail): &Draft, is_json: bool) -> Result<(), Failure> {
    if is_json {
        return tell(&json_text(text));
    }
    tell(&format!(
        "On its way to {}: {}\n`remit outbox` shows it until it is in Sent, and says why when it fails.\n",
        recipients(mail),
        subject(mail.subject.as_deref()),
    ))
}

/// The server's own sentence, and what a person can do about it.
pub fn explain<R: std::fmt::Debug>(reader: &Reader, id: &Uuid, error: Error<R>) -> Failure {
    let advice = match &error {
        Error::Refused { reply, .. } if reply.status == 404 => {
            "It isn't in the outbox under this id any more: it was sent, it got another account \
             and with it a new id, or somebody deleted it. Look in `remit outbox` and in Sent \
             before you write it again."
                .to_owned()
        }
        Error::Refused { reply, .. } if code(reply) == "forward_original_missing" => {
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

async fn list(reader: &Reader<'_>, is_json: bool) -> Result<(), Failure> {
    let mut operation = ListOutboxMessages {
        continuation_token: None,
        status: None,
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

/// Forgets the numbers. A new draft is above the others, and one that got another account has
/// another id, so the old ones would point at the wrong mail.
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
        status(mail),
        recipients(mail),
        subject(mail.subject.as_deref()),
        mail.outbox_message_id,
        reason(mail, "      "),
    )
}

/// Why it isn't sent, when there is a reason.
fn reason(mail: &OutboxMessageResponse, indent: &str) -> String {
    let missing = mail.missing_original_id.as_ref();
    let missing = missing.map(|_| "Not all of the mail that it forwards is in it.");
    let reasons = mail.last_error.as_deref().into_iter().chain(missing);
    reasons.map(|reason| lines(reason, indent)).collect()
}

fn status(mail: &OutboxMessageResponse) -> String {
    let text = match &mail.status {
        OutboxMessageStatus::Draft => "Draft",
        OutboxMessageStatus::Queued => "Waiting",
        OutboxMessageStatus::Sending => "Sending",
        OutboxMessageStatus::Sent => "Sent",
        OutboxMessageStatus::Unfiled => "May have been sent",
        OutboxMessageStatus::Failed if may_have_arrived_before(mail) => "May have been sent",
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
        status(mail),
        "Id:",
        mail.outbox_message_id,
        reason(mail, ""),
        head(mail),
    )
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

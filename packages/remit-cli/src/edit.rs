//! Going on with a draft that is on the server already, also one from the app.

use crate::api::client::{GetOutboxMessage, UpdateOutboxMessage};
use crate::api::runtime::visible;
use crate::api::types::{
    OutboxAttachmentResponse, OutboxMessageResponse, OutboxMessageStatus, UpdateOutboxMessageInput,
    Uuid,
};
use crate::compose::{self, addresses, given_text, option, value};
use crate::mail::{Reader, is_terminal};
use crate::writing::Writing;
use crate::{Failure, outbox};
use clap::{Arg, ArgAction, ArgMatches, Command};

const NOTHING: UpdateOutboxMessageInput = UpdateOutboxMessageInput {
    account_id: None,
    attachment_ids: None,
    to_addresses: None,
    cc_addresses: None,
    bcc_addresses: None,
    subject: None,
    text_body: None,
    html_body: None,
    in_reply_to: None,
    references: None,
    missing_original_id: None,
};

pub fn command() -> Command {
    let instead = |name, alias, help: &str| {
        let option = option("from-message", name).help(help.to_owned());
        option.visible_alias(alias)
    };
    // The contract takes an id. Here it is a name or an address, as in the other commands.
    let sender =
        "The account to send from, instead of the one in the draft: its address or its name";
    let account = option("update", "account-id")
        .id("account")
        .long("account")
        .value_parser(clap::value_parser!(String))
        .help(sender);
    let [text, file] = compose::text("create");
    let text = text.help("The new text of the whole mail, also of its signature and quote");
    let remove = "A file to take off: its name, or 2 for the second one. Repeat it for more files";
    Command::new("edit")
        .about("Go on with a draft, also one from the app: its text, files, account and recipients")
        .arg(Arg::new("draft").required(true).help(outbox::DRAFT))
        .args([
            instead(
                "to-addresses",
                "to",
                "Who gets it, instead of those in the draft",
            ),
            instead(
                "cc-addresses",
                "cc",
                "Who gets a copy, instead of those in the draft",
            ),
            instead(
                "bcc-addresses",
                "bcc",
                "Who gets a copy that nobody else sees, instead of those in the draft",
            ),
            option("create", "subject"),
            account,
            text,
            file,
            Arg::new("remove")
                .long("remove")
                .value_name("file")
                .action(ArgAction::Append)
                .help(remove),
        ])
        .args(compose::shared())
        .after_help(
            "Without an option you change the text in the editor that EDITOR says. Then you see \
             who gets the mail before you say yes. Without a yes it stays a draft.\n\n\
             With options only what they say changes, and nothing is sent. `remit send` sends it.\n\n\
             With another account the draft gets a new id and link, which you see then. The old id \
             stops working. Its text stays as it is, also the signature. A mail that may \
             already have arrived keeps its account.\n\n\
             A draft with formatting keeps it, until you change the text here: then it goes out \
             as plain text.\n\n\
             When the draft changed somewhere else while you were writing, nothing is saved over \
             it. Your text stays on this computer, and the same command goes on with it.",
        )
}

pub async fn run(reader: &Reader<'_>, matches: &ArgMatches) -> Result<(), Failure> {
    let id = matches.get_one::<String>("draft").expect("it is required");
    let id = outbox::id(id).map_err(Failure::wrong_use)?;
    let attached = compose::attached(matches)?;
    let removed = matches.get_many::<String>("remove").into_iter().flatten();
    let removed: Vec<_> = removed.collect();
    let mut body = UpdateOutboxMessageInput {
        account_id: compose::account(reader, matches).await?,
        to_addresses: addresses(matches, "to-addresses")?,
        cc_addresses: addresses(matches, "cc-addresses")?,
        bcc_addresses: addresses(matches, "bcc-addresses")?,
        subject: value(matches, "subject"),
        text_body: given_text(matches)?,
        ..NOTHING
    };
    let is_open = body == NOTHING && attached.is_empty() && removed.is_empty();
    if is_open && !is_terminal() {
        let text =
            "Say what to change, such as --text-file or --attach. The editor needs a terminal.";
        return Err(Failure::wrong_use(text.to_owned()));
    }

    let operation = GetOutboxMessage {
        outbox_message_id: id.clone(),
    };
    let found = reader.try_ask(&operation).await;
    let (answer, mail) = found.map_err(|error| outbox::explain(reader, &id, error))?;
    refuse_unless_open(&mail)?;
    if !removed.is_empty() {
        body.attachment_ids = Some(kept(&mail.attachments, &removed)?);
    }
    let mut writing = None;
    if is_open || body.text_body.is_some() {
        refuse_only_html(&mail)?;
    }
    if is_open {
        let own = Writing::open(&format!("edit-{id}"))?;
        let below = format!("The draft on the server:\n\n{}", outbox::whole(&mail));
        body.text_body = own.edit(mail.text_body.as_deref().unwrap_or_default(), &below)?;
        if body.text_body.as_deref() == Some("") {
            own.remove()?;
            let text = "You left no text, so nothing was changed or sent.";
            return Err(text.to_owned().into());
        }
        writing = Some(own);
    }
    if body.text_body.is_some() {
        body.html_body = Some(String::new());
    }

    let mut draft = (answer, mail);
    if body != NOTHING {
        let operation = UpdateOutboxMessage {
            outbox_message_id: id,
            may_have_arrived: None,
            if_match: Some(draft.1.updated_at.to_string()),
            body,
        };
        draft = reader.ask(&operation).await.map_err(|mut failure| {
            if let Some(writing) = &writing {
                failure.text = writing.kept(&failure.text);
            }
            failure
        })?;
        if draft.1.outbox_message_id != operation.outbox_message_id {
            outbox::forget_numbers()?;
        }
    }
    if let Some(writing) = writing {
        writing.remove()?;
    }
    let draft = compose::attach(reader, draft, &attached).await?;
    let is_json = matches.get_flag("json");
    match is_open {
        true => outbox::offer(reader, &draft, None, is_json).await,
        false => outbox::kept(&draft, is_json),
    }
}

fn refuse_unless_open(mail: &OutboxMessageResponse) -> Result<(), String> {
    let id = &mail.outbox_message_id;
    if outbox::may_have_arrived_before(mail) {
        return Err(format!(
            "This mail may already have arrived, so it wasn't changed. `remit send {id}` asks \
             whether to send it again, and the app can change it."
        ));
    }
    match mail.status {
        OutboxMessageStatus::Draft | OutboxMessageStatus::Failed | OutboxMessageStatus::Blocked => {
            Ok(())
        }
        _ => Err("This mail is on its way, so it can't be changed any more.".to_owned()),
    }
}

/// The text of a mail that has HTML too goes out as plain text once it is changed here.
fn refuse_only_html(mail: &OutboxMessageResponse) -> Result<(), String> {
    let html = mail.html_body.as_deref().unwrap_or_default();
    if !shows_something(html) {
        return Ok(());
    }
    if mail
        .text_body
        .as_deref()
        .unwrap_or_default()
        .trim()
        .is_empty()
    {
        let text = "This draft has only HTML, so its text can be changed only in the app.";
        return Err(text.to_owned());
    }
    eprintln!("This draft has formatting. When you change its text here, it becomes plain text.");
    Ok(())
}

/// The app writes tags for a mail in which nobody wrote anything yet.
fn shows_something(html: &str) -> bool {
    let after_tag =
        |piece: &str| piece.split_once('>').map_or(piece, |(_, text)| text).trim() != "";
    html.contains("<img") || html.split('<').any(after_tag)
}

/// The files that stay when these are taken off.
fn kept(files: &[OutboxAttachmentResponse], removed: &[&String]) -> Result<Vec<Uuid>, Failure> {
    let mut stays = vec![true; files.len()];
    for wanted in removed {
        let number = wanted.parse::<usize>().ok();
        let is_wanted = |index: &usize| {
            number == Some(index + 1) || files[*index].filename.0 == wanted.as_str()
        };
        let found: Vec<_> = (0..files.len()).filter(is_wanted).collect();
        let [index] = found[..] else {
            let line = |(file, number): (&OutboxAttachmentResponse, usize)| {
                format!("\n  {number}  {}", visible(&file.filename.0))
            };
            let all: String = files.iter().zip(1..).map(line).collect();
            return Err(Failure::wrong_use(format!(
                "\"{}\" isn't one file of this draft. It has {}:{all}",
                visible(wanted),
                files.len(),
            )));
        };
        stays[index] = false;
    }
    let files = files.iter().zip(stays).filter(|(_, stays)| *stays);
    Ok(files
        .map(|(file, _)| file.outbox_attachment_id.clone())
        .collect())
}

#[cfg(test)]
mod tests {
    use super::shows_something;

    #[test]
    fn an_empty_mail_of_the_app_has_no_formatting_to_lose() {
        for html in ["", "<p><br></p>", "<div lang=\"en\"><p> </p></div>"] {
            assert!(!shows_something(html), "{html}");
        }
        for html in ["<p>Hello</p>", "Hello", "<p><img src=\"cid:a\"></p>"] {
            assert!(shows_something(html), "{html}");
        }
    }
}

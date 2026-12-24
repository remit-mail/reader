//! Moving mail, taking it back, and erasing it for good. A person points at mail as in `read`,
//! and every move is written down before it goes out, so that `undo` can put it back.

use crate::api::client::{
    DeleteLabel, DeleteMessages, DescribeMessage, EmptyTrash, GetLabel, GetTrash, MoveMessages,
};
use crate::api::commands::COMMANDS;
use crate::api::http::{self, Client, Error, Operation, Reply};
use crate::api::runtime::visible;
use crate::api::types::{
    AccountResponse, BulkMessageOutcome, DeleteMessagesInput, DescribeMessageResponse,
    MessageBulkOperationResult, MessageStatus, MoveMessagesInput, Uuid,
};
use crate::last::{Change, Last, Move};
use crate::mail::{flag, json_text, moment, person, subject};
use crate::names::{Names, trash};
use crate::{Failure, Session, numbers};
use clap::{Arg, ArgMatches, Command};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::io::{IsTerminal, Write};
use std::time::Duration;
use tokio::task::JoinSet;

const MAILS: &str = "The mail: numbers in the last list, also as in 2-5, links or message ids";
const JSON: &str = "Print what the server sent, unchanged, one answer for each request";

/// How often to send the same mail while the mail server still works on it. The server waits a few
/// seconds each time, so with the pauses in between this ends after about two minutes.
const TRIES: usize = 10;
const FIRST_PAUSE: Duration = Duration::from_secs(1);
const LONGEST_PAUSE: Duration = Duration::from_secs(15);
/// How many mails to look up at the same time.
const LOOKS: usize = 8;

pub fn commands() -> [Command; 3] {
    let to = "The folder: its path, its name or its role, such as Archive. \
              Each mail stays in its own account";
    let to = Arg::new("to").long("to").value_name("folder").help(to);
    [
        Command::new("move")
            .about("Move mail to another folder")
            .arg(mails())
            .arg(to.required(true))
            .arg(flag("json", JSON))
            .after_help("`remit undo` puts it back."),
        Command::new("erase")
            .about("Erase mail that is in Trash for good")
            .arg(mails())
            .arg(flag("json", JSON))
            .after_help(
                "It shows the mail and asks first, so it needs a person in a terminal. Mail that \
                 isn't in Trash stays: move it there with `remit trash`.",
            ),
        Command::new("undo")
            .about("Put back what the last `remit move` or `remit trash` moved")
            .arg(flag("json", JSON))
            .after_help(
                "It waits while the mail server still works on that move. Mail that has moved \
                 again since stays where it is. Erased mail never comes back. \
                 `remit messages move` and `remit messages delete` can't be undone here.",
            ),
    ]
}

/// Puts `trash` and `labels delete` next to the commands that the contract has there.
pub fn add_to_generated(command: Command) -> Command {
    let account = "The account: its address or its name. Not needed when there is only one";
    let empty = Command::new("empty")
        .about("Erase everything in Trash for good")
        .arg(Arg::new("account").long("account").help(account))
        .arg(flag("json", "Print what the server sent, unchanged"))
        .after_help(
            "It says how many mails go and asks first, so it needs a person in a terminal.",
        );
    let label = Arg::new("label").required(true);
    let delete = Command::new("delete")
        .about("Delete a label and the filters that use it")
        .arg(label.help("The name of the label"))
        .arg(flag("yes", "Go on without a question"))
        .after_help("Its folders stay on the mail server, with the mail in them.");
    command
        .mut_subcommand("trash", |own| {
            own.about("Move mail to Trash, or empty it")
                .arg(mails())
                .arg(flag("json", JSON))
                .after_help("`remit undo` puts the mail back, as long as it isn't erased.")
                .subcommand_required(false)
                .subcommand_negates_reqs(true)
                .args_conflicts_with_subcommands(true)
                .subcommand(empty)
        })
        .mut_subcommand("labels", |own| {
            own.about("Make, change and delete labels")
                .subcommand(delete)
        })
}

fn mails() -> Arg {
    let mails = Arg::new("mails").value_name("mail").num_args(1..);
    mails.required(true).help(MAILS)
}

/// How many mails the server takes in one request.
fn most() -> usize {
    let mut commands = COMMANDS.iter();
    let own = commands.find(|own| own.name == ["messages", "delete"]);
    let mut arguments = own.expect("the contract erases mail").arguments.iter();
    let ids = arguments.find(|own| own.name == "message-ids");
    let limits = ids.and_then(|own| own.items);
    limits
        .expect("the contract limits the mails of a request")
        .1
}

pub async fn run(session: &Session, name: &str, matches: &ArgMatches) -> Result<(), Failure> {
    let (name, matches) = matches.subcommand().unwrap_or((name, matches));
    if name == "delete" {
        return delete_label(session, matches).await;
    }
    let tidy = Tidy {
        session,
        client: session.client(),
        is_json: matches.get_flag("json"),
    };
    match name {
        "move" => tidy.move_to(matches, matches.get_one("to")).await,
        "trash" => tidy.move_to(matches, None).await,
        "erase" => tidy.erase(matches).await,
        "empty" => tidy.empty(matches).await,
        "undo" => tidy.undo().await,
        name => unreachable!("there is no command {name}"),
    }
}

async fn delete_label(session: &Session, matches: &ArgMatches) -> Result<(), Failure> {
    let client = session.client();
    let names = Names::read(session, &client).await?;
    let wanted = matches.get_one::<String>("label").expect("it is required");
    let label_id = names.label(wanted)?.label_id.clone();
    let account_id = names.any_account()?.account_id.clone();
    let get = GetLabel {
        account_id: account_id.clone(),
        label_id: label_id.clone(),
    };
    let label = session.send(&client, &get).await?;
    let name = visible(&label.name.0);
    let filters = match label.filter_count {
        0 => "No filter uses it.".to_owned(),
        1 => "The 1 filter that uses it goes too.".to_owned(),
        count => format!("The {count} filters that use it go too."),
    };
    let what = format!(
        "This deletes the label \"{name}\" and takes it off all mail. {filters} \
         Its folders stay, with the mail in them."
    );
    if !matches.get_flag("yes") {
        if !can_ask() {
            let way = "Nothing was sent. Add --yes to go on without a question.";
            return Err(Failure::wrong_use(format!("{what}\n{way}")));
        }
        ask_first(&what)?;
    }
    let delete = DeleteLabel {
        account_id,
        label_id,
    };
    session.send(&client, &delete).await?;
    tell(&format!("The label \"{name}\" is deleted.\n"))
}

/// Asks somebody who sees the question, before something goes for good.
fn ask_first(what: &str) -> Result<(), Failure> {
    eprint!("{what}\nGo on? [y/N] ");
    let mut answer = String::new();
    let read = std::io::stdin().read_line(&mut answer);
    read.map_err(|error| error.to_string())?;
    match answer.trim() {
        "y" | "Y" | "yes" => Ok(()),
        _ => Err(Failure::wrong_use("Nothing was sent.".to_owned())),
    }
}

fn can_ask() -> bool {
    std::io::stdin().is_terminal() && std::io::stderr().is_terminal()
}

/// Stops a script before it asks the server anything.
fn check_person() -> Result<(), Failure> {
    let text = "Nothing was erased. Only a person in a terminal can say yes to erasing mail for \
                good, so a script can't do this. A script can move mail to Trash with \
                `remit trash`.";
    match can_ask() {
        true => Ok(()),
        false => Err(Failure::wrong_use(text.to_owned())),
    }
}

/// The result of a change has to arrive, so a reader that has gone is an error too.
fn tell(text: &str) -> Result<(), Failure> {
    let mut out = std::io::stdout();
    let written = out.write_all(text.as_bytes()).and_then(|()| out.flush());
    written.map_err(|error| Error::<()>::Output(error).into())
}

fn count(mails: usize) -> String {
    match mails {
        1 => "1 mail".to_owned(),
        mails => format!("{mails} mails"),
    }
}

/// A mail as it is now.
struct Found {
    id: String,
    folder: Uuid,
    /// Whether it is being erased.
    is_going: bool,
    /// The line of the mail in a question.
    line: String,
    subject: String,
    link: String,
}

impl From<DescribeMessageResponse> for Found {
    fn from(mail: DescribeMessageResponse) -> Self {
        let DescribeMessageResponse {
            message, envelope, ..
        } = mail;
        let subject = subject(envelope.subject.as_deref());
        let from = envelope.from.first();
        let from = from.map_or("(no sender)".to_owned(), person);
        Self {
            line: format!("  {}  {from}  {subject}\n", moment(envelope.date)),
            subject,
            link: visible(message.link.as_deref().unwrap_or(&message.message_id.0)),
            is_going: matches!(
                message.status,
                MessageStatus::Deleting | MessageStatus::Deleted
            ),
            id: message.message_id.0,
            folder: message.mailbox_id,
        }
    }
}

/// What to do with mail of one account.
enum Order {
    Move { to: Uuid },
    Trash { to: Uuid },
    Erase { trash: Uuid },
    Back { from: Uuid, to: Uuid },
}

/// Why the server did nothing with a request, or may have done something.
enum Stop {
    /// It still works on an earlier move of this mail, so all mail of the request stayed.
    Busy,
    Refused(Failure),
    Doubtful(Failure),
}

#[derive(Default)]
struct Report {
    moved: Vec<BulkMessageOutcome>,
    /// How many were in the right folder before.
    there: usize,
    accepted: usize,
    /// Mail that the server didn't touch.
    left: Vec<String>,
    /// Mail of which the server didn't erase some, and only gave their number.
    partly: Vec<String>,
    not_erased: usize,
    /// Mail that the mail server still works on.
    busy: usize,
    /// Mail that an undo didn't move, and that can still go back.
    unfinished: usize,
    delayed: usize,
    gone: usize,
    reasons: Vec<String>,
    /// Nothing more is sent, and a part may have been done.
    is_doubtful: bool,
}

struct Tidy<'a> {
    session: &'a Session,
    client: Client,
    is_json: bool,
}

impl Tidy<'_> {
    /// Where each mail is now, in the same order, and how many there no longer are.
    async fn look(&self, ids: &[String]) -> Result<(Vec<Found>, usize), Failure> {
        let mut found: Vec<Option<Found>> = ids.iter().map(|_| None).collect();
        let mut rest = ids.iter().enumerate();
        let mut asked = JoinSet::new();
        loop {
            while asked.len() < LOOKS
                && let Some((index, id)) = rest.next()
            {
                let client = self.client.clone();
                let message_id = Uuid(id.clone());
                let ask = DescribeMessage {
                    message_id,
                    body: Some(false),
                };
                asked.spawn(async move { (index, client.send(&ask).await) });
            }
            let Some(answer) = asked.join_next().await else {
                break;
            };
            match answer.expect("a request doesn't panic") {
                (index, Ok(mail)) => found[index] = Some(mail.into()),
                (_, Err(Error::Refused { reply, .. })) if reply.status == 404 => {}
                (_, Err(error)) => return Err(self.session.explain(error)),
            }
        }
        let found: Vec<_> = found.into_iter().flatten().collect();
        let gone = ids.len() - found.len();
        Ok((found, gone))
    }

    /// The mail that a person points at, of each account, in the order in which it comes up.
    async fn chosen<'a>(
        &self,
        matches: &ArgMatches,
        names: &'a Names,
    ) -> Result<(Vec<(&'a AccountResponse, Vec<Found>)>, Report), Failure> {
        let texts = matches.get_many::<String>("mails").into_iter().flatten();
        let texts: Vec<_> = texts.map(String::as_str).collect();
        let mails = numbers::mails(&texts).map_err(Failure::wrong_use)?;
        let ids: Vec<_> = mails.into_iter().map(|mail| mail.message).collect();
        let (found, gone) = self.look(&ids).await?;
        let mut all: Vec<(&AccountResponse, Vec<Found>)> = Vec::new();
        for mail in found {
            let account = names.account_of(&mail.folder).ok_or_else(|| {
                let subject = &mail.subject;
                format!("The folder of this mail isn't there, so nothing was done: {subject}")
            })?;
            let mut known = all.iter_mut();
            match known.find(|(own, _)| own.account_id == account.account_id) {
                Some((_, mails)) => mails.push(mail),
                None => all.push((account, vec![mail])),
            }
        }
        let report = Report {
            gone,
            ..Report::default()
        };
        Ok((all, report))
    }

    /// Moves mail to a folder, or to Trash without one.
    async fn move_to(&self, matches: &ArgMatches, to: Option<&String>) -> Result<(), Failure> {
        let names = Names::read(self.session, &self.client).await?;
        let (all, mut report) = self.chosen(matches, &names).await?;
        let mut orders = Vec::new();
        // Every folder is known before the first mail moves.
        for (account, found) in all {
            let order = match to {
                Some(name) => Order::Move {
                    to: names.folder(name, Some(account))?.mailbox_id.clone(),
                },
                None => Order::Trash {
                    to: trash_of(account)?.clone(),
                },
            };
            orders.push((order, found));
        }
        let mut last = Last::open()?;
        let mut journal = Journal::new(&mut last, &self.session.api);
        for (order, found) in orders {
            let to = order.to();
            let place = names.place(&to.0);
            let (there, found): (Vec<_>, Vec<_>) =
                found.into_iter().partition(|mail| mail.folder == *to);
            report.there = there.len();
            let done = report.moved.len();
            let moves = found.iter().map(|mail| mail.goes_to(to)).collect();
            self.send(&order, moves, &mut journal, &mut report).await;
            say_there(&mut report, &place);
            self.say_moved(&format!("to {place}"), &report.moved[done..], &found)?;
            if report.is_doubtful {
                break;
            }
        }
        if !report.moved.is_empty() || report.is_doubtful {
            eprintln!("The mail server follows shortly. `remit undo` puts back what moved.");
        }
        let left = self.left(&mut report).await;
        finish(&names, report, left.unwrap_or_default(), "Try again later.")
    }

    fn say_moved(
        &self,
        place: &str,
        moved: &[BulkMessageOutcome],
        found: &[Found],
    ) -> Result<(), Failure> {
        if self.is_json || moved.is_empty() {
            return Ok(());
        }
        let mut text = format!("Moved {} {place}\n", count(moved.len()));
        for own in moved {
            let mut found = found.iter();
            let mail = found.find(|mail| mail.id == own.message_id.0);
            let subject = mail.map_or(String::new(), |mail| format!("{}  ", mail.subject));
            let link = visible(own.link.as_deref().unwrap_or(&own.message_id.0));
            text += &format!("  {subject}{link}\n");
        }
        tell(&text)
    }

    async fn erase(&self, matches: &ArgMatches) -> Result<(), Failure> {
        check_person()?;
        let names = Names::read(self.session, &self.client).await?;
        let (all, mut report) = self.chosen(matches, &names).await?;
        let mut orders = Vec::new();
        for (account, found) in all {
            let trash = trash_of(account)?.clone();
            let is_inside = |mail: &Found| mail.folder == trash && !mail.is_going;
            let (inside, outside): (Vec<_>, Vec<_>) = found.into_iter().partition(is_inside);
            report.left.extend(outside.into_iter().map(|mail| mail.id));
            if !inside.is_empty() {
                orders.push((Order::Erase { trash }, inside));
            }
        }
        let going: Vec<_> = orders.iter().flat_map(|(_, found)| found).collect();
        if going.is_empty() {
            let text = "Nothing was erased, because only mail in Trash can be.";
            report.reasons.push(text.to_owned());
            let left = self.left(&mut report).await;
            return finish(&names, report, left.unwrap_or_default(), "");
        }
        let list: String = going.iter().map(|mail| mail.line.as_str()).collect();
        let places = orders.iter().map(|(order, _)| names.place(&order.to().0));
        let places: Vec<_> = places.collect();
        let what = erases(going.len(), &places.join(" and "));
        ask_first(&format!("{list}{what}"))?;
        let mut last = Last::open()?;
        let mut journal = Journal::new(&mut last, &self.session.api);
        for (order, found) in orders {
            let moves = found.iter().map(|mail| mail.goes_to(order.to())).collect();
            self.send(&order, moves, &mut journal, &mut report).await;
            if report.is_doubtful {
                break;
            }
        }
        if report.accepted > 0 && !self.is_json {
            tell(&erased(report.accepted))?;
        }
        let left = self.left(&mut report).await;
        finish(&names, report, left.unwrap_or_default(), "Try again later.")
    }

    async fn empty(&self, matches: &ArgMatches) -> Result<(), Failure> {
        check_person()?;
        let names = Names::read(self.session, &self.client).await?;
        let account = names.one_account(matches.get_one("account"))?;
        let account_id = account.account_id.clone();
        let place = names.place(&trash_of(account)?.0);
        loop {
            let get = GetTrash {
                account_id: account_id.clone(),
            };
            let now = self.session.send(&self.client, &get).await?;
            if now.arriving_count > 0 {
                let arriving = count(number(now.arriving_count));
                eprintln!("Still on the way to {place}, and not erased now: {arriving}");
            }
            if now.message_count == 0 {
                eprintln!("There is nothing to erase in {place}.");
                return Ok(());
            }
            let total = number(now.message_count);
            ask_first(&erases(total, &place))?;
            // Before the mail goes, so that nothing after it can fail unsaid.
            let mut last = Last::open()?;
            let empty = EmptyTrash {
                account_id: account_id.clone(),
                confirmation: Some(now.confirmation),
            };
            let (text, answer) = match self.ask(&empty).await {
                Ok(answer) => answer,
                Err(Error::Refused { reply, .. }) if code(&reply) == "trash_changed" => {
                    eprintln!("{place} holds other mail by now, so nothing was erased.");
                    continue;
                }
                Err(error) => return Err(self.session.explain(error)),
            };
            let gone = number(answer.deleted_count);
            tell(&match self.is_json {
                true => json_text(&text),
                false => erased(gone),
            })?;
            last.note_erased()?;
            if self.is_json {
                return Ok(());
            }
            return match total.saturating_sub(gone) {
                0 => Ok(()),
                left => {
                    let left = count(left);
                    Err(format!("Left Trash in the meantime, so it stays: {left}").into())
                }
            };
        }
    }

    async fn undo(&self) -> Result<(), Failure> {
        let mut last = Last::open()?;
        let Some(change) = last.change().cloned() else {
            let text = "There is no move to undo. Only mail that `remit move` or `remit trash` \
                        moved can go back, and erased mail can't.";
            return Err(text.to_owned().into());
        };
        if change.api != self.session.api {
            let text = format!(
                "The last move was on another server: {}. Sign in there to undo it.",
                visible(&change.api)
            );
            return Err(text.into());
        }
        if change.erased_since {
            eprintln!(
                "The mail you erased can't come back. This only undoes the move before that."
            );
        }
        let names = Names::read(self.session, &self.client).await?;
        let mut groups: Vec<Vec<Move>> = Vec::new();
        for own in change.moves {
            let is_same = |group: &&mut Vec<Move>| {
                let first = &group[0];
                (&first.from, &first.to) == (&own.from, &own.to)
            };
            match groups.iter_mut().find(is_same) {
                Some(group) => group.push(own),
                None => groups.push(vec![own]),
            }
        }
        let mut journal = Journal::new(&mut last, &self.session.api);
        let mut report = Report::default();
        // The folder that each mail that didn't go back should still be in.
        let mut from = HashMap::new();
        for group in groups {
            let order = Order::Back {
                from: Uuid(group[0].to.clone()),
                to: Uuid(group[0].from.clone()),
            };
            let (done, stayed) = (report.moved.len(), report.left.len());
            self.send(&order, group, &mut journal, &mut report).await;
            let place = names.place(&order.to().0);
            say_there(&mut report, &place);
            self.say_moved(&format!("back to {place}"), &report.moved[done..], &[])?;
            if let Order::Back { from: folder, .. } = &order {
                let left = report.left[stayed..].iter();
                from.extend(left.map(|id| (id.clone(), folder.clone())));
            }
            if report.is_doubtful {
                break;
            }
        }
        let left = self.left(&mut report).await;
        let mut others = Vec::new();
        // Without an answer about what stayed, all of it can still go back.
        if let Some(left) = left {
            let (stays, moved): (Vec<_>, Vec<_>) = left
                .into_iter()
                .partition(|mail| from.get(&mail.id) == Some(&mail.folder));
            stays.iter().for_each(|mail| drop(from.remove(&mail.id)));
            let done: Vec<_> = from.into_keys().collect();
            last.forget(&done)?;
            let (going, unfinished): (Vec<_>, Vec<_>) =
                stays.into_iter().partition(|mail| mail.is_going);
            report.unfinished = unfinished.len();
            others.extend(going);
            others.extend(moved);
        }
        let later = "`remit undo` goes on with the rest.";
        finish(&names, report, others, later)
    }

    /// Sends an order for all this mail, as many mails at a time as the server takes. What goes
    /// wrong is in the report, next to what was done before that.
    async fn send(
        &self,
        order: &Order,
        moves: Vec<Move>,
        journal: &mut Journal<'_>,
        report: &mut Report,
    ) {
        if let Err(failure) = self.send_all(order, &moves, journal, report).await {
            report.reasons.push(failure.text);
            report.is_doubtful = true;
        }
    }

    async fn send_all(
        &self,
        order: &Order,
        moves: &[Move],
        journal: &mut Journal<'_>,
        report: &mut Report,
    ) -> Result<(), Failure> {
        let mut unsent = moves.len();
        let mut tries = TRIES;
        for batch in moves.chunks(most()) {
            journal.before(order, batch)?;
            match self.send_patiently(order, &ids(batch), tries).await {
                Ok((text, mut answer)) => {
                    let place = |mail: &BulkMessageOutcome| {
                        let mut batch = batch.iter();
                        batch.position(|own| own.message == mail.message_id.0)
                    };
                    let moved = answer.messages.iter_mut();
                    moved.for_each(|moved| moved.sort_by_key(place));
                    let noted = journal.after(order, batch, &answer);
                    count_in(order, &ids(batch), answer, report);
                    noted?;
                    if self.is_json {
                        tell(&json_text(&text))?;
                    }
                    tries = TRIES;
                }
                Err(Stop::Busy) => {
                    journal.nothing(order, batch)?;
                    report.busy += batch.len();
                    // The rest most likely waits for the same, so it gets one chance.
                    tries = 1;
                }
                Err(Stop::Refused(failure)) => {
                    journal.nothing(order, batch)?;
                    report.reasons.push(failure.text);
                    report.reasons.push(format!("Not done: {}", count(unsent)));
                    break;
                }
                Err(Stop::Doubtful(failure)) => {
                    journal.doubt(order)?;
                    report.reasons.push(failure.text);
                    let unsure = count(batch.len());
                    report.reasons.push(format!("Not sure: {unsure}"));
                    let unsent = unsent - batch.len();
                    if unsent > 0 {
                        report.reasons.push(format!("Not sent: {}", count(unsent)));
                    }
                    report.is_doubtful = true;
                    break;
                }
            }
            unsent -= batch.len();
        }
        Ok(())
    }

    /// Sends the same request again while the mail server still works on mail in it.
    async fn send_patiently(
        &self,
        order: &Order,
        ids: &[String],
        tries: usize,
    ) -> Result<(String, MessageBulkOperationResult), Stop> {
        let mut pause = FIRST_PAUSE;
        for next in 1..tries {
            match self.send_once(order, ids).await {
                Err(Stop::Busy) => {}
                answer => return answer,
            }
            if next == 1 {
                eprintln!("The mail server still works on an earlier move. Waiting.");
            }
            tokio::time::sleep(pause).await;
            pause = LONGEST_PAUSE.min(pause * 2);
        }
        self.send_once(order, ids).await
    }

    async fn send_once(
        &self,
        order: &Order,
        ids: &[String],
    ) -> Result<(String, MessageBulkOperationResult), Stop> {
        let message_ids: Vec<_> = ids.iter().cloned().map(Uuid).collect();
        let (destination_mailbox_id, expected_mailbox_id) = match order {
            Order::Move { to } => (to.clone(), None),
            Order::Back { from, to } => (to.clone(), Some(from.clone())),
            Order::Trash { .. } | Order::Erase { .. } => {
                let trash = match order {
                    Order::Erase { trash } => Some(trash.clone()),
                    _ => None,
                };
                let delete = DeleteMessages {
                    confirmation: trash.as_ref().map(|_| ids.len() as i32),
                    body: DeleteMessagesInput {
                        message_ids,
                        permanent: Some(trash.is_some()),
                        expected_mailbox_id: trash,
                    },
                };
                return self.ask(&delete).await.map_err(|error| self.stop(error));
            }
        };
        let body = MoveMessagesInput {
            message_ids,
            destination_mailbox_id,
            expected_mailbox_id,
        };
        let answer = self.ask(&MoveMessages { body }).await;
        answer.map_err(|error| self.stop(error))
    }

    fn stop<R: std::fmt::Debug>(&self, error: Error<R>) -> Stop {
        let is_doubtful = match &error {
            Error::Invalid(_) => false,
            Error::Lost { source, .. } => !source.is_connect(),
            Error::Refused { reply, .. } if code(reply) == "message_placement_unsettled" => {
                return Stop::Busy;
            }
            // Something before the server can give up on it, or say that it is too busy.
            Error::Refused { reply, .. } => {
                !(400..500).contains(&reply.status) || matches!(reply.status, 408 | 429)
            }
            Error::Unreadable { .. } | Error::Incomplete(_) | Error::Output(_) => true,
        };
        let failure = self.session.explain(error);
        match is_doubtful {
            true => Stop::Doubtful(failure),
            false => Stop::Refused(failure),
        }
    }

    /// Sends an operation, and gives the text of the answer next to the answer itself.
    async fn ask<O: Operation>(
        &self,
        operation: &O,
    ) -> Result<(String, O::Answer), Error<O::Refusal>> {
        let fields = serde_json::to_value(operation);
        let fields = fields.map_err(|error| Error::Invalid(error.to_string()))?;
        let reply = self.client.call(&O::CALL, &fields).await?;
        let text = reply.text.clone();
        Ok((text, http::read::<O>(reply)?))
    }

    /// The mail that the server left alone, as it is now. `None` when nobody can say.
    async fn left(&self, report: &mut Report) -> Option<Vec<Found>> {
        let asked: Vec<_> = report.left.iter().chain(&report.partly).cloned().collect();
        let (found, _) = match self.look(&asked).await {
            Ok(found) => found,
            Err(failure) => {
                let left = count(report.left.len() + report.not_erased);
                report.reasons.push(format!("Left alone: {left}"));
                report.reasons.push(failure.text);
                return None;
            }
        };
        let partly: HashSet<_> = report.partly.iter().collect();
        let (partly, mut left): (Vec<_>, Vec<_>) = found
            .into_iter()
            .partition(|mail| partly.contains(&mail.id));
        let partly: Vec<_> = partly.into_iter().filter(|mail| !mail.is_going).collect();
        report.gone += report.left.len() - left.len();
        report.gone += report.not_erased.saturating_sub(partly.len());
        left.extend(partly);
        Some(left)
    }
}

fn count_in(
    order: &Order,
    ids: &[String],
    answer: MessageBulkOperationResult,
    report: &mut Report,
) {
    report.accepted += number(answer.success_count);
    report.delayed += answer.delayed_message_ids.map_or(0, |ids| ids.len());
    if let Order::Erase { .. } = order {
        if answer.failure_count > 0 {
            report.not_erased += number(answer.failure_count);
            report.partly.extend_from_slice(ids);
        }
        return;
    }
    let messages = answer.messages.unwrap_or_default();
    let known: HashSet<_> = messages.iter().map(|mail| &mail.message_id.0).collect();
    let left = ids.iter().filter(|id| !known.contains(id));
    report.left.extend(left.cloned());
    // A mail that was there already comes from there.
    let is_there = |mail: &BulkMessageOutcome| mail.mailbox_id == *order.to();
    let (there, moved): (Vec<_>, Vec<_>) = messages.into_iter().partition(is_there);
    report.there += there.len();
    report.moved.extend(moved);
}

/// Says what didn't happen. Then the command has failed, also when the rest did happen.
fn finish(names: &Names, report: Report, left: Vec<Found>, later: &str) -> Result<(), Failure> {
    if report.delayed > 0 {
        let delayed = count(report.delayed);
        eprintln!("The mail server gets this later, in about an hour: {delayed}");
    }
    let mut lines = report.reasons;
    for mail in &left {
        let Found { subject, link, .. } = mail;
        let place = names.place(&mail.folder.0);
        lines.push(match mail.is_going {
            true => format!("Is being erased already: {subject}"),
            false => format!("Left alone: {subject}\n  {place}  {link}"),
        });
    }
    if report.gone > 0 {
        lines.push(format!("No longer there: {}", count(report.gone)));
    }
    if report.unfinished > 0 {
        let unfinished = count(report.unfinished);
        lines.push(format!("Not moved back yet: {unfinished}. {later}"));
    }
    if report.busy > 0 {
        let busy = count(report.busy);
        lines.push(format!(
            "The mail server still works on an earlier move: {busy}. {later}"
        ));
    }
    match lines.is_empty() {
        true => Ok(()),
        false => Err(lines.join("\n").into()),
    }
}

impl Found {
    fn goes_to(&self, folder: &Uuid) -> Move {
        Move {
            message: self.id.clone(),
            from: self.folder.0.clone(),
            to: folder.0.clone(),
        }
    }
}

impl Order {
    /// The folder that the mail ends up in, or is erased from.
    fn to(&self) -> &Uuid {
        match self {
            Self::Move { to } | Self::Trash { to } | Self::Back { to, .. } => to,
            Self::Erase { trash } => trash,
        }
    }
}

fn say_there(report: &mut Report, place: &str) {
    let there = std::mem::take(&mut report.there);
    if there > 0 {
        eprintln!("Already in {place}: {}", count(there));
    }
}

fn erases(mails: usize, place: &str) -> String {
    let (are, they) = match mails {
        1 => ("is", "it"),
        _ => ("are", "they"),
    };
    let mails = count(mails);
    format!("{mails} in {place} {are} erased from the mail server, and {they} can't be restored.")
}

fn erased(mails: usize) -> String {
    let mails = count(mails);
    format!("Erased {mails}. If the mail server refuses one, it comes back in Trash.\n")
}

/// A number of the server, which is never below zero.
fn number(count: i32) -> usize {
    usize::try_from(count).unwrap_or_default()
}

fn trash_of(account: &AccountResponse) -> Result<&Uuid, Failure> {
    trash(account).ok_or_else(|| {
        let email = visible(&account.email);
        format!("{email} has no Trash folder. Choose one with `remit folders role`.").into()
    })
}

fn body(reply: &Reply) -> Value {
    reply.json().unwrap_or_default()
}

fn code(reply: &Reply) -> String {
    let body = body(reply);
    body["code"].as_str().unwrap_or_default().to_owned()
}

fn ids(moves: &[Move]) -> Vec<String> {
    moves.iter().map(|own| own.message.clone()).collect()
}

/// Keeps the last change up to date while requests go out.
struct Journal<'a> {
    last: &'a mut Last,
    /// What was there before. It stays the last change when nothing moves now.
    old: Option<Change>,
    new: Change,
}

impl<'a> Journal<'a> {
    fn new(last: &'a mut Last, api: &str) -> Self {
        let new = Change {
            api: api.to_owned(),
            moves: Vec::new(),
            erased_since: false,
        };
        let old = last.change().cloned();
        Self { last, old, new }
    }

    fn write(&mut self) -> Result<(), String> {
        let change = match self.new.moves.is_empty() {
            true => self.old.clone(),
            false => Some(self.new.clone()),
        };
        self.last.write(change)
    }

    fn before(&mut self, order: &Order, moves: &[Move]) -> Result<(), String> {
        match order {
            Order::Move { .. } | Order::Trash { .. } => {
                self.new.moves.extend_from_slice(moves);
                self.write()
            }
            Order::Erase { .. } | Order::Back { .. } => Ok(()),
        }
    }

    /// The server changed nothing for these.
    fn nothing(&mut self, order: &Order, moves: &[Move]) -> Result<(), String> {
        match order {
            Order::Move { .. } | Order::Trash { .. } => {
                self.new.without(&ids(moves));
                self.write()
            }
            Order::Erase { .. } | Order::Back { .. } => Ok(()),
        }
    }

    /// Nobody knows whether the server did it. A move that didn't happen does no harm here:
    /// putting it back leaves the mail where it is.
    fn doubt(&mut self, order: &Order) -> Result<(), String> {
        match order {
            Order::Erase { .. } => self.last.note_erased(),
            _ => Ok(()),
        }
    }

    fn after(
        &mut self,
        order: &Order,
        moves: &[Move],
        answer: &MessageBulkOperationResult,
    ) -> Result<(), String> {
        match order {
            Order::Erase { .. } if answer.success_count > 0 => self.last.note_erased(),
            Order::Erase { .. } => Ok(()),
            // Mail that isn't in the answer can still go back, so it stays in the note.
            Order::Back { .. } => {
                let back = answer.messages.iter().flatten();
                let back: Vec<_> = back.map(|mail| mail.message_id.0.clone()).collect();
                self.last.forget(&back)
            }
            Order::Move { to } | Order::Trash { to } => {
                self.new.without(&ids(moves));
                let moved = answer.messages.iter().flatten();
                let moved = moved.filter(|mail| mail.mailbox_id != *to);
                // The server knows best where a mail came from.
                self.new.moves.extend(moved.map(|mail| Move {
                    message: mail.message_id.0.clone(),
                    from: mail.mailbox_id.0.clone(),
                    to: to.0.clone(),
                }));
                self.write()
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Journal, Order};
    use crate::api::types::{MessageBulkOperationResult, Uuid};
    use crate::last::{Last, Move};
    use serde_json::json;

    fn moves(messages: &[&str]) -> Vec<Move> {
        let own = |message: &&str| Move {
            message: (*message).to_owned(),
            from: "inbox".to_owned(),
            to: "work".to_owned(),
        };
        messages.iter().map(own).collect()
    }

    fn answer(moved: &[(&str, &str)]) -> MessageBulkOperationResult {
        let own = |(id, from): &(&str, &str)| json!({ "messageId": id, "mailboxId": from });
        let messages: Vec<_> = moved.iter().map(own).collect();
        let answer = json!({
            "successCount": moved.len(),
            "failureCount": 0,
            "messages": messages,
        });
        serde_json::from_value(answer).unwrap()
    }

    /// What `remit undo` would find, with the folder that each mail goes back to.
    fn kept(last: &Last) -> Vec<(String, String)> {
        let moves = last.change().into_iter().flat_map(|change| &change.moves);
        moves
            .map(|own| (own.message.clone(), own.from.clone()))
            .collect()
    }

    #[test]
    fn undo_knows_what_moved_wherever_a_change_stops() {
        let folder = std::env::temp_dir().join(format!("remit-last-{}", std::process::id()));
        let open = || Last::at(&folder).unwrap();
        let pair = |id: &str, from: &str| (id.to_owned(), from.to_owned());
        let to = |name: &str| Order::Move {
            to: Uuid(name.to_owned()),
        };
        let work = to("work");

        let mut last = open();
        let mut journal = Journal::new(&mut last, "server");
        journal.before(&work, &moves(&["a", "b", "c"])).unwrap();
        // The server says where each one was. `b` was there already, and `c` stayed.
        let moved = answer(&[("a", "archive"), ("b", "work")]);
        journal
            .after(&work, &moves(&["a", "b", "c"]), &moved)
            .unwrap();
        journal.before(&work, &moves(&["d"])).unwrap();
        journal.nothing(&work, &moves(&["d"])).unwrap();
        // From here on the answer never comes.
        journal.before(&work, &moves(&["e"])).unwrap();
        drop(last);
        let all = [pair("a", "archive"), pair("e", "inbox")];
        assert_eq!(kept(&open()), all);

        // A change that does nothing leaves the last one as it was.
        let mut last = open();
        let mut journal = Journal::new(&mut last, "server");
        journal.before(&work, &moves(&["f"])).unwrap();
        journal.nothing(&work, &moves(&["f"])).unwrap();
        assert_eq!(kept(&last), all);

        // An undo that the server does only partly keeps the rest.
        last.note_erased().unwrap();
        let back = Order::Back {
            from: Uuid("work".to_owned()),
            to: Uuid("inbox".to_owned()),
        };
        let undo = |last: &mut Last, moved: &[(&str, &str)]| {
            let mut journal = Journal::new(last, "server");
            let both = moves(&["a", "e"]);
            journal.after(&back, &both, &answer(moved)).unwrap();
        };
        undo(&mut last, &[("a", "work")]);
        assert_eq!(kept(&last), [pair("e", "inbox")]);
        assert!(last.change().unwrap().erased_since);
        undo(&mut last, &[("e", "work")]);
        drop(last);
        assert!(open().change().is_none());
        std::fs::remove_dir_all(&folder).unwrap();
    }
}

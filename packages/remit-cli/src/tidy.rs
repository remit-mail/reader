//! Moving mail, taking it back, and erasing it for good. A person points at mail as in `read`,
//! and every move is written down before it goes out, so that `undo` can put it back.

use crate::api::cli::Effect;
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
use std::collections::HashSet;
use std::io::{IsTerminal, Write};
use std::time::{Duration, Instant};
use tokio::task::JoinSet;

const MAILS: &str = "The mail: numbers in the last list, also as in 2-5, links or message ids";
const JSON: &str = "Print what the server sent, unchanged, one answer for each request";

/// How long to wait for the mail server while no mail goes through.
const PATIENCE: Duration = Duration::from_secs(120);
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
            .arg(yes())
            .arg(flag("json", JSON))
            .after_help(
                "It shows the mail and asks first. Mail that isn't in Trash stays: \
                 move it there with `remit trash`.",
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
        .arg(yes())
        .arg(flag("json", "Print what the server sent, unchanged"))
        .after_help("It says how many mails go, and asks first.");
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

fn yes() -> Arg {
    let help = match only_a_person_erases() {
        true => "Doesn't count here: only a person in a terminal can say yes to this",
        false => "Go on without a question",
    };
    flag("yes", help)
}

/// Whether a script can't erase mail for good. The contract says so with `@needsPerson` on
/// `permanent`, and without that mark `--yes` counts here too.
fn only_a_person_erases() -> bool {
    matches!(deletes().effect, Effect::DestroyByPerson(_))
}

/// The command of the contract that erases chosen mail.
fn deletes() -> &'static crate::api::cli::Command {
    let mut commands = COMMANDS.iter();
    let own = commands.find(|own| own.name == ["messages", "delete"]);
    own.expect("the contract erases mail")
}

/// How many mails the server takes in one request.
fn most() -> usize {
    let mut arguments = deletes().arguments.iter();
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
    agree(&what, matches.get_flag("yes"), false)?;
    let delete = DeleteLabel {
        account_id,
        label_id,
    };
    session.send(&client, &delete).await?;
    tell(&format!("The label \"{name}\" is deleted.\n"))
}

/// Asks before something goes for good. What only a person may say yes to, needs somebody who
/// sees the question.
fn agree(what: &str, is_yes: bool, for_person: bool) -> Result<(), Failure> {
    if is_yes && !for_person {
        return Ok(());
    }
    if !can_ask() {
        if for_person {
            return Err(for_a_person());
        }
        let way = "Nothing was sent. Add --yes to go on without a question.";
        return Err(Failure::wrong_use(format!("{what}\n{way}")));
    }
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

fn for_a_person() -> Failure {
    let text = "Nothing was erased. Only a person in a terminal can say yes to erasing mail for \
                good, so a script can't do this, and --yes doesn't change that. \
                A script can move mail to Trash with `remit trash`.";
    Failure::wrong_use(text.to_owned())
}

/// Stops a script before it asks the server anything.
fn check_person() -> Result<(), Failure> {
    match only_a_person_erases() && !can_ask() {
        true => Err(for_a_person()),
        false => Ok(()),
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
    Busy {
        message: String,
        can_wait: bool,
    },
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
    /// Mail that the mail server still works on.
    busy: usize,
    delayed: usize,
    gone: usize,
    reasons: Vec<String>,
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
            self.send(&order, moves, &mut journal, &mut report).await?;
            say_there(&mut report, &place);
            self.say_moved(&format!("to {place}"), &report.moved[done..], &found)?;
            if report.is_doubtful {
                break;
            }
        }
        if !report.moved.is_empty() || report.is_doubtful {
            eprintln!("The mail server follows shortly. `remit undo` puts back what moved.");
        }
        self.finish(&names, report, "Try again later.").await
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
        for mail in found {
            let mut moved = moved.iter();
            let Some(own) = moved.find(|own| own.message_id.0 == mail.id) else {
                continue;
            };
            let link = own.link.as_deref().map_or(mail.link.clone(), visible);
            text += &format!("  {}  {link}\n", mail.subject);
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
            return self.finish(&names, report, "").await;
        }
        let list: String = going.iter().map(|mail| mail.line.as_str()).collect();
        let places = orders.iter().map(|(order, _)| names.place(&order.to().0));
        let places: Vec<_> = places.collect();
        let what = erases(going.len(), &places.join(" and "));
        let is_yes = matches.get_flag("yes");
        agree(&format!("{list}{what}"), is_yes, only_a_person_erases())?;
        let mut last = Last::open()?;
        let mut journal = Journal::new(&mut last, &self.session.api);
        for (order, found) in orders {
            let moves = found.iter().map(|mail| mail.goes_to(order.to())).collect();
            self.send(&order, moves, &mut journal, &mut report).await?;
            if report.is_doubtful {
                break;
            }
        }
        if report.accepted > 0 && !self.is_json {
            tell(&erased(report.accepted))?;
        }
        self.finish(&names, report, "Try again later.").await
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
            let is_yes = matches.get_flag("yes");
            agree(&erases(total, &place), is_yes, only_a_person_erases())?;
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
            Last::open()?.note_erased()?;
            if self.is_json {
                return tell(&json_text(&text));
            }
            let gone = number(answer.deleted_count);
            tell(&erased(gone))?;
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
        for group in groups {
            let order = Order::Back {
                from: Uuid(group[0].to.clone()),
                to: Uuid(group[0].from.clone()),
            };
            let done = report.moved.len();
            self.send(&order, group, &mut journal, &mut report).await?;
            let place = names.place(&order.to().0);
            say_there(&mut report, &place);
            let moved = &report.moved[done..];
            if !self.is_json && !moved.is_empty() {
                let ids = moved.iter().map(|mail| mail.message_id.0.clone());
                let (found, _) = self.look(&ids.collect::<Vec<_>>()).await?;
                self.say_moved(&format!("back to {place}"), moved, &found)?;
            }
            if report.is_doubtful {
                break;
            }
        }
        let later = "`remit undo` goes on with the rest.";
        self.finish(&names, report, later).await
    }

    /// Sends an order for all this mail, as many mails at a time as the server takes. While the
    /// mail server still works on a mail, the others go first.
    async fn send(
        &self,
        order: &Order,
        moves: Vec<Move>,
        journal: &mut Journal<'_>,
        report: &mut Report,
    ) -> Result<(), Failure> {
        let mut rest = moves;
        let mut waiting = Vec::new();
        let mut patience = Instant::now() + PATIENCE;
        let mut has_said = false;
        while !rest.is_empty() || !waiting.is_empty() {
            if rest.is_empty() {
                if Instant::now() > patience {
                    report.busy += waiting.len();
                    break;
                }
                tokio::time::sleep(Duration::from_secs(1)).await;
                rest = std::mem::take(&mut waiting);
            }
            let mut batch: Vec<_> = rest.drain(..most().min(rest.len())).collect();
            journal.before(order, &batch)?;
            match self.send_once(order, &ids(&batch)).await {
                Ok((text, mut answer)) => {
                    let place = |mail: &BulkMessageOutcome| {
                        let mut batch = batch.iter();
                        batch.position(|own| own.message == mail.message_id.0)
                    };
                    let moved = answer.messages.iter_mut();
                    moved.for_each(|moved| moved.sort_by_key(place));
                    patience = Instant::now() + PATIENCE;
                    journal.after(order, &batch, &answer)?;
                    if self.is_json {
                        tell(&json_text(&text))?;
                    }
                    self.count_in(order, &ids(&batch), answer, report).await?;
                }
                Err(Stop::Busy { message, can_wait }) => {
                    journal.nothing(order, &batch)?;
                    if can_wait && !has_said {
                        eprintln!("The mail server still works on an earlier move. Waiting.");
                        has_said = true;
                    }
                    let index = batch.iter().position(|own| own.message == message);
                    let index =
                        index.ok_or("The server waits for mail that isn't here.".to_owned())?;
                    let own = batch.remove(index);
                    match can_wait {
                        true => waiting.push(own),
                        false => report.busy += 1,
                    }
                    rest.splice(..0, batch);
                }
                Err(Stop::Refused(failure)) => {
                    journal.nothing(order, &batch)?;
                    let stayed = count(batch.len() + rest.len() + waiting.len());
                    report.reasons.push(failure.text);
                    report.reasons.push(format!("Not done: {stayed}"));
                    break;
                }
                Err(Stop::Doubtful(failure)) => {
                    journal.doubt(order)?;
                    report.reasons.push(failure.text);
                    report
                        .reasons
                        .push(format!("Not sure: {}", count(batch.len())));
                    let unsent = rest.len() + waiting.len();
                    if unsent > 0 {
                        report.reasons.push(format!("Not sent: {}", count(unsent)));
                    }
                    report.is_doubtful = true;
                    break;
                }
            }
        }
        Ok(())
    }

    async fn count_in(
        &self,
        order: &Order,
        ids: &[String],
        answer: MessageBulkOperationResult,
        report: &mut Report,
    ) -> Result<(), Failure> {
        report.accepted += number(answer.success_count);
        report.delayed += answer.delayed_message_ids.map_or(0, |ids| ids.len());
        if let Order::Erase { .. } = order {
            if answer.failure_count > 0 {
                // The answer only has their number.
                let (found, gone) = self.look(ids).await?;
                let left = found.into_iter().filter(|mail| !mail.is_going);
                report.left.extend(left.map(|mail| mail.id));
                report.gone += gone;
            }
            return Ok(());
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
        Ok(())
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
                let details = body(reply)["details"].take();
                let detail = |name: &str| details[name].as_str().unwrap_or_default().to_owned();
                return Stop::Busy {
                    message: detail("messageId"),
                    can_wait: detail("reason") != "unverified",
                };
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

    /// Says what didn't happen. Then the command has failed, also when the rest did happen.
    async fn finish(&self, names: &Names, report: Report, later: &str) -> Result<(), Failure> {
        if report.delayed > 0 {
            let delayed = count(report.delayed);
            eprintln!("The mail server gets this later, in about an hour: {delayed}");
        }
        let mut lines = report.reasons;
        let (left, gone) = self.look(&report.left).await?;
        for mail in &left {
            let Found { subject, link, .. } = mail;
            let place = names.place(&mail.folder.0);
            lines.push(match mail.is_going {
                true => format!("Is being erased already: {subject}"),
                false => format!("Left alone: {subject}\n  {place}  {link}"),
            });
        }
        let gone = report.gone + gone;
        if gone > 0 {
            lines.push(format!("No longer there: {}", count(gone)));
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
            Order::Back { .. } => self.last.forget(&ids(moves)),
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
    use super::{Journal, Order, ids};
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

        last.note_erased().unwrap();
        last.forget(&ids(&moves(&["a"]))).unwrap();
        assert!(last.change().unwrap().erased_since);
        last.forget(&ids(&moves(&["e"]))).unwrap();
        drop(last);
        assert!(open().change().is_none());
        std::fs::remove_dir_all(&folder).unwrap();
    }
}

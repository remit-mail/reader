//! A copy of all mail, from the question to the file on this computer.

use crate::api::client::{CreateExport, GetExport};
use crate::api::runtime::visible;
use crate::api::types::{AccountExportRequestResponse, AccountExportState};
use crate::files::Files;
use crate::mail::{flag, moment};
use crate::names::Names;
use crate::{Failure, Session};
use clap::{Arg, ArgMatches, Command};
use serde_json::json;
use std::cell::Cell;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// How long to wait before asking whether the copy is ready, at first and at most.
const FIRST_WAIT: Duration = Duration::from_secs(1);
const LONGEST_WAIT: Duration = Duration::from_secs(15);
/// A copy that isn't ready by then most likely never will be.
const PATIENCE: Duration = Duration::from_secs(60 * 60);
/// The file in the ZIP that says what the copy holds and what is missing.
const ABOUT_COPY: &str = "about-this-copy.txt";

/// Lets `export` do all of it, next to the steps that the contract has.
pub fn add_to_generated(command: Command) -> Command {
    let to = Arg::new("to").long("to").value_name("folder");
    let to = to
        .default_value(".")
        .value_parser(clap::value_parser!(PathBuf));
    let id = Arg::new("id").long("id").value_name("export-id");
    command.mut_subcommand("export", |own| {
        own.about("Save a copy of all your mail as a ZIP file")
            .arg(to.help("The folder to save it in. A file that is there already stays"))
            .arg(id.help("Get a copy that you asked for before, instead of a new one"))
            .arg(flag("json", "Print where the file is as JSON"))
            .after_help(
                "The server makes the copy first, which can take long with a lot of mail. When \
                 this stops halfway, the server goes on, and --id gets the copy later.",
            )
            .subcommand_required(false)
            .arg_required_else_help(false)
            .args_conflicts_with_subcommands(true)
    })
}

pub async fn run(session: &Session, matches: &ArgMatches) -> Result<(), Failure> {
    let folder = matches.get_one::<PathBuf>("to").expect("it has a default");
    // Before the server works on a copy that has no place to go.
    if !folder.is_dir() {
        let folder = visible(&folder.to_string_lossy());
        return Err(Failure::wrong_use(format!("There is no folder {folder}.")));
    }
    let client = session.client();
    let export_id = match matches.get_one::<String>("id") {
        Some(id) => id.clone(),
        None => session.send(&client, &CreateExport {}).await?.export_id,
    };
    let shown = visible(&export_id);
    eprintln!(
        "Waiting for the server to make the copy, which can take a while. When this stops \
         halfway, get it later with: remit export --id {shown}"
    );
    let copy = ready(session, &export_id).await?;
    if copy.download_url.is_none() {
        let text =
            "This copy is past its date, so you can't get it any more. Ask for a new one with";
        return Err(format!("{text}: remit export").into());
    }
    let missing = copy.missing_mail_count;
    let (path, mails) = save(session, folder, copy).await.map_err(|failure| {
        let Failure { text, code } = failure;
        let text = format!("{text}\nThe server still has the copy: remit export --id {shown}");
        Failure { text, code }
    })?;
    let path = path.to_string_lossy();
    match matches.get_flag("json") {
        true => println!(
            "{}",
            json!({
                "exportId": export_id, "path": path, "mailCount": mails, "missingMailCount": missing
            })
        ),
        false => println!("Saved {}, with {mails} mails", visible(&path)),
    }
    if let Some(missing) = missing {
        if missing > 0 {
            eprintln!(
                "{missing} mails are missing from this copy. {ABOUT_COPY} in the ZIP file says which."
            );
        }
        return Ok(());
    }
    let names = Names::read(session, &client).await?;
    let total = names.mail_count();
    // An older server leaves out mail that it hasn't loaded, and doesn't say so. Its own numbers
    // can be behind, so this isn't an error.
    if mails < total {
        eprintln!(
            "The server last counted {total} mails in your folders, more than in this copy. That \
             can be mail that has gone since, mail that is in two folders and once in the copy, \
             or mail that the server hasn't loaded yet, which isn't in the copy."
        );
    }
    Ok(())
}

/// Saves a copy that is ready, and says where it is and how many mails it holds.
async fn save(
    session: &Session,
    folder: &Path,
    copy: AccountExportRequestResponse,
) -> Result<(PathBuf, u64), Failure> {
    let address = copy.download_url.unwrap_or_default();
    let day: String = moment(copy.created_at).chars().take(10).collect();
    let name = format!("remit-{day}.zip");
    // A server that says what is missing adds ABOUT_COPY to the mails.
    let others = u64::from(copy.missing_mail_count.is_some());
    let mails = Cell::new(0);
    let check = |file: &mut File| {
        let files = entries(file).ok_or("What arrived isn't a whole ZIP file.")?;
        mails.set(files.saturating_sub(others));
        Ok(())
    };
    let files = Files::new(&session.api, &session.token);
    // It holds all mail, so only its owner can read it.
    let path = files.fetch(&name, &address, folder, 0o600, check).await?;
    Ok((path, mails.get()))
}

async fn ready(session: &Session, id: &str) -> Result<AccountExportRequestResponse, Failure> {
    let client = session.client();
    let mut wait = FIRST_WAIT;
    let end = Instant::now() + PATIENCE;
    loop {
        let export_id = id.to_owned();
        let copy = session.send(&client, &GetExport { export_id }).await?;
        match copy.state {
            AccountExportState::Ready => return Ok(copy),
            AccountExportState::Failed => {
                let reason = visible(&copy.error_message.unwrap_or_default());
                return Err(format!("The server couldn't make the copy: {reason}").into());
            }
            _ if Instant::now() > end => {
                let text = "The copy still isn't ready after an hour. Look again later with";
                let id = visible(id);
                return Err(format!("{text}: remit export --id {id}").into());
            }
            _ => tokio::time::sleep(wait).await,
        }
        wait = LONGEST_WAIT.min(wait * 2);
    }
}

/// How many files a ZIP holds, from its end. `None` when it isn't whole.
fn entries(file: &mut (impl Read + Seek)) -> Option<u64> {
    let mut read = |from: SeekFrom, length: usize, mark: &[u8]| {
        let mut bytes = vec![0; length];
        file.seek(from).ok()?;
        file.read_exact(&mut bytes).ok()?;
        bytes.starts_with(mark).then_some(bytes)
    };
    let end = read(SeekFrom::End(-22), 22, b"PK\x05\x06")?;
    let count = u16::from_le_bytes(end[10..12].try_into().ok()?);
    // A large ZIP has its numbers somewhere else.
    if count < u16::MAX {
        return Some(count.into());
    }
    let place = read(SeekFrom::End(-42), 20, b"PK\x06\x07")?;
    let place = u64::from_le_bytes(place[8..16].try_into().ok()?);
    let end = read(SeekFrom::Start(place), 40, b"PK\x06\x06")?;
    Some(u64::from_le_bytes(end[32..40].try_into().ok()?))
}

#[cfg(test)]
mod tests {
    use super::entries;
    use std::io::Cursor;

    #[test]
    fn a_zip_is_whole_only_with_its_end() {
        let mut end = b"PK\x05\x06".to_vec();
        end.extend([0, 0, 0, 0, 3, 0, 3, 0]);
        end.extend([0; 10]);
        let small = [b"mail".to_vec(), end.clone()].concat();
        assert_eq!(entries(&mut Cursor::new(&small)), Some(3));
        assert_eq!(entries(&mut Cursor::new(&small[..small.len() - 1])), None);
        assert_eq!(entries(&mut Cursor::new(b"")), None);

        end[10..12].copy_from_slice(&[255, 255]);
        let mut large = b"mailPK\x06\x06".to_vec();
        large.extend([0; 28]);
        large.extend(70_000_u64.to_le_bytes());
        large.extend(b"PK\x06\x07\0\0\0\0");
        large.extend(4_u64.to_le_bytes());
        large.extend([0; 4]);
        large.extend(end);
        assert_eq!(entries(&mut Cursor::new(&large)), Some(70_000));
    }
}

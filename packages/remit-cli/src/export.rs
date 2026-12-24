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
use std::time::Duration;

/// How long to wait before asking whether the copy is ready, at first and at most.
const FIRST_WAIT: Duration = Duration::from_secs(1);
const LONGEST_WAIT: Duration = Duration::from_secs(15);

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
    eprintln!("Waiting for the server to make the copy {shown}. This can take a while.");
    let saved = get(session, folder, &export_id).await;
    let (path, mails) = saved.map_err(|Failure { text, code }| {
        let text = format!("{text}\nTo get this copy later: remit export --id {shown}");
        Failure { text, code }
    })?;
    let path = path.to_string_lossy();
    match matches.get_flag("json") {
        true => println!(
            "{}",
            json!({ "exportId": export_id, "path": path, "mailCount": mails })
        ),
        false => println!("Saved {}, with {mails} mails", visible(&path)),
    }
    let names = Names::read(session, &client).await?;
    let total = names.mail_count();
    // The server leaves out mail that it hasn't loaded, and the copy doesn't say so.
    if mails < total {
        eprintln!(
            "Your folders hold {total} mails, more than this copy. A mail that is in two folders \
             is in the copy once. Mail that the server hasn't loaded yet isn't in it."
        );
    }
    Ok(())
}

/// Saves the copy when it is ready, and says where it is and how many mails it holds.
async fn get(session: &Session, folder: &Path, id: &str) -> Result<(PathBuf, u64), Failure> {
    let copy = ready(session, id).await?;
    let address = copy.download_url.unwrap_or_default();
    let day: String = moment(copy.created_at).chars().take(10).collect();
    let name = format!("remit-{day}.zip");
    let mails = Cell::new(0);
    let check = |file: &mut File| {
        mails.set(entries(file).ok_or("What arrived isn't a whole ZIP file.")?);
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
    loop {
        let export_id = id.to_owned();
        let copy = session.send(&client, &GetExport { export_id }).await?;
        match copy.state {
            AccountExportState::Ready => return Ok(copy),
            AccountExportState::Failed => {
                let reason = visible(&copy.error_message.unwrap_or_default());
                return Err(format!("The server couldn't make the copy: {reason}").into());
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

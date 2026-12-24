//! The mail that was being sent when its answer got lost, or when the program was stopped.
//! Somebody who runs the same command again gets that mail, and not a second one.

use crate::api::types::Uuid;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::ErrorKind;
use std::path::PathBuf;
use std::time::Duration;

/// After this the same command is a new mail, such as one that a script sends every day.
const AGE: Duration = Duration::from_secs(12 * 60 * 60);

/// What makes two mails the same: everything that the command sends for it.
pub fn mark(mail: &impl Hash) -> String {
    let mut hasher = DefaultHasher::new();
    mail.hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

/// Each note is an empty file, named after the mark and the id of the draft.
pub fn note(mark: &str, id: &Uuid) -> Result<(), String> {
    crate::store::write_text(&folder()?.join(format!("{mark}-{id}")), "")
}

pub fn find(mark: &str) -> Result<Option<Uuid>, String> {
    let mut found = None;
    for (name, path) in notes()? {
        let failed = |error: std::io::Error| format!("{}: {error}", path.display());
        let changed = path
            .metadata()
            .and_then(|file| file.modified())
            .map_err(failed)?;
        if changed.elapsed().is_ok_and(|age| age > AGE) {
            std::fs::remove_file(&path).map_err(failed)?;
        } else if let Some((_, id)) = name.split_once('-').filter(|(own, _)| *own == mark) {
            found = Some(Uuid(id.to_owned()));
        }
    }
    Ok(found)
}

/// For when the server said what became of it.
pub fn forget(id: &Uuid) -> Result<(), String> {
    for (name, path) in notes()? {
        if name.ends_with(&format!("-{id}")) {
            let removed = std::fs::remove_file(&path);
            removed.map_err(|error| format!("{}: {error}", path.display()))?;
        }
    }
    Ok(())
}

fn folder() -> Result<PathBuf, String> {
    Ok(crate::store::base("XDG_STATE_HOME", ".local/state")?.join("remit/sending"))
}

fn notes() -> Result<Vec<(String, PathBuf)>, String> {
    let folder = folder()?;
    let failed = |error: std::io::Error| format!("{}: {error}", folder.display());
    let all = match std::fs::read_dir(&folder) {
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        all => all.map_err(failed)?,
    };
    let note = |entry: std::io::Result<std::fs::DirEntry>| {
        let entry = entry.map_err(failed)?;
        Ok((
            entry.file_name().to_string_lossy().into_owned(),
            entry.path(),
        ))
    };
    all.map(note).collect()
}

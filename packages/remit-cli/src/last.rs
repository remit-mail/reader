//! The last change that `remit undo` can put back: which mail went from where to where. It is
//! written before a request goes out, so a change that stops halfway can be put back too.

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs::{DirBuilder, File, TryLockError};
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};

#[derive(Clone, PartialEq, Debug, Serialize, Deserialize)]
pub struct Move {
    pub message: String,
    pub from: String,
    pub to: String,
}

#[derive(Clone, PartialEq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    /// The server that has the mail.
    pub api: String,
    pub moves: Vec<Move>,
    /// Whether mail was erased after it.
    #[serde(default)]
    pub erased_since: bool,
}

/// The file with the last change. Only one command at a time has it.
pub struct Last {
    path: PathBuf,
    _lock: File,
    change: Option<Change>,
}

impl Last {
    pub fn open() -> Result<Self, String> {
        Self::at(&crate::store::base("XDG_STATE_HOME", ".local/state")?.join("remit"))
    }

    pub fn at(folder: &Path) -> Result<Self, String> {
        let failed = |error: std::io::Error| format!("{}: {error}", folder.display());
        let mut folders = DirBuilder::new();
        let folders = folders.recursive(true).mode(0o700);
        folders.create(folder).map_err(failed)?;
        let lock = File::create(folder.join("last.lock")).map_err(failed)?;
        match lock.try_lock() {
            Ok(()) => {}
            Err(TryLockError::WouldBlock) => {
                eprintln!("Another remit command is moving mail. Waiting for it.");
                lock.lock().map_err(failed)?;
            }
            Err(TryLockError::Error(error)) => return Err(failed(error)),
        }
        let path = folder.join("last.json");
        let change = crate::store::read(&path)?;
        Ok(Self {
            path,
            _lock: lock,
            change,
        })
    }

    pub fn change(&self) -> Option<&Change> {
        self.change.as_ref()
    }

    pub fn write(&mut self, change: Option<Change>) -> Result<(), String> {
        let change = change.filter(|change| !change.moves.is_empty());
        match &change {
            Some(change) => crate::store::write(&self.path, change)?,
            None => drop(crate::store::remove(&self.path)?),
        }
        self.change = change;
        Ok(())
    }

    /// Mail that is erased never comes back, and `remit undo` has to say so.
    pub fn note_erased(&mut self) -> Result<(), String> {
        let mut change = self.change.clone();
        if let Some(change) = &mut change {
            change.erased_since = true;
        }
        self.write(change)
    }

    /// Forgets mail that is back, or that can't go back any more.
    pub fn forget(&mut self, messages: &[String]) -> Result<(), String> {
        let mut change = self.change.clone();
        if let Some(change) = &mut change {
            change.without(messages);
        }
        self.write(change)
    }
}

impl Change {
    pub fn without(&mut self, messages: &[String]) {
        let gone: HashSet<_> = messages.iter().collect();
        self.moves.retain(|own| !gone.contains(&own.message));
    }
}

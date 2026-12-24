//! The text that a person writes in an editor. It stays on this computer until the server has
//! it, so an editor or a program that stops halfway loses nothing: the same command goes on
//! with it.

use crate::Failure;
use crate::api::runtime::visible;
use crate::api::types::Uuid;
use signal_hook::consts::SIGINT;
use std::fs::{DirBuilder, DirEntry, File, TryLockError};
use std::io::ErrorKind;
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

const TEXT: &str = "mail.txt";
const DRAFT: &str = "draft";
const RULER: &str = "-------- Write above this line. From here on nothing is sent. --------";

/// A folder with one text. The lock goes when the program does, however that happens.
pub struct Writing {
    folder: PathBuf,
    _lock: File,
}

impl Writing {
    /// The text with a name such as `write` that somebody didn't finish, or a new one. A text
    /// that another program is busy with stays alone, and so does one with its draft on another
    /// server than this one.
    pub fn open(name: &str, api: &str) -> Result<Self, String> {
        let all = crate::store::base("XDG_STATE_HOME", ".local/state")?.join("remit/writing");
        Self::at(&all, name, api)
    }

    fn at(all: &Path, name: &str, api: &str) -> Result<Self, String> {
        let mut folders = DirBuilder::new();
        let folders = folders.recursive(true).mode(0o700);
        let failed = |error: std::io::Error| format!("{}: {error}", all.display());
        folders.create(all).map_err(failed)?;
        let entries: std::io::Result<Vec<_>> = std::fs::read_dir(all).map_err(failed)?.collect();
        let mut left: Vec<_> = entries
            .map_err(failed)?
            .iter()
            .map(DirEntry::path)
            .collect();
        left.retain(|folder| {
            let own = folder.file_name().unwrap_or_default().to_string_lossy();
            let copy = own.strip_prefix(name);
            copy.is_some_and(|copy| copy.is_empty() || copy.starts_with('-'))
                && folder.join(TEXT).exists()
        });
        left.sort();
        let new = (1..).map(|copy| match copy {
            1 => all.join(name),
            _ => all.join(format!("{name}-{copy}")),
        });
        let new = new.filter(|folder| !folder.join(TEXT).exists());
        for folder in left.into_iter().chain(new) {
            let failed = |error: std::io::Error| format!("{}: {error}", folder.display());
            folders.create(&folder).map_err(failed)?;
            let lock = File::open(&folder).map_err(failed)?;
            match lock.try_lock() {
                Ok(()) => {
                    let own = Self {
                        folder,
                        _lock: lock,
                    };
                    match own.noted()? {
                        Some((draft, server)) if server != api => eprintln!(
                            "You didn't finish draft {draft}, which is on another server: {}.\n\
                             Its text stays on this computer, in {}. The same command goes on \
                             with it when you use that server again.",
                            visible(&server),
                            own.path().display(),
                        ),
                        _ => return Ok(own),
                    }
                }
                Err(TryLockError::WouldBlock) => {}
                Err(TryLockError::Error(error)) => return Err(failed(error)),
            }
        }
        unreachable!("the numbers don't end")
    }

    /// Keeps the id of the draft that the text is in, and its server, from before it can be sent.
    pub fn note(&self, draft: &Uuid, api: &str) -> Result<(), String> {
        crate::store::write_text(&self.folder.join(DRAFT), &format!("{draft}\n{api}"))
    }

    pub fn draft(&self) -> Result<Option<Uuid>, String> {
        Ok(self.noted()?.map(|(draft, _)| draft))
    }

    fn noted(&self) -> Result<Option<(Uuid, String)>, String> {
        let path = self.folder.join(DRAFT);
        match std::fs::read_to_string(&path) {
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
            Err(error) => Err(format!("{}: {error}", path.display())),
            Ok(text) => {
                let (id, api) = text.split_once('\n').unwrap_or((&text, ""));
                Ok(Some((Uuid(id.to_owned()), api.to_owned())))
            }
        }
    }

    fn path(&self) -> PathBuf {
        self.folder.join(TEXT)
    }

    /// Opens the editor with a text to start from, and with what the person needs to see below
    /// it. Gives the text when it isn't the one to start from, also when nothing is left of it.
    pub fn edit(&self, start: &str, below: &str) -> Result<Option<String>, String> {
        let path = self.path();
        let failed = |error: std::io::Error| format!("{}: {error}", path.display());
        let before = match std::fs::read_to_string(&path) {
            Err(error) if error.kind() == ErrorKind::NotFound => None,
            text => Some(text.map_err(failed)?),
        };
        if let Some(before) = &before {
            eprintln!("Going on with the text that you didn't finish.");
            let below_before = before.split_once(RULER).map(|(_, below)| below.trim());
            if below_before != Some(below.trim()) {
                eprintln!("What is below the line has changed since. Look at it before you go on.");
            }
        }
        for left in self.left_by_editor()? {
            eprintln!("Your editor kept something of it in {}.", left.display());
        }
        let text = before.as_deref().map_or(start, written);
        crate::store::write_text(&path, &format!("{text}\n\n{RULER}\n{below}"))?;
        let stopped = run_editor(&path).err();
        let text = std::fs::read_to_string(&path).map_err(failed)?;
        let text = written(&text);
        let is_new = !text.is_empty() && text != written(start);
        let is_nothing = !is_new && self.left_by_editor()?.is_empty();
        let reason = match stopped {
            None if is_new || is_nothing => {
                return Ok((text != written(start)).then(|| text.to_owned()));
            }
            None => "You wrote nothing.".to_owned(),
            Some(reason) => reason,
        };
        let reason = format!("{reason}\nNothing was sent.");
        if is_nothing {
            self.remove()?;
            return Err(reason);
        }
        Err(self.kept(&reason))
    }

    /// What an editor keeps when it is stopped before it saves.
    fn left_by_editor(&self) -> Result<Vec<PathBuf>, String> {
        let failed = |error: std::io::Error| format!("{}: {error}", self.folder.display());
        let all = std::fs::read_dir(&self.folder).map_err(failed)?;
        let all: std::io::Result<Vec<_>> = all.map(|own| Ok(own?.path())).collect();
        let all = all.map_err(failed)?.into_iter();
        Ok(all.filter(|path| *path != self.path()).collect())
    }

    /// Why it stopped, and where the text is.
    pub fn kept(&self, reason: &str) -> String {
        format!(
            "{reason}\nYour text is still on this computer, in {}. Run the same command again to go on with it.",
            self.path().display(),
        )
    }

    /// For when the server has the text, or there is none.
    pub fn remove(&self) -> Result<(), String> {
        let removed = std::fs::remove_dir_all(&self.folder);
        removed.map_err(|error| format!("{}: {error}", self.folder.display()))
    }
}

/// What is above the ruler. Somebody who removes everything below their text removes that too.
fn written(text: &str) -> &str {
    let above = text.split_once(RULER).map_or(text, |(above, _)| above);
    above.trim_start_matches(['\r', '\n']).trim_end()
}

fn run_editor(path: &Path) -> Result<(), String> {
    let mut chosen = ["VISUAL", "EDITOR"]
        .into_iter()
        .filter_map(crate::environment);
    let editor = chosen.next().unwrap_or_else(|| "vi".to_owned());
    // Ctrl-C reaches this program too, but in an editor it is a key like any other.
    let can_stop = Arc::new(AtomicBool::new(false));
    let stops = signal_hook::flag::register_conditional_shutdown(SIGINT, 130, can_stop.clone());
    stops.map_err(|error| error.to_string())?;
    // The shell splits an editor with options, such as `code --wait`. It ignores a Ctrl-C too,
    // and the trap makes that not so for the editor.
    let mut command = Command::new("sh");
    let command = command
        .arg("-c")
        .arg(format!("trap : INT; {editor} \"$@\""));
    let status = command.arg(&editor).arg(path).status();
    can_stop.store(true, Ordering::SeqCst);
    let status = status.map_err(|error| format!("sh: {error}"))?;
    match status.success() {
        true => Ok(()),
        false => Err(format!(
            "The editor \"{editor}\" stopped with {status}. EDITOR says which one to use."
        )),
    }
}

/// Reads the text from a file, or from standard input for `-`.
pub fn text_of(path: &str) -> Result<String, Failure> {
    let text = match path {
        "-" => std::io::read_to_string(std::io::stdin()),
        path => std::fs::read_to_string(path),
    };
    text.map_err(|error| Failure::wrong_use(format!("{path}: {error}")))
}

#[cfg(test)]
mod tests {
    use super::{RULER, Writing, written};
    use crate::api::types::Uuid;

    #[test]
    fn a_text_waits_for_the_server_that_has_its_draft() {
        let all = std::env::temp_dir().join(format!("remit-writing-{}", std::process::id()));
        let open = |api| Writing::at(&all, "write", api).unwrap();
        let own = open("https://one.test/mcp/api");
        std::fs::write(own.path(), "Hello").unwrap();
        let draft = Uuid("a".repeat(25));
        own.note(&draft, "https://one.test/mcp/api").unwrap();
        let folder = own.folder.clone();
        drop(own);

        let other = open("https://two.test/mcp/api");
        assert_ne!(other.folder, folder);
        assert!(other.draft().unwrap().is_none());

        let own = open("https://one.test/mcp/api");
        assert_eq!(own.folder, folder);
        assert_eq!(own.draft().unwrap().unwrap().0, draft.0);
        assert_eq!(std::fs::read_to_string(own.path()).unwrap(), "Hello");
        std::fs::remove_dir_all(all).unwrap();
    }

    #[test]
    fn only_what_is_above_the_ruler_is_sent() {
        let text = format!("\n\nHello,\n\n  a list\n\n{RULER}\nFrom: robin@remit.test\n");
        assert_eq!(written(&text), "Hello,\n\n  a list");
        assert_eq!(written("Hello\n"), "Hello");
        assert_eq!(written(&format!("\n\n{RULER}\n")), "");
    }
}

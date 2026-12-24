//! The text that a person writes in an editor. It stays on this computer until the server has
//! it, so an editor or a program that stops halfway loses nothing: the same command goes on
//! with it.

use crate::Failure;
use signal_hook::consts::SIGINT;
use std::fs::{DirBuilder, File, TryLockError};
use std::io::ErrorKind;
use std::os::unix::fs::DirBuilderExt;
use std::path::PathBuf;
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

const RULER: &str = "-------- Write above this line. From here on nothing is sent. --------";

/// A folder with one text. The lock goes when the program does, however that happens.
pub struct Writing {
    command: String,
    folder: PathBuf,
    _lock: File,
}

impl Writing {
    /// The text of a command such as `reply` with an id, or a new one when another program is
    /// busy with it.
    pub fn open(command: &str) -> Result<Self, String> {
        let all = crate::store::base("XDG_STATE_HOME", ".local/state")?.join("remit/writing");
        let name = command.replace(' ', "-");
        for copy in 1.. {
            let folder = match copy {
                1 => all.join(&name),
                _ => all.join(format!("{name}-{copy}")),
            };
            let failed = |error: std::io::Error| format!("{}: {error}", folder.display());
            let mut folders = DirBuilder::new();
            let made = folders.recursive(true).mode(0o700).create(&folder);
            made.map_err(failed)?;
            let lock = File::open(&folder).map_err(failed)?;
            match lock.try_lock() {
                Ok(()) => {
                    return Ok(Self {
                        command: command.to_owned(),
                        folder,
                        _lock: lock,
                    });
                }
                Err(TryLockError::WouldBlock) => {}
                Err(TryLockError::Error(error)) => return Err(failed(error)),
            }
        }
        unreachable!("the numbers don't end")
    }

    fn path(&self) -> PathBuf {
        self.folder.join("mail.txt")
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
            "{reason}\nYour text is still on this computer, in {}. Continue with: remit {}",
            self.path().display(),
            self.command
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

fn run_editor(path: &std::path::Path) -> Result<(), String> {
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
    use super::{RULER, written};

    #[test]
    fn only_what_is_above_the_ruler_is_sent() {
        let text = format!("\n\nHello,\n\n  a list\n\n{RULER}\nFrom: robin@remit.test\n");
        assert_eq!(written(&text), "Hello,\n\n  a list");
        assert_eq!(written("Hello\n"), "Hello");
        assert_eq!(written(&format!("\n\n{RULER}\n")), "");
    }
}

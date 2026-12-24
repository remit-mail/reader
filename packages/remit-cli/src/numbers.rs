//! The numbers a list gives its mail, so that a person can point at a mail without its id.
//! They hold until the next list.

use crate::api::runtime::visible;
use std::collections::{HashMap, HashSet};
use std::fs::{DirBuilder, File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::PathBuf;

pub const ID_LENGTH: usize = 25;

pub fn is_id(text: &str) -> bool {
    text.len() == ID_LENGTH && text.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

#[derive(Clone, PartialEq, Eq, Hash)]
pub struct Mail {
    pub thread: String,
    pub message: String,
}

/// A line for each mail, with its two ids. The first line is number 1.
pub struct Numbers {
    path: PathBuf,
    file: File,
    mails: HashMap<Mail, usize>,
}

impl Numbers {
    /// Forgets the old list, for a new one.
    pub fn start() -> Result<Self, String> {
        let numbers = Self::open(HashMap::new())?;
        let cleared = numbers.file.set_len(0);
        cleared.map_err(|error| numbers.failed(error))?;
        Ok(numbers)
    }

    /// Goes on with the last list.
    pub fn go_on() -> Result<Self, String> {
        Self::open(last()?.into_iter().zip(1..).collect())
    }

    fn open(mails: HashMap<Mail, usize>) -> Result<Self, String> {
        let path = path()?;
        let open = || {
            let mut folders = DirBuilder::new();
            let folders = folders.recursive(true).mode(0o700);
            folders.create(path.parent().expect("the path is in a folder"))?;
            let mut options = OpenOptions::new();
            options.append(true).create(true).mode(0o600).open(&path)
        };
        let file = open().map_err(|error| format!("{}: {error}", path.display()))?;
        Ok(Self { path, file, mails })
    }

    /// The number of a mail, which it keeps when the list already has it.
    pub fn give(&mut self, mail: Mail) -> Result<usize, String> {
        if let Some(number) = self.mails.get(&mail) {
            return Ok(*number);
        }
        let line = format!("{} {}\n", mail.thread, mail.message);
        let written = self.file.write_all(line.as_bytes());
        written.map_err(|error| self.failed(error))?;
        let number = self.mails.len() + 1;
        self.mails.insert(mail, number);
        Ok(number)
    }

    fn failed(&self, error: std::io::Error) -> String {
        format!("{}: {error}", self.path.display())
    }
}

/// The mail that a person points at: its number in the last list, its id, or its link.
pub fn mail(text: &str) -> Result<Mail, String> {
    find(text, &last()?)
}

/// Every mail that a person points at, each once. `2-5` is all numbers from 2 to 5.
pub fn mails(texts: &[&str]) -> Result<Vec<Mail>, String> {
    all(texts, &last()?)
}

fn all(texts: &[&str], list: &[Mail]) -> Result<Vec<Mail>, String> {
    let mut found = Vec::new();
    for text in texts {
        match range(text) {
            Some((first, end)) if first <= end => {
                // The end first, so that a number that is far too high stops it at once.
                numbered(&end.to_string(), list)?;
                for number in first..=end {
                    found.push(numbered(&number.to_string(), list)?);
                }
            }
            Some(_) => return Err(format!("{text} has to go from a low number to a high one.")),
            None => found.push(find(text, list)?),
        }
    }
    let mut seen = HashSet::new();
    found.retain(|mail| seen.insert(mail.message.clone()));
    Ok(found)
}

fn range(text: &str) -> Option<(usize, usize)> {
    let (first, end) = text.split_once('-')?;
    let is_number = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit());
    let both = is_number(first) && is_number(end);
    both.then(|| Some((first.parse().ok()?, end.parse().ok()?)))?
}

fn find(text: &str, list: &[Mail]) -> Result<Mail, String> {
    if text.len() < ID_LENGTH && text.bytes().all(|byte| byte.is_ascii_digit()) {
        return numbered(text, list);
    }
    let address = text.split(['?', '#']).next().unwrap_or_default();
    let mut ids = address.trim_end_matches('/').rsplit('/');
    let message = ids.next().unwrap_or_default().to_owned();
    // An id by itself is the one that the command asks for.
    let thread = ids.next().unwrap_or(&message).to_owned();
    if !is_id(&thread) || !is_id(&message) {
        return Err(format!(
            "\"{}\" doesn't point at a mail. Give its number in the last list, its link or its id.",
            visible(text)
        ));
    }
    Ok(Mail { thread, message })
}

fn numbered(number: &str, mails: &[Mail]) -> Result<Mail, String> {
    let index = number.parse::<usize>().ok();
    let index = index.and_then(|number| number.checked_sub(1));
    match index.filter(|index| *index < mails.len()) {
        Some(index) => Ok(mails[index].clone()),
        None if mails.is_empty() => Err(format!(
            "Mail {number} is a number in the last list, and there is no list yet. \
             Make one with `remit inbox` or `remit search`."
        )),
        None => Err(format!(
            "The last list has no mail {number}. It goes up to {}.",
            mails.len()
        )),
    }
}

fn last() -> Result<Vec<Mail>, String> {
    let path = path()?;
    let text = match std::fs::read_to_string(&path) {
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        text => text.map_err(|error| format!("{}: {error}", path.display()))?,
    };
    let mail = |line: &str| {
        let (thread, message) = line.split_once(' ')?;
        Some(Mail {
            thread: thread.to_owned(),
            message: message.to_owned(),
        })
    };
    let mails: Option<_> = text.lines().map(mail).collect();
    mails.ok_or_else(|| format!("{}: it isn't a list of mail", path.display()))
}

fn path() -> Result<PathBuf, String> {
    Ok(crate::store::base("XDG_STATE_HOME", ".local/state")?.join("remit/list"))
}

#[cfg(test)]
mod tests {
    use super::{Mail, all, mail, numbered};

    #[test]
    fn a_link_and_an_id_point_at_a_mail() {
        let (thread, message) = ("t".repeat(25), "m".repeat(25));
        let link = format!("https://mail.example.org/mail/inbox/{thread}/{message}?from=chat");
        let found = mail(&link).unwrap();
        assert_eq!((found.thread, found.message), (thread, message.clone()));
        assert_eq!(mail(&message).unwrap().message, message);
        for other in ["", "-1", "invoice", "https://mail.example.org/mail/inbox"] {
            assert!(mail(other).is_err(), "{other}");
        }
    }

    #[test]
    fn a_number_is_a_place_in_the_list() {
        let list: Vec<_> = ["a", "b"]
            .map(|id| Mail {
                thread: id.to_owned(),
                message: id.to_owned(),
            })
            .into();
        assert_eq!(numbered("2", &list).unwrap().message, "b");
        for number in ["0", "3", "99999999999999999999"] {
            assert!(numbered(number, &list).is_err(), "{number}");
        }
    }

    #[test]
    fn a_range_is_every_mail_in_it_once() {
        let list: Vec<_> = ["a", "b", "c", "d"]
            .map(|id| Mail {
                thread: "t".to_owned(),
                message: id.to_owned(),
            })
            .into();
        let ids = |texts: &[&str]| {
            let found = all(texts, &list).ok()?;
            Some(
                found
                    .into_iter()
                    .map(|mail| mail.message)
                    .collect::<String>(),
            )
        };
        assert_eq!(ids(&["2-3", "1", "3-4"]).as_deref(), Some("bcad"));
        for wrong in [
            "3-2",
            "0-2",
            "2-5",
            "1-99999999999999999",
            "-2",
            "2-",
            "1-2-3",
        ] {
            assert_eq!(ids(&["1", wrong]), None, "{wrong}");
        }
    }
}

//! What a sign-in leaves on this computer. The token is in the system's keyring, or in a
//! file where there is no keyring.

use keyring::Entry;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::fmt;
use std::fs::{DirBuilder, OpenOptions, Permissions};
use std::io::{ErrorKind, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

const CONFIG: &str = "config.json";
const CREDENTIALS: &str = "credentials.json";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignIn {
    /// The address that the person typed.
    pub server: String,
    /// Where the operations of the contract are.
    pub api: String,
    /// What the server knows this sign-in by.
    pub client_id: String,
}

#[derive(Serialize, Deserialize)]
struct Credentials {
    token: String,
}

pub enum Place {
    Environment,
    Keyring,
    File(PathBuf),
}

impl fmt::Display for Place {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Environment => f.write_str("with the token in REMIT_TOKEN"),
            Self::Keyring => f.write_str("with the token in the keyring of this computer"),
            Self::File(path) => write!(f, "with the token in {}", path.display()),
        }
    }
}

pub fn sign_in() -> Result<Option<SignIn>, String> {
    read(&folder()?.join(CONFIG))
}

/// The token of a sign-in and where it is, or nothing when it is gone.
pub fn token(sign_in: &SignIn) -> Result<Option<(String, Place)>, String> {
    let path = folder()?.join(CREDENTIALS);
    if let Some(Credentials { token }) = read(&path)? {
        return Ok(Some((token, Place::File(path))));
    }
    match entry(sign_in).and_then(|entry| entry.get_password()) {
        Ok(token) => Ok(Some((token, Place::Keyring))),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(error) => Err(format!(
            "The keyring of this computer doesn't give the sign-in: {}",
            reason(error)
        )),
    }
}

/// Without a keyring the token goes into a file, and the person sees why.
pub fn save(sign_in: &SignIn, token: &str) -> Result<Place, String> {
    let folder = folder()?;
    // A locked keyring waits for a password, and one that doesn't start can take minutes.
    eprintln!(
        "\nPutting the sign-in in the keyring of this computer, which can ask for your password."
    );
    let place = match entry(sign_in).and_then(|entry| entry.set_password(token)) {
        Ok(()) => Place::Keyring,
        Err(error) => {
            eprintln!("This computer has no keyring that works: {}", reason(error));
            let token = token.to_owned();
            let path = folder.join(CREDENTIALS);
            write(&path, &Credentials { token })?;
            Place::File(path)
        }
    };
    write(&folder.join(CONFIG), sign_in)?;
    Ok(place)
}

pub fn forget(sign_in: &SignIn) -> Result<(), String> {
    let folder = folder()?;
    if !remove(&folder.join(CREDENTIALS))? {
        match entry(sign_in).and_then(|entry| entry.delete_credential()) {
            Ok(()) | Err(keyring::Error::NoEntry) => {}
            Err(error) => {
                return Err(format!(
                    "The keyring of this computer doesn't let go of the sign-in: {}",
                    reason(error)
                ));
            }
        }
    }
    remove(&folder.join(CONFIG)).map(drop)
}

fn entry(sign_in: &SignIn) -> keyring::Result<Entry> {
    Entry::new("remit", &sign_in.server)
}

/// The entry itself only says that there is no keyring. This says why.
fn reason(error: keyring::Error) -> String {
    match (error, Entry::store_status()) {
        (keyring::Error::NoDefaultStore, Err(why)) => why.to_string(),
        (error, _) => error.to_string(),
    }
}

fn folder() -> Result<PathBuf, String> {
    Ok(base("XDG_CONFIG_HOME", ".config")?.join("remit"))
}

/// The folder that a variable names, or else its usual place in the home folder.
pub fn base(variable: &str, usual: &str) -> Result<PathBuf, String> {
    std::env::var_os(variable)
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .or_else(|| Some(std::env::home_dir()?.join(usual)))
        .ok_or("This computer doesn't say where your home folder is.".to_owned())
}

pub fn read<T: DeserializeOwned>(path: &Path) -> Result<Option<T>, String> {
    let text = match std::fs::read_to_string(path) {
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        text => text.map_err(|error| at(path, error))?,
    };
    let value = serde_json::from_str(&text).map_err(|error| at(path, error))?;
    Ok(Some(value))
}

/// Writes a value as JSON, for only its owner to read.
pub fn write<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    write_text(
        path,
        &serde_json::to_string_pretty(value).expect("it is plain JSON"),
    )
}

/// Writes a file that only its owner can read. The old one stays until the new one is whole.
pub fn write_text(path: &Path, text: &str) -> Result<(), String> {
    let folder = path.parent().expect("the path is in a folder");
    let new = path.with_extension("new");
    let write = || {
        let mut folders = DirBuilder::new();
        folders.recursive(true).mode(0o700).create(folder)?;
        std::fs::set_permissions(folder, Permissions::from_mode(0o700))?;
        remove(&new).map_err(std::io::Error::other)?;
        let mut options = OpenOptions::new();
        let options = options.write(true).create_new(true).mode(0o600);
        options.open(&new)?.write_all(text.as_bytes())?;
        std::fs::rename(&new, path)
    };
    write().map_err(|error| at(path, error))
}

/// Whether there was a file.
pub fn remove(path: &Path) -> Result<bool, String> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(at(path, error)),
    }
}

fn at(path: &Path, error: impl fmt::Display) -> String {
    format!("{}: {error}", path.display())
}

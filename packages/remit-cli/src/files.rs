//! The files that a mail brings, and where they go on this computer.

use crate::Failure;
use crate::api::runtime::{is_control, visible};
use crate::api::types::BodyPartResponse;
use crate::oauth::causes;
use reqwest::{Client, Response, StatusCode, Url};
use std::fs::{File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// How long the server can be silent. A large file takes as long as it needs.
const SILENCE: Duration = Duration::from_secs(60);
/// How often to ask for a file that the server still has to get from the mail server. The
/// pauses between them add up to a minute, which is how long the server gives one attempt.
const TRIES: u32 = 7;
/// The longest name of a file, in bytes, on Linux and macOS.
const LONGEST_NAME: usize = 255;

/// What the app lists below a mail as its attachments.
pub fn attachments(parts: &[BodyPartResponse]) -> Vec<&BodyPartResponse> {
    parts.iter().filter(|part| part.is_attachment).collect()
}

/// The attachments with the numbers that `attachments save` takes.
pub fn list(attachments: &[&BodyPartResponse]) -> String {
    let line = |(index, part): (usize, &&BodyPartResponse)| {
        format!(
            "  {}  {}  ({}, {} as sent)\n",
            index + 1,
            visible(&name(part)),
            visible(&kind(part)),
            size(part.size_octets),
        )
    };
    attachments.iter().enumerate().map(line).collect()
}

fn kind(part: &BodyPartResponse) -> String {
    format!("{}/{}", part.media_type, part.media_subtype).to_lowercase()
}

fn size(bytes: i64) -> String {
    match bytes {
        ..1_000 => format!("{bytes} bytes"),
        1_000..1_000_000 => format!("{} kB", bytes / 1_000),
        _ => format!("{}.{} MB", bytes / 1_000_000, bytes / 100_000 % 10),
    }
}

fn name(part: &BodyPartResponse) -> String {
    let name = part.disposition_filename.clone();
    name.unwrap_or_else(|| format!("attachment.{}", part.media_subtype.to_lowercase()))
}

/// The attachments with these numbers or names, or all of them when there are none.
pub fn choose<'a>(
    all: &[&'a BodyPartResponse],
    wanted: &[&str],
) -> Result<Vec<&'a BodyPartResponse>, String> {
    if all.is_empty() {
        return Err("This mail has no attachments.".to_owned());
    }
    if wanted.is_empty() {
        return Ok(all.to_vec());
    }
    let mut chosen = vec![false; all.len()];
    for wanted in wanted {
        let number = wanted.parse::<usize>().ok();
        let is_wanted = |index: usize| {
            number == Some(index + 1) || name(all[index]).to_lowercase() == wanted.to_lowercase()
        };
        let found: Vec<_> = (0..all.len()).filter(|index| is_wanted(*index)).collect();
        if found.is_empty() {
            return Err(format!(
                "This mail has no attachment \"{}\". These are there:\n{}",
                visible(wanted),
                list(all).trim_end()
            ));
        }
        found.into_iter().for_each(|index| chosen[index] = true);
    }
    let all = all.iter().zip(chosen);
    Ok(all
        .filter(|(_, is_on)| *is_on)
        .map(|(part, _)| *part)
        .collect())
}

pub struct Files<'a> {
    http: Client,
    api: Url,
    token: &'a str,
}

impl<'a> Files<'a> {
    pub fn new(api: &str, token: &'a str) -> Self {
        let http = Client::builder()
            .user_agent(concat!("remit/", env!("CARGO_PKG_VERSION")))
            .redirect(reqwest::redirect::Policy::none())
            .read_timeout(SILENCE)
            .build()
            .expect("the HTTP client starts");
        let api = Url::parse(api).expect("the sign-in went to this address");
        Self { http, api, token }
    }

    /// Saves an attachment in a folder, and says where it is.
    pub async fn save(&self, part: &BodyPartResponse, folder: &Path) -> Result<PathBuf, Failure> {
        let mode = 0o666;
        self.fetch(&name(part), &part.content_url, folder, mode, |_| Ok(()))
            .await
    }

    /// Gets a file. It has the name of a part until all of it is there and `check` accepts it,
    /// because half a file looks like a whole one.
    pub async fn fetch(
        &self,
        name: &str,
        address: &str,
        folder: &Path,
        mode: u32,
        check: impl Fn(&mut File) -> Result<(), String>,
    ) -> Result<PathBuf, Failure> {
        let mut response = self.get(name, address).await?;
        let (part, mut file) = create(folder, &format!("{name}.part"), mode)?;
        let saved: Result<PathBuf, String> = async {
            while let Some(piece) = response.chunk().await.map_err(|error| causes(&error))? {
                file.write_all(&piece).map_err(|error| at(&part, &error))?;
            }
            file.sync_all().map_err(|error| at(&part, &error))?;
            check(&mut file)?;
            let (path, _) = create(folder, name, mode)?;
            std::fs::rename(&part, &path).map_err(|error| at(&path, &error))?;
            Ok(path)
        }
        .await;
        if let Err(reason) = saved {
            std::fs::remove_file(&part).map_err(|error| at(&part, &error))?;
            return Err(format!("{reason}\n{} wasn't saved.", visible(name)).into());
        }
        Ok(saved?)
    }

    /// Puts a file where the server wants it. The address opens with what is in it.
    pub async fn put(&self, name: &str, address: &str, content: Vec<u8>) -> Result<(), Failure> {
        let name = visible(name);
        let request = self.http.put(self.address(&name, address)?).body(content);
        let response = request.send().await.map_err(|error| causes(&error))?;
        match response.status() {
            status if status.is_success() => Ok(()),
            status => Err(format!("The server refused {name} with status {status}.").into()),
        }
    }

    fn address(&self, name: &str, address: &str) -> Result<Url, String> {
        let url = Url::parse(address).map_err(|error| {
            format!("The server gives {name} an address that is wrong: {error}")
        })?;
        match self.api.scheme() == "https" && url.scheme() != "https" {
            true => Err(format!("The server gives {name} an address without https.")),
            false => Ok(url),
        }
    }

    async fn get(&self, name: &str, address: &str) -> Result<Response, Failure> {
        let name = visible(name);
        let url = self.address(&name, address);
        let url = url.map_err(|reason| format!("{name} wasn't saved. {reason}"))?;
        // Another address opens with what is in the link, and has no business with the token.
        let is_own = url.origin() == self.api.origin();
        for tried in 1..=TRIES {
            let mut request = self.http.get(url.clone());
            if is_own {
                request = request.bearer_auth(self.token);
            }
            let response = request.send().await.map_err(|error| causes(&error))?;
            match response.status() {
                StatusCode::OK => return Ok(response),
                StatusCode::ACCEPTED if tried < TRIES => {}
                StatusCode::ACCEPTED => break,
                status => {
                    let reason = format!("The server answered with status {status}.");
                    return Err(format!("{name} wasn't saved. {reason}").into());
                }
            }
            if tried == 1 {
                eprintln!("The server is getting {name} from the mail server.");
            }
            let wait = response.headers().get("retry-after");
            let wait: Option<u64> = wait.and_then(|value| value.to_str().ok()?.parse().ok());
            // Longer each time, and never shorter than the server asks.
            let wait = wait.unwrap_or(0).max(1 << (tried - 1));
            tokio::time::sleep(Duration::from_secs(wait)).await;
        }
        let reason = "The server doesn't have it yet. Try again in a minute.";
        Err(format!("{name} wasn't saved. {reason}").into())
    }
}

/// Makes a file with this name. One that is there already stays, whatever made it.
fn create(folder: &Path, name: &str, mode: u32) -> Result<(PathBuf, File), String> {
    let mut copy = 0;
    loop {
        let path = folder.join(file_name(name, copy));
        let mut options = OpenOptions::new();
        let options = options.read(true).write(true).create_new(true).mode(mode);
        match options.open(&path) {
            Ok(file) => return Ok((path, file)),
            Err(error) if error.kind() == ErrorKind::AlreadyExists => copy += 1,
            Err(error) => return Err(at(&path, &error)),
        }
    }
}

/// The name for a file, out of a mail that can hold anything. It never leaves the folder, isn't
/// hidden, and stays short enough. A copy has its number before the extension.
fn file_name(name: &str, copy: u32) -> String {
    let safe = |character: char| match character {
        '/' | '\\' => '_',
        _ if is_control(character) => '_',
        _ => character,
    };
    let name: String = name.chars().map(safe).collect();
    let name = match name.trim().trim_start_matches('.') {
        "" => "attachment",
        name => name,
    };
    let (stem, extension) = match name.rsplit_once('.') {
        // What is long after the last dot is no extension.
        Some((stem, extension)) if extension.len() <= 16 => (stem, format!(".{extension}")),
        _ => (name, String::new()),
    };
    let ending = match copy {
        0 => extension,
        _ => format!(" ({copy}){extension}"),
    };
    let end = stem.floor_char_boundary(LONGEST_NAME - ending.len());
    format!("{}{ending}", &stem[..end])
}

fn at(path: &Path, error: &std::io::Error) -> String {
    format!("{}: {error}", visible(&path.to_string_lossy()))
}

#[cfg(test)]
mod tests {
    use super::{Files, attachments, choose, file_name};
    use crate::api::types::BodyPartResponse;
    use serde_json::json;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;

    fn part(path: &str, is_attachment: bool, name: &str, address: &str) -> BodyPartResponse {
        serde_json::from_value(json!({
            "bodyPartId": "p".repeat(25),
            "partPath": path,
            "mediaType": "APPLICATION",
            "mediaSubtype": "pdf",
            "sizeOctets": 1,
            "dispositionFilename": name,
            "isMultipart": false,
            "isAttachment": is_attachment,
            "contentUrl": address,
        }))
        .unwrap()
    }

    #[test]
    fn finds_an_attachment_by_its_number_or_its_name() {
        let part = |path, is_attachment, name| part(path, is_attachment, name, "");
        let parts = [
            part("1", false, "logo.png"),
            part("2", true, "a.pdf"),
            part("3", true, "Forwarded message.eml"),
            part("4", true, "A.pdf"),
        ];
        let paths = |found: &[&BodyPartResponse]| {
            let paths = found.iter().map(|part| part.part_path.clone());
            paths.collect::<Vec<_>>()
        };
        let all = attachments(&parts);
        assert_eq!(paths(&choose(&all, &[]).unwrap()), ["2", "3", "4"]);
        assert_eq!(paths(&choose(&all, &["2"]).unwrap()), ["3"]);
        // Two files can have one name, and each is saved once.
        assert_eq!(paths(&choose(&all, &["a.pdf", "1"]).unwrap()), ["2", "4"]);
        assert!(choose(&all, &["logo.png"]).is_err());
        assert!(choose(&all, &["0"]).is_err());
    }

    /// Storage keeps the parts of a mail compressed, and some servers send them like that.
    #[tokio::test]
    async fn saves_a_compressed_attachment_as_it_was() {
        let body = b"\x1f\x8b\x08\x00\x00\x00\x00\x00\x00\xff\xcb\xcc+\xcb\xcfLNU01\xe2\x02\x008\xf6+J\x0b\x00\x00\x00";
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}", server.local_addr().unwrap());
        let answers = std::thread::spawn(move || {
            let (mut caller, _) = server.accept().unwrap();
            let mut request = BufReader::new(caller.try_clone().unwrap()).lines();
            while request.next().unwrap().unwrap() != "" {}
            let length = body.len();
            write!(
                caller,
                "HTTP/1.1 200 OK\r\ncontent-encoding: gzip\r\ncontent-length: {length}\r\n\r\n"
            )
            .unwrap();
            caller.write_all(body).unwrap();
        });
        let folder = std::env::temp_dir().join(format!("remit-files-{}", std::process::id()));
        std::fs::create_dir(&folder).unwrap();
        let part = part("2", true, "invoice.txt", &format!("{address}/content/2"));
        let saved = Files::new(&address, "token").save(&part, &folder).await;
        let path = saved.unwrap_or_else(|failure| panic!("{}", failure.text));
        let text = std::fs::read_to_string(path).unwrap();
        std::fs::remove_dir_all(&folder).unwrap();
        answers.join().unwrap();
        assert_eq!(text, "invoice 42\n");
    }

    #[test]
    fn a_name_from_a_mail_stays_in_the_folder() {
        for (name, safe) in [
            ("invoice.pdf", "invoice.pdf"),
            ("../../.bashrc", "_.._.bashrc"),
            (".bashrc", "bashrc"),
            ("..", "attachment"),
            ("/etc/passwd", "_etc_passwd"),
            ("a\u{1b}[2J\n.txt", "a_[2J_.txt"),
            ("gpj\u{202e}.exe", "gpj_.exe"),
            ("", "attachment"),
        ] {
            assert_eq!(file_name(name, 0), safe);
        }
        assert_eq!(file_name("invoice.pdf", 2), "invoice (2).pdf");
        assert_eq!(file_name("README", 1), "README (1)");
        let long = file_name(&format!("{}.pdf", "é".repeat(200)), 1);
        assert!(long.len() <= 255 && long.ends_with("é (1).pdf"), "{long}");
    }
}

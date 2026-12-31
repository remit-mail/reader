//! Signing in with a code that a person approves in the app, and signing out.

use crate::api::commands::COMMANDS;
use crate::api::runtime::visible;
use reqwest::{Client, RequestBuilder, Response, StatusCode, Url};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use std::error::Error;
use std::time::{Duration, Instant};

const DEVICE_CODE: &str = "urn:ietf:params:oauth:grant-type:device_code";
const TIMEOUT: Duration = Duration::from_secs(30);
/// What the protocol adds to the time between two questions when the server asks for it.
const SLOW_DOWN: u64 = 5;
const SLOW_DOWN_ERROR: &str = "slow_down";

/// Where a server lets the command line in.
pub struct Door {
    http: Client,
    pub api: String,
    scopes: Vec<String>,
    endpoints: Endpoints,
}

#[derive(Deserialize)]
struct Resource {
    resource: String,
    authorization_servers: Vec<String>,
    scopes_supported: Vec<String>,
}

#[derive(Deserialize)]
struct Endpoints {
    registration_endpoint: String,
    device_authorization_endpoint: String,
    token_endpoint: String,
    revocation_endpoint: String,
}

#[derive(Deserialize)]
struct Registration {
    client_id: String,
}

#[derive(Deserialize)]
struct Code {
    device_code: String,
    user_code: String,
    verification_uri: String,
    verification_uri_complete: String,
    expires_in: u64,
    interval: u64,
}

#[derive(Deserialize)]
struct Token {
    access_token: String,
}

/// Why the server says no. The sign-in and what stands before it use different names.
#[derive(Deserialize, Default)]
#[serde(default)]
struct Refusal {
    error: String,
    error_description: String,
    message: String,
}

/// The server that a person means. Everything after the host is left out, so that the
/// address of any page in the app works too.
pub fn address(text: &str) -> Result<String, String> {
    let text = text.trim();
    let full = match text.contains("://") {
        true => text.to_owned(),
        false => format!("https://{text}"),
    };
    Url::parse(&full)
        .ok()
        .filter(|url| matches!(url.scheme(), "http" | "https"))
        .map(|url| url.origin().ascii_serialization())
        .ok_or_else(|| format!("\"{text}\" isn't an address, such as mail.example.org"))
}

impl Door {
    pub async fn find(server: &str) -> Result<Self, String> {
        let http = Client::builder()
            .user_agent(concat!("remit/", env!("CARGO_PKG_VERSION")))
            .redirect(reqwest::redirect::Policy::none())
            .timeout(TIMEOUT)
            .build()
            .expect("the HTTP client starts");
        let door = format!("{server}/.well-known/oauth-protected-resource/mcp/api");
        let resource: Resource = describe(&http, server, &door).await?;
        let issuer = resource.authorization_servers.first();
        let issuer = issuer.ok_or_else(|| no_door(server))?;
        let sign_in = format!("{issuer}/.well-known/oauth-authorization-server");
        let endpoints: Endpoints = describe(&http, server, &sign_in).await?;
        let addresses = [
            &resource.resource,
            &endpoints.registration_endpoint,
            &endpoints.device_authorization_endpoint,
            &endpoints.token_endpoint,
            &endpoints.revocation_endpoint,
        ];
        if server.starts_with("https:") && !addresses.iter().all(|to| to.starts_with("https:")) {
            return Err(format!(
                "{server} sends the sign-in to an address without https, so it stops here."
            ));
        }
        // An older server doesn't know every permission, and a newer one has more.
        let is_needed = |scope: &String| {
            let mut commands = COMMANDS.iter();
            commands.any(|command| command.permissions.contains(&scope.as_str()))
        };
        let scopes = resource.scopes_supported.into_iter();
        Ok(Self {
            http,
            api: resource.resource,
            scopes: scopes.filter(is_needed).collect(),
            endpoints,
        })
    }

    /// Waits until a person approves this computer. Gives what the server knows the sign-in
    /// by, and its token.
    pub async fn sign_in(&self) -> Result<(String, String), String> {
        let computer = gethostname::gethostname();
        let registration = serde_json::json!({
            "client_name": format!("remit on {}", computer.to_string_lossy()),
            "grant_types": [DEVICE_CODE],
            "token_endpoint_auth_method": "none",
            "resources": [self.api],
        });
        let request = self
            .http
            .post(&self.endpoints.registration_endpoint)
            .header("content-type", "application/json")
            .body(registration.to_string());
        let Registration { client_id } = read(request).await.map_err(sentence)?;
        let code = self.code(&client_id).await?;
        let token = self.approval(&client_id, &code).await?;
        Ok((client_id, token))
    }

    async fn code(&self, client_id: &str) -> Result<Code, String> {
        let request = self
            .http
            .post(&self.endpoints.device_authorization_endpoint)
            .form(&[
                ("client_id", client_id),
                ("scope", &self.scopes.join(" ")),
                ("resource", &self.api),
            ]);
        let code: Code = read(request).await.map_err(sentence)?;
        eprintln!(
            "Open this link on your phone or in a browser, and approve this computer:\n\n  \
             {}\n\n\
             Or go to {} and enter the code {}.\n\
             The code works for {} minutes. Waiting for you to approve it.",
            visible(&code.verification_uri_complete),
            visible(&code.verification_uri),
            visible(&code.user_code),
            code.expires_in / 60,
        );
        Ok(code)
    }

    /// The token, once a person approves the code.
    async fn approval(&self, client_id: &str, code: &Code) -> Result<String, String> {
        let end = Instant::now() + Duration::from_secs(code.expires_in);
        let mut interval = code.interval;
        loop {
            tokio::time::sleep(Duration::from_secs(interval)).await;
            let request = self.http.post(&self.endpoints.token_endpoint).form(&[
                ("grant_type", DEVICE_CODE),
                ("device_code", &code.device_code),
                ("client_id", client_id),
                ("resource", &self.api),
            ]);
            let refusal = match read::<Token>(request).await {
                Ok(token) => return Ok(token.access_token),
                Err(refusal) => refusal,
            };
            match refusal.error.as_str() {
                "authorization_pending" => {}
                SLOW_DOWN_ERROR if Instant::now() < end => interval += SLOW_DOWN,
                // Something in front of the server can go on asking for more time.
                "expired_token" | SLOW_DOWN_ERROR => {
                    return Err(
                        "The code ran out before somebody approved it. Run the same command again \
                         for a new one."
                            .to_owned(),
                    );
                }
                "access_denied" => {
                    return Err(
                        "The sign-in was refused in the app, so nothing changed here.".to_owned(),
                    );
                }
                _ => return Err(sentence(refusal)),
            }
        }
    }

    /// Ends the token on the server, and takes this computer off the connected apps.
    pub async fn sign_out(&self, client_id: &str, token: &str) -> Result<(), String> {
        let request = self.http.post(&self.endpoints.revocation_endpoint);
        let request = request.form(&[("client_id", client_id), ("token", token)]);
        let response = send(request).await?;
        match response.status().is_success() {
            true => Ok(()),
            false => Err(sentence(refusal(response).await)),
        }
    }
}

fn no_door(server: &str) -> String {
    format!(
        "{server} doesn't answer like a remit server that this program can sign in to.\n\
         Check the address. If it is right, the server is too old and needs an update."
    )
}

/// Reads one of the two documents that say where to sign in. Something that isn't remit can
/// answer with a page of its own.
async fn describe<T: DeserializeOwned>(
    http: &Client,
    server: &str,
    address: &str,
) -> Result<T, String> {
    let response = send(http.get(address)).await.map_err(|reason| {
        format!(
            "{reason}\n\
             If your server signs its own certificate, `remit login --help` says how to use it."
        )
    })?;
    match response.status() {
        StatusCode::OK => {}
        StatusCode::NOT_FOUND => {
            return Err(format!(
                "{server} doesn't let other programs sign in, because its connector is off.\n\
                 If the server is yours, turn it on by running this there: remit mcp enable\n\
                 If it isn't, check the address."
            ));
        }
        _ => return Err(no_door(server)),
    }
    let text = response.text().await.map_err(|error| causes(&error))?;
    serde_json::from_str(&text).map_err(|_| no_door(server))
}

async fn send(request: RequestBuilder) -> Result<Response, String> {
    request.send().await.map_err(|error| causes(&error))
}

pub fn causes(error: &reqwest::Error) -> String {
    let host = error.url().and_then(Url::host_str).unwrap_or("the server");
    let mut reasons = String::new();
    let mut cause = error.source();
    while let Some(error) = cause {
        reasons += &format!(": {error}");
        cause = error.source();
    }
    format!("Can't reach {host}{reasons}")
}

async fn read<T: DeserializeOwned>(request: RequestBuilder) -> Result<T, Refusal> {
    let failed = |message| Refusal {
        message,
        ..Refusal::default()
    };
    let response = send(request).await.map_err(failed)?;
    if !response.status().is_success() {
        return Err(refusal(response).await);
    }
    let text = response.text().await;
    let text = text.map_err(|error| failed(causes(&error)))?;
    serde_json::from_str(&text).map_err(|error| {
        failed(format!(
            "The server's answer to the sign-in can't be read: {error}"
        ))
    })
}

async fn refusal(response: Response) -> Refusal {
    let message = format!(
        "The server answered the sign-in with status {}",
        response.status()
    );
    let is_busy = response.status() == StatusCode::TOO_MANY_REQUESTS;
    let text = response.text().await.unwrap_or_default();
    let mut refusal = serde_json::from_str(&text).unwrap_or(Refusal {
        message,
        ..Refusal::default()
    });
    // Whatever limits the requests knows nothing of this protocol.
    if is_busy {
        SLOW_DOWN_ERROR.clone_into(&mut refusal.error);
    }
    refusal
}

/// The server's own sentence.
fn sentence(refusal: Refusal) -> String {
    let all = [refusal.error_description, refusal.message, refusal.error];
    let text = all.into_iter().find(|text| !text.is_empty());
    visible(&text.unwrap_or_else(|| "The server refused the sign-in".to_owned()))
}

#[cfg(test)]
mod tests {
    use super::address;

    #[test]
    fn takes_what_a_person_types_or_pastes() {
        for (typed, server) in [
            ("mail.example.org", "https://mail.example.org"),
            ("mail.example.org:8443", "https://mail.example.org:8443"),
            (
                "https://Mail.example.org/mail/inbox?q=1",
                "https://mail.example.org",
            ),
            ("http://localhost:8080/", "http://localhost:8080"),
        ] {
            assert_eq!(address(typed).as_deref(), Ok(server));
        }
        for typed in ["", "ftp://mail.example.org", "not an address"] {
            assert!(address(typed).is_err(), "{typed}");
        }
    }
}

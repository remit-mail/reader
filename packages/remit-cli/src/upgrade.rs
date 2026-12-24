//! The script that installs this program also puts a newer one in its place.

use std::os::unix::process::CommandExt;
use std::process::Command;

/// The script checks the new program before it takes the place of this one.
const UPGRADE: &str = r#"
release=${REMIT_RELEASE:-https://github.com/remit-mail/reader/releases/download/cli}
script=$(curl -fsSL "$release/install.sh") && exec sh -c "$script" install.sh "$1"
"#;

/// Becomes the script, so it only comes back when that fails.
pub fn upgrade() -> String {
    let program = std::env::current_exe().and_then(std::fs::canonicalize);
    let error = match program {
        Ok(program) => Command::new("sh")
            .args(["-c", UPGRADE, "sh"])
            .arg(program)
            .exec(),
        Err(error) => error,
    };
    format!("The upgrade doesn't start: {error}")
}

// Temporary: does a newer program still read what an older one put in the Keychain?
fn main() {
    let of = option_env!("REMIT_VERSION").unwrap_or("none");
    let entry = keyring::Entry::new("remit-trial", "server").expect("entry");
    match std::env::args().nth(1).as_deref() {
        Some("set") => println!("{of} set {:?}", entry.set_password("secret")),
        Some("get") => println!("{of} get {:?}", entry.get_password()),
        _ => println!("{of} delete {:?}", entry.delete_credential()),
    }
}

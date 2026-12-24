//! Accounts, folders and labels by the names a person knows.

use crate::api::client::{GetConfig, ListSidebar};
use crate::api::http::Client;
use crate::api::runtime::visible;
use crate::api::types::{
    AccountResponse, AccountService, SidebarFolderRow, SidebarLabelRow, SidebarRow,
};
use crate::{Failure, Session};

pub struct Names {
    accounts: Vec<AccountResponse>,
    folders: Vec<SidebarFolderRow>,
    labels: Vec<SidebarLabelRow>,
}

impl Names {
    pub async fn read(session: &Session, client: &Client) -> Result<Self, Failure> {
        let accounts = session.send(client, &GetConfig {}).await?.accounts;
        let (mut folders, mut labels) = (Vec::new(), Vec::new());
        let mut sidebar = ListSidebar {
            continuation_token: None,
        };
        loop {
            let page = session.send(client, &sidebar).await?;
            for row in page.items {
                match row {
                    SidebarRow::Folder(folder) => folders.push(*folder),
                    SidebarRow::Label(label) => labels.push(*label),
                    SidebarRow::Unknown(_) => {}
                }
            }
            sidebar.continuation_token = page.continuation_token.map(|token| token.0);
            if sidebar.continuation_token.is_none() {
                break;
            }
        }
        Ok(Self {
            accounts,
            folders,
            labels,
        })
    }

    pub fn account(&self, wanted: &str) -> Result<&AccountResponse, Failure> {
        let all: Vec<_> = self.accounts.iter().collect();
        let names = |account: &AccountResponse| {
            let name = account.display_name.clone();
            let own = [account.account_id.0.clone(), account.email.clone()];
            own.into_iter().chain(name).collect()
        };
        let shown = |account: &AccountResponse| visible(&account.email);
        only("account", wanted, &all, &named(&all, wanted, names), shown)
    }

    /// The account to send from. Without a name it has to be the only one that has mail.
    pub fn sender(&self, wanted: Option<&str>) -> Result<&AccountResponse, Failure> {
        if let Some(wanted) = wanted {
            return self.account(wanted);
        }
        let has_mail = |own: &&AccountResponse| own.synced_services.contains(&AccountService::Mail);
        let all: Vec<_> = self.accounts.iter().filter(has_mail).collect();
        match all.as_slice() {
            [one] => Ok(one),
            [] => Err(Failure::wrong_use(
                "You have no account to send mail from.".to_owned(),
            )),
            _ => {
                let all = all.iter().map(|own| format!("\n  {}", visible(&own.email)));
                let all: String = all.collect();
                let text = format!("Choose the account to send from with --account:{all}");
                Err(Failure::wrong_use(text))
            }
        }
    }

    pub fn label(&self, wanted: &str) -> Result<&SidebarLabelRow, Failure> {
        let all: Vec<_> = self.labels.iter().collect();
        let names = |label: &SidebarLabelRow| vec![label.label_id.0.clone(), label.name.0.clone()];
        let shown = |label: &SidebarLabelRow| visible(&label.name.0);
        only("label", wanted, &all, &named(&all, wanted, names), shown)
    }

    /// A folder by its path, by the name a person gave it, or else by its role, such as Trash.
    pub fn folder(
        &self,
        wanted: &str,
        account: Option<&AccountResponse>,
    ) -> Result<&SidebarFolderRow, Failure> {
        let is_there = |folder: &&SidebarFolderRow| {
            account.is_none_or(|account| account.account_id == folder.account_id)
        };
        let all: Vec<_> = self.folders.iter().filter(is_there).collect();
        let names = |folder: &SidebarFolderRow| {
            let name = folder.display_name_override.clone();
            let own = [folder.mailbox_id.0.clone(), folder.full_path.0.clone()];
            own.into_iter().chain(name.map(|name| name.0)).collect()
        };
        let roles = |folder: &SidebarFolderRow| {
            let roles = folder.special_use.iter().flatten();
            roles.map(|role| role.value().to_owned()).collect()
        };
        let mut found = named(&all, wanted, names);
        if found.is_empty() {
            found = named(&all, wanted, roles);
        }
        only("folder", wanted, &all, &found, |folder| self.shown(folder))
    }

    /// Where a mail is, for a person.
    pub fn place(&self, mailbox_id: &str) -> String {
        let mut folders = self.folders.iter();
        match folders.find(|folder| folder.mailbox_id.0 == mailbox_id) {
            Some(folder) => self.shown(folder),
            None => format!("folder {}", visible(mailbox_id)),
        }
    }

    fn shown(&self, folder: &SidebarFolderRow) -> String {
        let path = visible(&folder.full_path.0);
        let mut accounts = self.accounts.iter();
        match accounts.find(|account| account.account_id == folder.account_id) {
            Some(account) => format!("{path} of {}", visible(&account.email)),
            None => path,
        }
    }
}

/// Everything with this name. Capitals count only when the exact name is there.
fn named<'a, T>(all: &[&'a T], wanted: &str, names: impl Fn(&T) -> Vec<String>) -> Vec<&'a T> {
    let with = |is_same: &dyn Fn(&String) -> bool| {
        let all = all.iter().copied();
        all.filter(|one| names(one).iter().any(is_same)).collect()
    };
    let exact: Vec<_> = with(&|name| name == wanted);
    if !exact.is_empty() {
        return exact;
    }
    let wanted = wanted.to_lowercase();
    with(&|name| name.to_lowercase() == wanted)
}

/// The one that was found, or a sentence that helps to choose another.
fn only<'a, T>(
    kind: &str,
    wanted: &str,
    all: &[&'a T],
    found: &[&'a T],
    shown: impl Fn(&T) -> String,
) -> Result<&'a T, Failure> {
    let list = |ones: &[&T]| {
        let lines = ones.iter().map(|one| format!("\n  {}", shown(one)));
        lines.collect::<String>()
    };
    let wanted = visible(wanted);
    let text = match found {
        [one] => return Ok(one),
        [] if all.is_empty() => format!("No {kind} is called \"{wanted}\", and there are none."),
        [] => format!(
            "No {kind} is called \"{wanted}\". These are there:{}",
            list(all)
        ),
        _ => {
            let advice = match kind {
                "folder" => "Add --account, or give the whole path",
                _ => "Write it exactly as it is here",
            };
            let found = list(found);
            format!("More than one {kind} is called \"{wanted}\". {advice}:{found}")
        }
    };
    Err(Failure::wrong_use(text))
}

#[cfg(test)]
mod tests {
    use super::named;

    #[test]
    fn capitals_count_only_when_the_exact_name_is_there() {
        let (upper, lower) = ("Work".to_owned(), "work".to_owned());
        let names = |name: &String| vec![name.clone()];
        assert_eq!(named(&[&upper, &lower], "work", names), [&lower]);
        assert_eq!(named(&[&upper], "WORK", names), [&upper]);
        assert!(named(&[&upper], "wor", names).is_empty());
    }
}

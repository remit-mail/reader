# Which services an account syncs

An account syncs mail only, calendar only, or both, as far as its provider brings them.

## D1 - an account carries a set of the services it syncs

`Account` carries `syncedServices: AccountService[]`, defaulting to `#[AccountService.Mail]`.

Two booleans spread the "one service or more" rule across two fields, so no single write validates on its own, and storage can hold the empty choice that D6 refuses. A third service then costs a third field and a third clause at every call site, where a set costs one enum member. `POST /accounts/oauth/{provider}/start` maps the set straight onto a scope list.

`isActive` is one flag for the whole account, so it cannot carry "mail off, calendar on".

## D2 - the set holds `Mail` and `Calendar`, and a password account holds `Mail`

Google separates mail from calendar at the scope level, so a person can grant one without the other. A `Password` account holds `#[Mail]`, and the account endpoints refuse any other value for it.

## D5 - the mail surfaces read only mail-syncing accounts

The mail list, the unified inbox and search read their accounts through `listMailSourcesByAccountConfig`, which selects only accounts whose `syncedServices` hold `Mail`. A calendar-only account and an account that stopped syncing mail both drop out of those surfaces.

An account that stops syncing mail lets go of Remit's copy of it, and the mail server keeps everything. The switch puts the position of every folder back to never read (`forgetPositions`). That is what marks a folder to empty, so no job, column or timer is added for it:

- `SYNC_MAILBOXES` asks for one `SYNC_MESSAGES` per folder that is at that position and holds mail, and that job calls `letGoOfMail` instead of reading. Both ask the mail server first, and without an answer no mail goes.
- The scheduler tick asks again as long as there is such a folder and Remit can reach the mailbox, so a job that got lost and a mail whose change still waited are covered.
- Folder rows stay, and so do folder roles, rules, labels and answers to invitations. When mail is on again, the ordinary round reads the folders from their newest mail down, and each mail gets the id that it had. Mail from before the switch counts as old mail: no rule, spam check or sender count acts on it.

A mailbox that Remit can't reach keeps its copy, hidden, because it can be the only one (`isMailboxReachable`). That also holds halfway: once a job that empties a folder has stored a `lastError`, nothing asks again and the rest stays. So does the copy of an account whose mail was off before this existed. Both go when somebody switches mail on and off again.

Apart from that the mail sync worker skips an account without `Mail`. The send path refuses one with `mail_sync_off`, naming the toggle rather than the SMTP configuration.

## D6 - the API boundary refuses an empty set

`POST /accounts`, `PATCH /accounts/{accountId}` and the OAuth start endpoint answer 400 on an empty `syncedServices`. No stored row ever holds it, so no worker handles it.

`PATCH` also answers 400 when the new set names a service the account's OAuth grant never covered, and the error names `POST /accounts/oauth/{provider}/start` as the route. Adding a service is a consent round trip: the scopes come from the authorization request, so a PATCH alone cannot grant them, and it leaves a row claiming a service the token cannot reach.

`isActive: false` does not mean "syncs nothing", and it does not mark a removed account. `PATCH /accounts/{accountId}` sets the flag, and an imported account starts with `false`. The account stays in the lists, and no worker acts on the flag.

`deletedAt` marks a removed account. The workers, the removal and the account lists go by it. `DELETE /accounts/{accountId}` sets it together with `isActive: false`, and is the route to syncing nothing.

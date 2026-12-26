# Which services an account syncs

An Outlook or Gmail account syncs mail only, calendar only, or both.

## D1 - an account carries a set of the services it syncs

`Account` carries `syncedServices: AccountService[]`, defaulting to `#[AccountService.Mail]`.

Two booleans spread the "one service or more" rule across two fields, so no single write validates on its own, and storage can hold the empty choice that D6 refuses. A third service then costs a third field and a third clause at every call site, where a set costs one enum member. `POST /accounts/oauth/{provider}/start` maps the set straight onto a scope list.

`isActive` is one flag for the whole account, so it cannot carry "mail off, calendar on".

## D2 - the set holds `Mail` and `Calendar`, and an app password brings only `Mail`

Microsoft and Google both separate mail from calendar at the scope level, so a person can grant one without the other. A `Password` account without a sign-in holds `#[Mail]`, and the account endpoints refuse any other value for it.

A `Password` account can also have a sign-in for its calendar, on the same row. `provider` then names who that sign-in is with, the mail keeps its password and servers, and the set can hold both. An account with only a calendar has an empty `imapHost`.

What a person can pick is what the operator's client offers. A self-hosted server reads that for Google from `GOOGLE_OAUTH_SERVICES`, and a Microsoft client offers both. Without a client nobody can sign in with that provider.

## D5 - the mail surfaces read only mail-syncing accounts

The mail list, the unified inbox and search read their accounts through `listMailSourcesByAccountConfig`, which selects only accounts whose `syncedServices` hold `Mail`. A calendar-only account and an account that stopped syncing mail both drop out of those surfaces. The stopped account keeps the rows it holds, those rows stop changing, and its mailboxes still open when addressed directly.

The mail sync worker skips an account without `Mail`, and the send path refuses one with `mail_sync_off`, naming the toggle rather than the SMTP configuration.

A connected calendar is read only while its account holds `Calendar`.

## D6 - the API boundary refuses an empty set

`POST /accounts`, `PATCH /accounts/{accountId}` and the OAuth start endpoint answer 400 on an empty `syncedServices`. No stored row ever holds it, so no worker handles it.

`PATCH` also answers 400 when the new set names a service the account's OAuth grant never covered, and the error names `POST /accounts/oauth/{provider}/start` with the account's own provider as the route. Adding a service is a consent round trip: the scopes come from the authorization request, so a PATCH alone cannot grant them, and it leaves a row claiming a service the token cannot reach.

`isActive: false` does not mean "syncs nothing", and it does not mark a removed account. `PATCH /accounts/{accountId}` sets the flag, and an imported account starts with `false`. The account stays in the lists, and no worker acts on the flag.

`deletedAt` marks a removed account. The workers, the removal and the account lists go by it. `DELETE /accounts/{accountId}` sets it together with `isActive: false`, and is the route to syncing nothing.

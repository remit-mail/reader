# Project rules

- The server wins: every change to mail, folders or calendars on a server follows [docs/architecture/imap-mutations.md](docs/architecture/imap-mutations.md). A crossing that nobody met gets no code.
- Fail fast: a failed action ends with one message, and nothing is kept to try it later.
- URL state: every path segment, query param and fragment binding follows [reader-ui's docs/architecture/url-state.md](https://github.com/remit-mail/reader-ui/blob/main/docs/architecture/url-state.md) — no fact lives in more than one of the three tiers.
- Storage: every feature that persists a new fact follows [docs/architecture/storage.md](docs/architecture/storage.md). The fact goes in an existing store, and a new table or column states in its issue why none of them can hold it.
- Never build out-of-band administrative features, and never guess around a feature with the admin page as the escape hatch.
- A new feature is built and works on the self-hosted version first, and then moves to the hosted one. It is done when both have it.

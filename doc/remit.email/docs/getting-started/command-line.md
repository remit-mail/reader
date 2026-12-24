---
title: The command line
description: Read, write and tidy your mail in a terminal on Linux or macOS.
---

# The command line

`remit` lets you use your mail in a terminal: read it, search it, answer it, move it and send new mail. It works with the same server as the app, so what you do in one shows up in the other. It can also use your calendar, and a script can use it too.

It runs on Linux and macOS.

## Install

Run this line in a terminal:

```bash
curl -fsSL https://github.com/remit-mail/reader/releases/download/cli/install.sh | sh
```

It tells you when to open a new terminal. After that, `remit --version` shows what you have. For the newest version, run:

```bash
remit upgrade
```

**On the machine of your own server** you install nothing. The `remit` that manages the server does all of this too, and downloads what it needs the first time. Is it an older server? Run `remit update` first.

## Sign in

Use the address where you open the app:

```bash
remit login mail.example.com
```

You get a link and a code. Open the link on your phone or in a browser, check that the code is the same, and approve it. The terminal then says that you are signed in, and you stay signed in until you sign out.

`remit status` shows where you are signed in, and your mail accounts.

Two things can stop you on a server of your own:

- **It says that the connector is off.** Run `remit mcp enable` on the server, once. A new server has it on.
- **It doesn't trust the certificate.** Your server then signs its own certificate, and your computer has to trust that once. `remit login --help` shows the steps. The machine of the server itself needs no such step.

## If you used `remit` on your server before

This is for people who already use commands for mail and settings on the machine of their server, such as `remit accounts` and `remit config export`. These commands now sign in with a link and a code, like everywhere else. `REMIT_EMAIL` and `REMIT_PASSWORD` don't work any more.

After the update, do this once on the server:

1. Run `remit mcp enable` if the connector is off. An update never turns it on for you.
2. Run `remit login` with the address of your app.

A script needs a token instead, see [In a script](#in-a-script). Until then its commands end with an error that gives these steps.

Everything that manages the server works as before, without signing in: `remit status`, `remit update`, `remit doctor`, `remit config save` and the others.

## Read and search

```bash
remit inbox                        # your newest mail, of all accounts
remit read 2                       # the second mail in that list
remit thread 2                     # the whole conversation
remit attachments save 2           # save its attachments in this folder
remit search invoice --from anna   # mail from Anna with the word invoice
remit inbox --unread               # only what you haven't read
```

Every mail in a list has a number. Use that number in the next command, until you ask for another list. Reading a mail here doesn't mark it as read.

## Write and send

```bash
remit reply 2
remit write --to anna@example.com --subject "Lunch"
```

Your text editor opens for the text. Then you see who gets the mail, and it goes out when you say yes. If you say no, it stays as a draft. `remit outbox` lists your drafts, and `remit send 1` sends the first one.

## Tidy up

```bash
remit move 2 5 --to Archive        # the second and the fifth mail
remit trash 3-6                    # the third to the sixth
remit undo                         # put back what you moved last
```

**Erasing for good needs you.** `remit erase` and `remit trash empty` show what goes and ask first. They only work when a person answers in a terminal, so a script can't erase your mail for good. Erased mail never comes back.

## More commands

```bash
remit accounts                     # your mail accounts
remit sync anna@example.com        # fetch the new mail of an account now
remit config export > remit.json   # save your settings, without passwords
remit export                       # save a copy of all your mail
```

`remit help` lists every command, and `remit help inbox` explains one.

## In a script

A script gets a token of its own, so you can end it without signing out yourself. Make one, and approve it like any other sign-in:

```bash
remit login mail.example.com --print
```

Give the script that token, and the address of your server:

```bash
export REMIT_TOKEN="the token"
export REMIT_SERVER="mail.example.com"
remit search invoice --json
```

`--json` prints what the server sent, for another program to read. Keep the token secret: whoever has it can read your mail and send mail as you.

With `--text-body`, writing a mail makes a draft and sends nothing. Sending is a second command, with the `outboxMessageId` that the first one prints:

```bash
remit write --to anna@example.com --subject "Report" --text-body "All done." --json
remit send <outboxMessageId>
```

It is safe to run `remit send` again: a mail that was sent doesn't go twice.

### Save your settings every night

On the machine of your server, use `config save`. It needs no sign-in, and it keeps the previous file when something goes wrong:

```bash
remit config save remit.json
```

Do several people use your server? Then add `--user` and the address that person signs in with, and save a file for each.

On another computer, write to a new file first. `remit config export > remit.json` alone empties the previous file before it starts, so a failed night would leave you with nothing:

```bash
remit config export > new.json && mv new.json remit.json
```

## Sign out

```bash
remit logout
```

This ends your sign-in on the server too. Lost the computer, or want to end a script's token? Open **Settings → Connected apps** in the app and disconnect it there. It stops working at once.

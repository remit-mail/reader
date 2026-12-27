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

`remit edit 1` goes on with the first draft. To send it from another of your accounts, give that account by its address or its name:

```bash
remit edit 1 --account work@example.com
```

The draft then gets a new id and a new link, and the command shows both. The old ones stop working. The text stays as it is, so check the signature. You can do this with a mail that failed too. Only a mail that may already have arrived keeps its account.

## Tidy up

```bash
remit move 2 5 --to Archive        # the second and the fifth mail
remit trash 3-6                    # the third to the sixth
remit undo                         # put back what you moved last
```

**Erasing for good asks first.** `remit erase` and `remit trash empty` show what goes and wait for your yes. With `--force` they go on without the question. Erased mail never comes back.

## More commands

```bash
remit accounts                     # your mail accounts
remit sync start anna@example.com  # fetch the new mail of an account now
remit export                       # save a copy of all your mail
```

`remit help` lists every command, and `remit help inbox` explains one.

## Save and load your settings

On the machine of your own server, this saves your accounts, filters, labels and other settings in a file, without passwords:

```bash
remit config save remit.json
```

It needs no sign-in, and when something goes wrong it keeps the previous file. So it is also the one to run every night. Do several people use your server? Then add `--user` and the address that person signs in with, and save a file for each.

On another computer, write to a new file first. A failed night then leaves the previous file alone:

```bash
remit config export > new.json && mv new.json remit.json
```

A file from either command can be loaded again. The first line only checks it, and the second one loads it into a server that has no accounts yet:

```bash
remit config import --document remit.json
remit config import --document remit.json --mode apply
```

If there are settings already, add `--on-existing merge`. Then the file wins where both have something, and nothing is removed. An account that wasn't there yet asks for its password afterwards.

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

Some commands ask whether you are sure. A script can't answer, so there such a command stops and does nothing. Add `--force` to go on without the question:

```bash
remit trash empty --force
```

If other mail arrives in Trash just before that, nothing is erased and the command ends with an error. Run it again then.

`--json` prints what the server sent, for another program to read. A command that didn't do everything ends with an error, so a script can trust the exit code instead of reading the output. Is your mail server still reachable, for example?

```bash
remit accounts test-connection --account-id anna@example.com \
  --username anna@example.com --imap-host imap.example.com --imap-port 993 \
  --imap-tls=true --imap-start-tls=false ||
  echo "The connection test failed"
```

Without a password it tests the settings that are saved for the account. When a connection fails, the command prints the reason and ends with an error. It does the same when sending was tested and doesn't work.

Keep the token secret: whoever has it can read your mail and send mail as you.

With `--text-body`, writing a mail makes a draft and sends nothing. Sending is a second command, with the `outboxMessageId` that the first one prints:

```bash
remit write --to anna@example.com --subject "Report" --text-body "All done." --json
remit send <outboxMessageId>
```

It is safe to run `remit send` again: a mail that was sent doesn't go twice.

`remit edit <outboxMessageId> --account work@example.com --json` makes the draft go out from another account. Use the `outboxMessageId` that it prints from then on, because the old one stops working. `link` next to it opens the draft in the app.

## Sign out

```bash
remit logout
```

This ends your sign-in on the server too. Lost the computer, or want to end a script's token? Open **Settings → Connected apps** in the app and disconnect it there. It stops working at once.

---
title: Your first account
description: Make your Remit account, add your mail, and let the first sync run.
---

# Your first account

Open the address of your Remit. The first time, press **Create account** and fill in your name, your email address and a new password. That is your account for Remit itself. Your mail accounts go under it.

Remit then asks for the first of those. Press **Add your first account**. You add more later with **Add account** under **Settings** > **Accounts**.

## Connect without a password

You sign in on the page of Google or Microsoft, and come back to Remit. It works when the person who runs the server has set it up:

- **Google** brings your Gmail, your Google Calendar or both. [Gmail and Google Calendar](../../operations/google-sign-in/) has every step, and explains the warning that Google shows.
- **Microsoft** brings your mail from Outlook.com or Microsoft 365. For this, register an app in Microsoft Entra, with the redirect address below. Put its id and secret in `.env` as `MSOAUTH_CLIENT_ID` and `MSOAUTH_CLIENT_SECRET`, and run `remit restart`.

The redirect address for Microsoft has your own name in it:

```
https://mail.example.com/api/accounts/oauth/microsoft/callback
```

## Connect with a password

This works for every provider with IMAP, and for Gmail too.

1. Pick **Another mail account** and press **Continue**. On a server without Google sign-in, this choice is called **IMAP / SMTP**.
2. Fill in your email address and press **Continue**. Remit detects the mail servers of your provider. When it can't, it asks for them. The help pages of your provider have their names, under IMAP and SMTP.
3. Fill in your password and press **Test connection**. Gmail, iCloud, Yahoo, AOL and Fastmail want an app password here. That is a separate password that you make at the provider. For Gmail, first turn on [2-Step Verification](https://support.google.com/accounts/answer/185833) at Google.
4. When the test is good, press **Start syncing**.

## What happens next

The workers sync your mailbox: folders first, then message headers, then bodies into a local cache. A large mailbox takes a while to index; you can read and send before that finishes.

From then on the scheduler fetches every account on a timer, fifteen minutes by default, so mail arrives with no browser open. Loading the client or pressing sync fetches sooner. [Sync](../../architecture/sync/) explains the cadence and how to tune it.

## What Remit writes to your mailbox

Remit reads your mailbox to build its local copy. It writes only when you act: flag, move, delete, send, and the filing rules you create in Organize. Every one of those goes through the [mutation rules](../../architecture/mutations/): the server confirms the change before Remit treats it as done.

Your mailbox stays usable from every other client you have. Remit is one more client on the same IMAP account, and it re-syncs whatever the others change.

---
title: Your first account
description: Make your Remit account, add your mail, and let the first sync run.
---

# Your first account

Open the address of your Remit. The first time, press **Create account** and fill in your name, your email address and a new password. That is your account for Remit itself. Your mail accounts go under it.

Remit then asks for the first of those. Press **Add your first account**. You add more later with **Add account** under **Settings** > **Accounts**.

## Connect without a password

Pick **Google** or **Microsoft** and press **Continue**. Then press **Sign in with Google** or **Sign in with Microsoft**. You sign in on the page of that provider, and come back to Remit. You see a provider here when the person who runs the server has set it up:

- **Google** brings your Gmail, your Google Calendar or both. [Gmail and Google Calendar](../../operations/google-sign-in/) has every step, and explains the warning that Google shows.
- **Microsoft** brings your mail from Outlook.com or Microsoft 365. For this, register an app in Microsoft Entra, with the redirect address below. Put its id and secret in `.env` as `MSOAUTH_CLIENT_ID` and `MSOAUTH_CLIENT_SECRET`, and run `remit restart`.

The redirect address for Microsoft has your own name in it:

```
https://mail.example.com/api/accounts/oauth/microsoft/callback
```

## Connect with a password

This works for every provider with IMAP, and for Gmail too.

1. Pick **Another mail provider** and press **Continue**. On a server without Google and Microsoft, this step isn't there.
2. Fill in your email address and press **Continue**. Remit detects the mail servers of your provider. When it can't, you see **Confirm server settings**. Correct the names there and press **Continue**. The help pages of your provider have them, under IMAP and SMTP.
3. Fill in your password and press **Test connection**. Gmail, iCloud, Yahoo, AOL and Fastmail want an app password here. That is a separate password that you make at the provider. For Gmail, first turn on [2-Step Verification](https://support.google.com/accounts/answer/185833) at Google.
4. When the test is good, Remit adds the account and starts the sync by itself. Press **Go to inbox**. The sync goes on in the background.

## What happens next

The workers sync your mailbox: folders first, then message headers, then bodies into a local cache. A large mailbox takes a while to index; you can read and send before that finishes.

From then on the scheduler fetches every account on a timer, fifteen minutes by default, so mail arrives with no browser open. Loading the client or pressing sync fetches sooner. [Sync](../../architecture/sync/) explains the cadence and how to tune it.

## What Remit writes to your mailbox

Remit reads your mailbox to build its local copy. It writes there when you act: when you flag, move, delete or send mail, and when a rule of yours for a filter or a sender does it for you.

Remit also writes by itself in two cases:

- **It makes one empty folder** right after you connect the account. The folder is inside your inbox and has a name such as `abcdw_remit`. When you make labels, their folders go in there. If you delete it, Remit makes a new one.
- **It moves mail in and out of your spam folder.** Mail from a sender you know, or a newsletter you already get, can go from there to your inbox. Mail goes to the spam folder when your [classification service](../../security/) calls it spam, or the spam check that somebody set up on your server.

Every change goes through the [mutation rules](../../architecture/mutations/): the server confirms it before Remit treats it as done.

Your mailbox stays usable from every other client you have. Remit is one more client on the same IMAP account, and it re-syncs whatever the others change.

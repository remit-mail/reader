---
title: Your first account
description: Make your Remit account, add your mail, and let the first sync run.
---

# Your first account

Open the address of your Remit. The first time, press **Create account** and fill in your name, your email address and a new password. That is your account for Remit itself. Your mail accounts go under it.

Remit can ask whether it may make your email available offline. **Yes** keeps the mail that you read in this browser, so you can read it without a connection. You can change that later in **Settings › Advanced**.

Then press **Add your first account**. You add more later with **Add account** under **Settings › Accounts**.

## Sign in with Google or Microsoft

You see these only when the person who runs the server has set up [Google sign-in](../../operations/google-sign-in/) or [Microsoft sign-in](../../operations/microsoft-sign-in/).

1. Pick **Google** or **Microsoft** and press **Continue**.
2. Tick **Mail**, **Calendar** or both. Nothing is ticked yet.
3. Press **Sign in with Google** or **Sign in with Microsoft**. You sign in on the page of that provider, and come back to Remit.

## Sign in with a password

This works for every provider with IMAP.

1. Pick **Another mail provider** and press **Continue**. On a server without Google and Microsoft, this step isn't there.
2. Fill in your email address and press **Continue**.
3. When Remit can't find the mail servers of your provider, you see **Confirm server settings**. Fill in the names, the ports and the security for IMAP and SMTP, and press **Continue**. The help pages of your provider have them. Without SMTP you can read mail but not send it.
4. Fill in your password and press **Test connection**. Many providers want an app password here. That is a separate password that you make at the provider.
5. When the test is good, Remit adds the account and starts the sync by itself. Press **Go to inbox**.

## What happens next

The workers sync your mailbox: folders first, then message headers, then bodies into a local cache. A large mailbox takes a while to index; you can read and send before that finishes.

From then on the scheduler fetches every account on a timer, fifteen minutes by default, so mail arrives with no browser open. Loading the client or pressing sync fetches sooner. [Sync](../../architecture/sync/) explains the cadence and how to tune it.

## What Remit writes to your mailbox

Remit reads your mailbox to build its local copy. It writes there when you act: when you flag, move, delete or send mail, and when a rule of yours files it.

It also writes there by itself in two cases:

- **It makes one empty folder,** right after you connect the account. That folder has a name such as `abcdw_remit`, and the folders of your labels go in it.
- **It can move new mail in or out of your spam folder,** for example when you know the sender, or when your [classification service](../../security/) calls it spam.

Every change goes through the [mutation rules](../../architecture/mutations/): the server confirms it before Remit treats it as done.

Your mailbox stays usable from every other client you have. Remit is one more client on the same IMAP account, and it re-syncs whatever the others change.

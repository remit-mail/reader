---
title: Microsoft sign-in
description: Register your own app at Microsoft, so that people on your server can connect their Outlook mail and calendar.
---

# Microsoft sign-in

With this set up, people on your server can press "Sign in with Microsoft" to connect their Outlook mail, their Outlook calendar, or both. It works for personal accounts, such as Outlook.com and Hotmail, and for accounts of work or school. You need your own registration at Microsoft for it. That gives you an id and a secret for one app, here your Remit.

Without a registration nobody sees a Microsoft button. A password is no way around it: Microsoft wants this sign-in for IMAP, with [personal accounts](https://support.microsoft.com/en-us/office/pop-imap-and-smtp-settings-for-outlook-com-d088b986-291d-42b8-9564-9c414e2aa040) and with those of [work or school](https://learn.microsoft.com/en-us/exchange/clients-and-mobile-in-exchange-online/deprecation-of-basic-authentication-exchange-online).

> **Not proven yet:** nobody has tried this with a real Microsoft account. It has only run against a stand-in for Microsoft. The names on this page come from Microsoft's own help pages, so a button there can look a little different.

## Before you start

- **Your address starts with `https://`**, such as `https://mail.example.com`. Microsoft [refuses](https://learn.microsoft.com/en-us/entra/identity-platform/reply-url) plain `http://`.
- **Open Remit at exactly the address in `PUBLIC_ORIGIN`,** because the sign-in uses a cookie that works on that address only.
- **You have an Azure account.** A [free one](https://azure.microsoft.com/en-us/pricing/purchase-options/azure-account) is enough. Microsoft asks for a phone number and a bank card, to check who you are.
- **You can edit `.env` on the server.** The secret goes there and nowhere else: not in an issue, a log or a chat.

## Register Remit at Microsoft

1. **Start a registration.** Open the [Microsoft Entra admin center](https://entra.microsoft.com), go to **Entra ID → App registrations** and press **New registration**. Give a name. People see it when they sign in.
2. **Pick the account types.** Under **Supported account types**, pick **Any Entra ID Tenant + Personal Microsoft accounts**, and press **Register**. With **Multiple Entra ID tenants** only accounts of work or school can sign in. The other two don't work with Remit.
3. **Copy the id.** On the **Overview** page, copy the **Application (client) ID** into `.env`, as below.
4. **Add the redirect address.** Under **Authentication**, press **Add Redirect URI** and pick **Web**. Fill in this address with your own domain, and press **Configure**:

   ```
   https://mail.example.com/api/accounts/oauth/microsoft/callback
   ```

   It has to be your `PUBLIC_ORIGIN` followed by exactly this path.
5. **Make the secret.** Under **Certificates & secrets → Client secrets**, press **New client secret**. Pick when it ends, [24 months at most](https://learn.microsoft.com/en-us/entra/identity-platform/how-to-add-credentials), and press **Add**. Copy the **Value**, not the **Secret ID**, straight into `.env`. Microsoft shows it only this once.
6. **Put the end of the secret in your calendar.** On that day all Outlook mail and calendars on your server stop, until you make a new one. See "Your secret ends" further down.

You don't have to add permissions. Remit asks each person for what they pick.

## Put it in `.env`

Open `.env` in your install directory with an editor, and add:

```bash
MSOAUTH_CLIENT_ID=
MSOAUTH_CLIENT_SECRET=
```

People can then connect both their mail and their calendar. To offer only one of them, also add `MSOAUTH_SERVICES=Mail` or `MSOAUTH_SERVICES=Calendar`.

Then run:

```bash
remit restart
```

**Settings › Accounts › Add account** now offers Microsoft. `remit config` shows the settings with the secret hidden.

**No Microsoft in the list?** Check that the id and the secret are both filled in. Then run `remit logs backend` and look for `sign_in_client_unreadable`: that line says which setting is wrong.

**An error page at Microsoft?**

- `AADSTS50011`: the address in step 4 isn't exactly the same as yours.
- `AADSTS700016`: the id in `.env` isn't the one from step 3.
- `AADSTS50194`: the registration is only for your own organization. Pick the account types of step 2.

**Back in Remit, but it didn't work?** Look in `remit logs backend`:

- `OAuth code exchange failed`: the secret in `.env` is probably wrong, or it has ended.
- `a mail server refused the sign-in`: IMAP is probably off for this person. See below.

## What people have to switch on

**With a personal account,** other apps can't use IMAP [until the person allows it](https://support.microsoft.com/en-us/office/pop-imap-and-smtp-settings-for-outlook-com-d088b986-291d-42b8-9564-9c414e2aa040). At outlook.com, open **Settings → Mail → Forwarding and IMAP**, switch on **Let devices and apps use IMAP** and press **Save**. While it is off, a sign-in with mail stops with a message and connects nothing. A sign-in with only the calendar works.

**With an account of work or school,** an administrator there may have to do this:

- **Approve Remit.** People [usually can't allow](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/manage-app-consent-policies) an app to use their mail or calendar themselves. When a Global Administrator or Privileged Role Administrator signs in through your Remit, Microsoft [shows a box](https://learn.microsoft.com/en-us/entra/identity-platform/application-consent-experience) to allow it for the whole organization. They have to pick both mail and calendar in Remit, or only one is allowed. Or people send a request from Microsoft's page, if the organization [has that switched on](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/configure-admin-consent-workflow).
- **Switch IMAP on.** It is on by default, but an administrator [can switch it off](https://learn.microsoft.com/en-us/exchange/recipients-in-exchange-online/manage-user-mailboxes/managing-email-apps-for-user-mailboxes) for a mailbox.
- **Allow sending from other apps.** Microsoft calls this [Authenticated SMTP](https://learn.microsoft.com/en-us/exchange/clients-and-mobile-in-exchange-online/authenticated-client-smtp-submission), and it is off in every organization that uses Microsoft's security defaults. Without it people can read their mail, but what they send ends as "Not sent".

Microsoft shows your app as "Unverified". You don't have to change that.

## When changes at Microsoft arrive

New mail comes in as for every other account. For the calendar it depends on the TLS mode:

- **With `acme` or `tunnel`,** Microsoft can reach your server and tells it when something changed. The change then arrives by itself.
- **With `tailscale` or `internal`,** Microsoft can't reach it. Changes arrive when somebody opens or refreshes the calendar.
- **With `off`,** the address starts with `http://`, so Microsoft sign-in doesn't work.

Microsoft sends no reports about [calendars that others share](https://learn.microsoft.com/en-us/graph/outlook-get-shared-events-calendars). It can lose a report, and its reports stop when your server is off or out of reach for about an hour or longer. In all these cases a change arrives when somebody opens or refreshes the calendar. That also starts reports that stopped, but Remit waits until two hours after it last asked Microsoft for them.

Do you have a login page in front of Remit, such as Cloudflare Access? Let `/api/calendar-notifications/microsoft` through without it, because Microsoft can't log in there. When Microsoft couldn't reach your server, Remit asks again after a day.

What people change in Remit goes to Microsoft in every mode.

## What people can run into

- **A sent mail is in no Sent folder.** Microsoft files the copy of a sent mail, so Remit doesn't. An administrator [can switch those copies off](https://learn.microsoft.com/en-us/powershell/module/exchangepowershell/set-mailbox), with `MessageCopyForSMTPClientSubmissionEnabled`. The mail did go out.
- **A series can't get another time or repeat.** Remit refuses that when dates of the series were changed or deleted before, because Microsoft may undo those. People can still do it in Outlook.
- **Microsoft ends the sign-in.** That happens when the person takes the permission away, when an administrator ends it, or when it isn't used [for 90 days](https://learn.microsoft.com/en-us/entra/identity-platform/refresh-tokens). The account then asks to sign in again, and everything already in Remit stays. A mail in the outbox waits until the person sends it again.
- **Your secret ends,** or Microsoft refuses your registration for another reason. Only you can solve that. The log says `sign_in_client_refused`: look in `remit logs imap-worker smtp-worker`. Make a new secret as in step 5, put it in `.env` and run `remit restart`. Nobody has to sign in again. From then on, changes made at Microsoft arrive only when somebody opens or refreshes the calendar. The first time that happens two hours or more after the restart, they arrive by themselves again.
- **Somebody wants to take the permission back.** Removing the account in Remit changes nothing at Microsoft. People take Remit off the list on [Microsoft's page for personal accounts](https://account.microsoft.com/privacy/app-access), or in [My Apps](https://support.microsoft.com/en-us/accounts-billing/work-school/edit-or-revoke-application-permissions-in-the-my-apps-portal) for work or school.
- **You use another registration later.** Then everybody has to sign in again.

## Who else can read the mail

- **A classification service** gets the first 1,500 words of a mail. With a Microsoft sign-in, nobody is asked first. Pick one that doesn't train on your mail, or none.
- **An rspamd server** in `SPAM_PIPELINE` gets the full mail of every account, and nobody is asked. So use only one that you run yourself.

Events go to neither. [Security](../../security/) says what else leaves your server.

---
title: Google sign-in
description: Make your own client at Google, so that people on your server can connect their Google calendar and mail.
---

# Google sign-in

With this set up, people on your server can press "Sign in with Google" to connect their Google calendar, their Gmail, or both. You need your own client at Google for it. That is an id and a secret that Google gives to one app, here your Remit.

Without a client nobody sees a Google button. Gmail with an app password keeps working either way.

> **Not proven yet:** nobody has tried this with a real Google account. It has only run against a stand-in for Google. The names on this page come from Google's own help pages, so a button in Google's console can look a little different.

## Before you start

- **Your address starts with `https://`** and has a public domain name, such as `https://mail.example.com`. Google [refuses](https://support.google.com/cloud/answer/15549257) plain `http://`, a bare IP address and a made-up ending such as `.lan`.
- **The app and its API are on one address.** A normal install has that. Open Remit at exactly the address in `PUBLIC_ORIGIN`, because the sign-in uses a cookie that works on that address only.
- **You can edit `.env` on the server.** The secret goes there and nowhere else: not in an issue, a log or a chat.

## Who will sign in?

Google calls this the audience.

| Who | Audience at Google | Good to know |
|---|---|---|
| People with any Google account | External | Each person clicks through a warning. At most 100 people, unless Google verifies your app. |
| Only you, with one Google account | [Personal mode](https://support.google.com/cloud/answer/15544987) | No warning. Only the account that made the client can sign in, and you can't change this later. |
| Only people in your Google Workspace organization | Internal | No warning and no limit. The project has to belong to the organization, and its administrator may have to allow mail. |

The steps below are for External. For Personal mode, see "Only you" further down. For Internal, pick **Internal** in step 2 and skip step 5.

## Make the client at Google

1. **Make a project.** Open the [Google Cloud console](https://console.cloud.google.com/) and create a project. Open the [API library](https://console.cloud.google.com/apis/library), search for **Google Calendar API** and press **Enable**. Mail needs no API.
2. **Fill in the app.** Open the [Google Auth Platform](https://console.cloud.google.com/auth/overview) and press **Get started**. Give a name without "Google" or "Gmail" in it, a support address and a contact address. Under **Audience**, pick **External**. Agree to Google's user data policy at the end, and press **Create**.
3. **Add your domain.** Under **Branding**, add your domain to **Authorized domains**, such as `example.com`.
4. **Add the permissions.** Under **Data Access**, press **Add or remove scopes**. Paste these under **Manually add scopes**, press **Update**, and then **Save** if you see it:

   ```
   openid
   https://www.googleapis.com/auth/userinfo.email
   https://www.googleapis.com/auth/calendar.calendarlist.readonly
   https://www.googleapis.com/auth/calendar.events
   ```

   To offer mail as well, add this one:

   ```
   https://mail.google.com/
   ```

5. **Publish the app.** Under **Audience**, press **Publish app**, so that the status is **In production**. While it says **Testing**, only people on a list can sign in, and [each sign-in ends after seven days](https://support.google.com/cloud/answer/15549945).
6. **Make the client.** Under **Clients**, press **Create client** and pick **Web application**. Under **Authorized redirect URIs**, press **Add URI** and fill in this address with your own domain:

   ```
   https://mail.example.com/api/accounts/oauth/google/callback
   ```

   It has to be your `PUBLIC_ORIGIN` followed by exactly this path. Google can take [five minutes to a few hours](https://support.google.com/cloud/answer/15549257) to use it. Leave **Use this client for an AI-powered agent** unticked, and press **Create**.
7. **Copy the id and the secret** straight into `.env`, as below. Google shows the secret only this once.

### Only you

Do this instead of the steps above:

1. Open Google's [Personal mode page](https://console.cloud.google.com/auth/overview/personal) with the Google account that you want to connect.
2. Pick **Web application**, and fill in the redirect address from step 6.
3. Agree to the terms and press **Continue**. Leave the box for an AI-powered agent unticked. Copy the id and the secret straight into `.env`, as below.
4. Open the [API library](https://console.cloud.google.com/apis/library), pick the project that Google made for this (`personal-mode-app`, unless you see another one), search for **Google Calendar API** and press **Enable**.

## Put it in `.env`

Open `.env` in your install directory with an editor, and add:

```bash
GOOGLE_OAUTH_CLIENT_ID=
GOOGLE_OAUTH_CLIENT_SECRET=
GOOGLE_OAUTH_SERVICES=Calendar
```

`GOOGLE_OAUTH_SERVICES` is what people can connect: `Calendar`, or `Calendar,Mail`.

Then run:

```bash
remit restart
```

**Settings → Add account** now offers Google. `remit config` shows the settings with the secret hidden.

**No Google in the list?** Check that the id and the secret are both filled in. Then run `remit logs backend` and look for `sign_in_client_unreadable`: that line says what is wrong with `GOOGLE_OAUTH_SERVICES`.

**An error page at Google?**

- `redirect_uri_mismatch`: the address in step 6 isn't exactly the same as yours.
- `client_user_mismatch` or `org_internal`: your client isn't for this Google account. See "Who will sign in?".

**Back in Remit, but it didn't work?** Look in `remit logs backend` for `OAuth code exchange failed`. The secret in `.env` is then probably wrong.

## Calendar only, or mail too

- **Calendar only** is the lighter choice. A new Google password doesn't end such a sign-in.
- **With mail,** Google puts your app in its strictest group, because mail takes the permission to read, send and delete everything in the mailbox. Google has no smaller one for IMAP and SMTP.

You don't have to ask Google to verify your app. Without that, [100 people in total](https://support.google.com/cloud/answer/15549945) can sign in over the whole life of the project. If you do want it, a calendar-only app needs no security assessment. An app with mail needs [one every year](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification).

## When changes at Google arrive

- **With the TLS mode `acme` or `tunnel`,** Google can reach your server and tells it when a calendar changed. The change then arrives by itself.
- **With `tailscale` or `internal`,** Google can't reach it. Changes arrive when somebody opens or refreshes the calendar.
- **With `off`,** the address starts with `http://`, so Google sign-in doesn't work.

Google loses a few of these calls. It also stops after a month at most in a calendar where nothing changes and that nobody opens, and it sends none for some calendars, such as public holidays. A change there arrives when somebody opens or refreshes the calendar.

Do you have a login page in front of Remit, such as Cloudflare Access? Let `/api/calendar-notifications/google` through without it, because Google can't log in there.

What people change in Remit goes to Google in every mode.

## What people can run into

- **Both sides changed the same thing in an event,** such as its time. Remit shows both versions and asks which one to keep. When each side changed something else, both changes stay.
- **A change can't go on by itself.** Remit also asks when Google refuses a change, when the event was deleted at Google, and when it can't tell if a change arrived. It sends nothing again until the person has answered.
- **Somebody answers an invitation.** The answer goes to Google, and Google tells the organizer. When Google doesn't have the invitation, Remit says so. Accepting it again puts the event in one of Remit's own calendars.
- **Somebody already has Gmail here with an app password.** When they sign in with Google for mail, the same account goes on with the sign-in. Its mail stays and doesn't come in twice, and Remit forgets the app password. If the mail server refuses the new sign-in, the app password keeps working.
- **Google ends the sign-in.** That happens when the person takes the permission away or doesn't use it for six months, and with mail also after a new Google password. The account then asks to sign in again, and everything already in Remit stays. Calendar changes wait and go out after the new sign-in. A mail in the outbox waits until the person sends it again. Mail with an app password just goes on.
- **Google refuses your client,** for example because it was deleted or its secret is wrong. Only you can solve that. The log says `sign_in_client_refused`: look in `remit logs imap-worker smtp-worker`. Put the right id and secret in `.env` and run `remit restart`. With the same client nobody has to sign in again, but Remit can ask about a calendar change that didn't get through.
- **Somebody disconnects Google or removes the account.** In the settings of an account that has its mail with an app password, **Stop using it** takes only the calendars out of Remit. Any other Google account is removed as a whole. Nothing changes at Google. When calendar changes may not have reached Google yet, Remit asks first, because those get lost. One that was already on its way can still arrive. To take the permission back as well, people use [Google's page with linked apps](https://myaccount.google.com/connections).
- **You use another client later.** Then everybody has to sign in again.
- **You make a new secret for the same client,** with **Add secret** at Google. Put it in `.env`, run `remit restart`, and then disable the old one at Google. Nobody has to sign in again. For up to four weeks, changes made at Google can arrive only when somebody opens or refreshes the calendar.

## Who else can read the mail

- **A classification service** gets the first 1,500 words of a mail. Mail from a Google sign-in goes there only after its person said yes to that service. Pick one that doesn't train on your mail, or none.
- **An rspamd server** in `SPAM_PIPELINE` gets the full mail of every account, and nobody is asked. So use only one that you run yourself.

Events go to neither. [Security](../../security/) says what else leaves your server.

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
2. **Fill in the app.** Open the [Google Auth Platform](https://console.developers.google.com/auth/overview) and press **Get started**. Give a name without "Google" or "Gmail" in it, a support address and a contact address. Under **Audience**, pick **External**.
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
6. **Make the client.** Under **Clients**, press **Create client** and pick **Web application**. Under **Authorized redirect URIs**, fill in this address with your own domain:

   ```
   https://mail.example.com/api/accounts/oauth/google/callback
   ```

   It has to be your `PUBLIC_ORIGIN` followed by exactly this path. Google can take [five minutes to a few hours](https://support.google.com/cloud/answer/15549257) to use it.
7. **Copy the id and the secret** straight into `.env`, as below. Google shows the secret only this once.

### Only you

Do this instead of the steps above:

1. Open Google's [Personal mode page](https://console.cloud.google.com/auth/overview/personal) with the Google account that you want to connect.
2. Pick **Web application**, and fill in the redirect address from step 6.
3. Press **Continue**, and copy the id and the secret straight into `.env`, as below.
4. Open the [API library](https://console.cloud.google.com/apis/library), pick the same project, search for **Google Calendar API** and press **Enable**.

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

**An error page at Google?** With `redirect_uri_mismatch`, the address in step 6 isn't exactly the same as yours.

## Calendar only, or mail too

- **Calendar only** is the lighter choice. A new Google password doesn't end such a sign-in.
- **With mail,** Google puts your app in its strictest group, because mail takes the permission to read, send and delete everything in the mailbox. Google has no smaller one for IMAP and SMTP.

You don't have to ask Google to verify your app. Without that, [100 people in total](https://support.google.com/cloud/answer/15549945) can sign in over the whole life of the project. If you do want it, a calendar-only app needs no security assessment. An app with mail needs [one every year](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification).

## When changes at Google arrive

- **With the TLS mode `acme` or `tunnel`,** Google can reach your server and tells it when a calendar changed. The change arrives by itself.
- **With `tailscale` or `internal`,** Google can't reach it. Changes arrive when somebody opens or refreshes the calendar.
- **With `off`,** the address starts with `http://`, so Google sign-in doesn't work.

What people change in Remit goes to Google in every mode.

## What people can run into

- **Both sides changed an event.** Remit shows both versions and asks which one to keep. It also asks when it can't tell if a change arrived at Google, and doesn't send it again by itself.
- **Google ends the sign-in.** That happens when the person takes the permission away or doesn't use it for six months, and with mail also after a new Google password. The account then asks to sign in again. Everything already in Remit stays, and changes wait until then.
- **Somebody disconnects Google or removes the account.** Their calendars leave Remit, and nothing changes at Google. When changes haven't reached Google yet, Remit asks first, because those get lost. To take the permission back as well, they use [Google's page with connected apps](https://myaccount.google.com/connections).
- **You use another client later.** Then everybody has to sign in again.

## Who else can read the mail

- **A classification service** gets the first 1,500 words of a mail. Mail from a Google sign-in goes there only after its person said yes to that service. Pick one that doesn't train on your mail, or none.
- **An rspamd server** in `SPAM_PIPELINE` gets the full mail of every account, and nobody is asked. So use only one that you run yourself.

Events go to neither. [Security](../../security/) says what else leaves your server.

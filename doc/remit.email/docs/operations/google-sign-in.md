---
title: Gmail and Google Calendar
description: Let people on your server sign in with Google, from Google's console to the first mail and events in Remit.
---

# Gmail and Google calendars on your own server

At the end of this page, people on your server press "Sign in with Google" and use their Gmail, their Google Calendar or both in Remit.

Google wants to know every app that asks for such a sign-in. So you register your own Remit with Google once. Google then gives you an id and a secret, and you put those on your server. Google asks [no money](https://developers.google.com/workspace/calendar/api/guides/quota) for this.

Do you only want Gmail, without the calendar? An app password is less work, and you can skip this page. [Your first account](../../getting-started/first-account/) has the steps.

## Before you start

- **Your address starts with `https://`** and has a public domain name, such as `https://mail.example.com`. Google [refuses](https://support.google.com/cloud/answer/15549257) plain `http://`, a bare IP address and a made-up ending such as `.lan`. [Remit on your own domain](../../getting-started/own-domain/) gets you there.
- **Your server is up to date.** Run `remit update` on it if you installed Remit a while ago.
- **You can edit files on the server** as its administrator.

## Who will sign in?

Google calls this the audience.

| Who | Audience at Google | Good to know |
|---|---|---|
| You and other people, with any Google account | External | Each person clicks through a warning. At most 100 people, unless Google verifies your app. |
| Only you, with one Google account | [Personal mode](https://support.google.com/cloud/answer/15544987) | No warning. Only the account that made the client can sign in, and you can't change this later. |
| Only people in your Google Workspace organization | Internal | No warning and no limit. The project has to belong to the organization, and its administrator may have to allow mail. |

The steps below are for External. For Personal mode, see "Only you" further down. For Internal, pick **Internal** in step 3 and skip step 6.

## Register your own server with Google

The links open the right page of Google's console. The names of the buttons come from Google's help pages, so one can look a little different on your screen.

1. **Make a project.** Open [New project](https://console.cloud.google.com/projectcreate), give it a name such as `Remit`, and press **Create**. Then pick this project at the top of the page. Check in every next step that it is still the one at the top.
2. **Turn on the calendar.** Open the [Google Calendar API](https://console.cloud.google.com/apis/library/calendar-json.googleapis.com) and press **Enable**. Mail needs nothing here.
3. **Describe your app.** Open the [Google Auth Platform](https://console.cloud.google.com/auth/overview) and press **Get started**.
   - As the app name, fill in `Remit` or another name without "Google" or "Gmail" in it.
   - As the support email, pick your own address.
   - As the audience, pick **External**.
   - As the contact address, fill in your own address again.
   - Agree to Google's user data policy and press **Create**.
4. **Add your domain.** Open [Branding](https://console.cloud.google.com/auth/branding). Under **Authorized domains**, add your domain without the first word, such as `example.com`, and save.
5. **Add the permissions.** Open [Data Access](https://console.cloud.google.com/auth/scopes) and press **Add or remove scopes**. Paste these lines under **Manually add scopes**:

   ```
   openid
   https://www.googleapis.com/auth/userinfo.email
   https://www.googleapis.com/auth/calendar.calendarlist.readonly
   https://www.googleapis.com/auth/calendar.events
   https://mail.google.com/
   ```

   The last line is for mail. Leave it out if you only want calendars. Press **Update**, and then **Save** if you see it. Google can ask for a reason and a video. It needs those only to verify an app, so leave them empty.
6. **Publish the app.** Open [Audience](https://console.cloud.google.com/auth/audience), press **Publish app** and confirm. The status is then **In production**. Don't skip this step. While the status is **Testing**, Google stops everyone who isn't on a list of test users, and [ends each sign-in after seven days](https://support.google.com/cloud/answer/15549945). Publishing puts your app in no store or list. If Google says that your app needs verification, go on: [an app for fewer than 100 people works without it](https://support.google.com/cloud/answer/13464323).
7. **Make the client.** Open [Clients](https://console.cloud.google.com/auth/clients), press **Create client** and pick **Web application**. Under **Authorized redirect URIs**, press **Add URI** and fill in this address with your own name in it:

   ```
   https://mail.example.com/api/accounts/oauth/google/callback
   ```

   It is the address where you open Remit, followed by exactly this path. Leave the box for an AI-powered agent empty, and press **Create**.
8. **Copy the client id and the client secret.** Google shows the secret only this once, so leave the window open until both are on your server.

### Only you

For Personal mode, do this instead of the steps above:

1. Open Google's [Personal mode page](https://console.cloud.google.com/auth/overview/personal) with the Google account that you want to connect.
2. Pick **Web application**, and fill in the redirect address from step 7.
3. Agree to the terms and press **Continue**. Leave the box for an AI-powered agent empty. Leave the window with the id and the secret open until both are on your server.
4. Open the [Google Calendar API](https://console.cloud.google.com/apis/library/calendar-json.googleapis.com), pick the project that Google made for this at the top (`personal-mode-app`, unless you see another one), and press **Enable**.

## Put the id and the secret on your server

They go in the file `.env` in the folder where Remit is installed. `remit status` shows that folder after `Directory:`. If you followed the page about your own domain, open the file with:

```bash
nano /root/reader/.env
```

Add these two lines at the end, with the id and the secret after the `=`. The id ends in `.apps.googleusercontent.com`.

```bash
GOOGLE_OAUTH_CLIENT_ID=
GOOGLE_OAUTH_CLIENT_SECRET=
```

Did you leave out the permission for mail in step 5? Then add this line too, and people can connect only their calendar:

```bash
GOOGLE_OAUTH_SERVICES=Calendar
```

Save the file and apply it:

```bash
remit restart
```

Keep the secret on the server and out of chats and issues. `remit config` shows your settings with the secret hidden.

## Connect your account

1. Open Remit at the address that you gave the installer, because the sign-in works at that address only. Go to **Settings** > **Accounts** and press **Add account**.
2. Pick **Google** and press **Continue**. If your server has only the calendar, the choice is called **Google Calendar**.
3. Tick what you want to use, and press **Sign in with Google**.
4. Choose your account at Google.
5. Google warns you with **Google hasn't verified this app**. That is normal here: the app is your own Remit, and nobody asked Google to check it. Press **Advanced**, and then **Go to … (unsafe)**, with the name of your app or your domain on the dots.
6. Google shows what Remit asks for. Tick every box and go on. A box without a tick is something that Remit then can't show.
7. You come back to Remit, in your calendar. If you chose only mail, you come back to your inbox. The newest mail comes in first.

Everybody on your server connects their own account in this way. Tell them about the warning first. They are right to stop at it when they don't know who runs the server.

## When it doesn't work

Some answers send you to `remit logs`. Ctrl+C ends it.

| What you see | What to do |
|---|---|
| Remit doesn't offer Google | Check that the id and the secret are both in `.env`, and run `remit restart`. Open Remit again, and then look in `remit logs backend` for `sign_in_client_unreadable`. That line says what is wrong. `The id is not a Google client ID` often means that the id and the secret are swapped. |
| Google stops you on its own page, and you never come back to Remit | The app is probably not published. Do step 6, and connect again. |
| `redirect_uri_mismatch` at Google | The address in step 7 isn't exactly yours. After a change, Google can take [five minutes to a few hours](https://support.google.com/cloud/answer/15549257) to use it. |
| `client_user_mismatch` or `org_internal` at Google | Your client isn't for this Google account. See "Who will sign in?". |
| "Google didn't share your mail" or "your calendar" | A box had no tick. Sign in again and tick every box. |
| "Signing in with Google didn't work" and `exchange_failed` | The secret in `.env` is probably wrong. `remit logs backend` then has `OAuth code exchange failed`. |

## Calendar only, or mail too

- **Calendar only** is the lighter choice. A new Google password doesn't end such a sign-in.
- **With mail,** Remit gets the permission to read, send and delete everything in the mailbox. Google has no smaller one for mail programs.

Google counts the people who click through the warning, up to [100 in total](https://support.google.com/cloud/answer/15549945) over the whole life of the project.

## When changes at Google arrive

- **With a public address or a tunnel,** Google tells your server when a calendar changed, and the change arrives by itself.
- **On a private network,** such as with the TLS mode `tailscale` or `internal`, Google can't reach your server. Changes arrive when somebody opens or refreshes the calendar.

Google sends no reports for some calendars, such as public holidays. A change there arrives when somebody opens or refreshes the calendar.

Do you have a login page in front of Remit, such as Cloudflare Access? Let `/api/calendar-notifications/google` through without it, because Google can't log in there.

What people change in Remit goes to Google in every mode.

## Later

- **Somebody already has Gmail here with an app password.** When they sign in with Google for mail, the same account goes on with the sign-in. Its mail stays and doesn't come in twice, and Remit forgets the app password. If the mail server refuses the new sign-in, the app password keeps working.
- **Google ends the sign-in.** That happens when the person takes the permission away or doesn't use it for six months, and with mail also after a new Google password. The account then asks to sign in again, and everything already in Remit stays. A mail in the outbox waits until the person sends it again.
- **Google refuses your client,** for example because it was deleted. The log says `sign_in_client_refused`: look in `remit logs imap-worker smtp-worker`. Put the right id and secret in `.env` and run `remit restart`. With the same client nobody has to sign in again.
- **Somebody wants to take the permission back.** When they remove the account in Remit, Google still keeps the permission. They take Remit off the list on [Google's page with linked apps](https://myaccount.google.com/connections).
- **You move Remit to another address.** Add the new redirect address to the client at Google, and the new domain under **Authorized domains**.
- **You use another client.** Then everybody has to sign in again.
- **You make a new secret for the same client,** with **Add secret** at Google. Put it in `.env`, run `remit restart`, and then disable the old one at Google. Nobody has to sign in again.

## Who else can read the mail

- **A classification service** gets the first 1,500 words of a mail. Mail from a Google sign-in goes there only after its person said yes to that service. Pick one that doesn't train on your mail, or none.
- **An rspamd server** in `SPAM_PIPELINE` gets the full mail of every account, and nobody is asked. So use only one that you run yourself.

Events go to neither. [Security](../../security/) says what else leaves your server.

---
title: Install
description: One command on a Linux box with a container engine.
---

# Install

You need a Linux box (amd64) with [Docker](https://docs.docker.com/engine/install/) 25 or newer, or Podman 5.8.2 or newer, and the Compose v2 plugin, version 2.30 or newer.

You also need an address for it: a name, such as `mail.example.com`, and not an IP address. Every device that you read mail on has to find the box under that name. A DNS record at your domain does that, or your router. On a computer, a line in the hosts file works too, but a phone has no such file. Without a name you can only use `--tls-mode off`, which is explained below.

## Run the installer

Put your own address in the first line, and run both lines as root:

```bash
REMIT_ORIGIN="https://<the address you will load the app from>"
curl -fsSL https://raw.githubusercontent.com/remit-mail/reader/main/install.sh \
  | bash -s -- --origin "$REMIT_ORIGIN"
```

The installer checks the host before it changes anything. The checks cover the container engine, the Compose version, amd64, and free ports. Then it downloads the compose stack into `./reader`, generates your secrets into `./reader/.env` with mode 600, and brings everything up. It takes no input while it runs. It is done when it says `reader is up.`

It also says when your address doesn't lead to this box. Solve that first, or nothing loads there.

Every auth and CORS origin derives from `--origin`, so a wrong origin surfaces later as a failed sign-in. Pasted unedited, the installer refuses the placeholder.

`--dry-run` runs the host checks, writes the config and validates the compose file without pulling an image or starting anything. `--help` lists every flag.

## TLS

`--tls-mode` picks how Caddy serves the app:

| mode | what it does |
|---|---|
| `internal` (default) | HTTPS with Caddy's own CA. No external dependency; browsers warn until you trust the root certificate. |
| `off` | Plain HTTP, and the address starts with `http://`. An IP address works too. Reach it over a private network: a tailnet, a VPN, an SSH tunnel. |
| `tailscale` | A real certificate through the local `tailscaled`, for this box's tailnet name. |
| `acme` | Public Let's Encrypt. Needs public DNS and ports 80/443 reachable. |
| `tunnel` | TLS at Cloudflare's edge, over a connection the box opens outbound. No public IP needed. |

A browser can install Remit as an app, and keep the mail you read for when there is no connection. It does both only over HTTPS with a certificate it trusts. So not with `off`, and with `internal` only on a device that trusts the root certificate.

[Google sign-in](../../operations/google-sign-in/) needs a public domain name and HTTPS. An assistant such as claude.ai has to reach your address from the internet, so it needs `acme` or `tunnel`.

The [README of the deployment](https://github.com/remit-mail/reader/blob/main/deploy/vps/README.md#tls) sets up each mode step by step.

## Trust the certificate

Only with `internal`. Do this once on every device that you read mail on:

1. Open your address with `/tls-root-ca.crt` behind it, such as `https://mail.example.com/tls-root-ca.crt`. The browser warns, because it doesn't trust the certificate yet. Go on anyway. You get the file `reader-root.crt`. On the box itself, `remit cert` writes the same file.
2. Add that file to what the device trusts:

   | Device | Where |
   |---|---|
   | Mac | Open the file in Keychain Access. Then open the certificate, and under **Trust** pick **Always Trust**. |
   | Windows | Open the file and press **Install Certificate**. Put it in **Trusted Root Certification Authorities**. |
   | Linux, Chrome | Open `chrome://certificate-manager`. Under **Local certificates**, open **Installed by you** and press **Import** next to **Trusted Certificates**. |
   | Firefox | In the settings, search for **Certificates** and press **View Certificates**. Import it under **Authorities**, for websites. |
   | iPhone, iPad | Install the profile in **Settings**. Then turn the certificate on in **General › About › [Certificate Trust Settings](https://support.apple.com/en-us/102390)**. |
   | Android | In the settings, search for **CA certificate** and pick the file. |

3. Close the browser and open your address again. It worked when Remit asks whether it may make your email available offline, right after you sign in. That the warning stays away is no proof: a browser also remembers that you went on anyway.

A program in a terminal, such as the [command line](../command-line/) or Claude Code, uses what the computer trusts. On Linux that isn't what the browser trusts: `remit login --help` has the steps.

## After the install

1. Open your address and press **Create account**. That is your account for Remit itself.
2. [Add your mailbox](../first-account/).
3. Close sign-up, on the box:

   ```bash
   remit sign-up off
   ```

   Until then, everybody who can open your address can make an account. When others in your house want one, let them do that first.
4. Press **Install app** in the menu on the left, if you want Remit in a window of its own. On an iPhone or iPad, tap **Share** in Safari and choose **Add to Home Screen**.

**Settings › Advanced** can offer an update right after the install, to the version you already have. You don't have to install it.

Then, if you want:

- [Google sign-in](../../operations/google-sign-in/) for Gmail and Google Calendar.
- [Microsoft sign-in](../../operations/microsoft-sign-in/) for Outlook mail and calendar.
- [An assistant](../../operations/mcp/) such as Claude, that works with your mail.
- [A backup](../../operations/backup/) every night.

## Back up the key

The installer writes `FAKE_KMS_DATAKEY` into `./reader/.env`: the key that encrypts every stored mailbox credential. No other copy exists. Back it up. Lose it and you re-enter each account's credentials.

Re-running the installer is safe: it keeps an existing `.env` and never regenerates a secret that already has a value.

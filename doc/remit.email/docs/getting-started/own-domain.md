---
title: Your own domain
description: From a domain name you own to a Remit sign-in page that opens everywhere.
---

# Remit on your own domain

This page takes you from a domain name you own to the sign-in page of your own Remit, at an address such as `https://mail.example.com`. That address opens on your phone and on any computer.

There are two ways. Pick one:

- **A Cloudflare tunnel** is the recommended way, because you open no port at home. A small program on your server connects to Cloudflare, and Cloudflare sends your visitors through that connection. It works behind any router. Cloudflare decrypts the traffic on its way, so it is able to read what goes between your browser and your server.
- **A public address with Let's Encrypt** lets browsers connect straight to your server. For that, ports 80 and 443 have to be open to the internet.

## What you need

- **A domain name**, such as `example.com`.
- **A Linux computer that stays on**, at home or rented, with an Intel or AMD processor, 2 cores and 4 GB of memory. A Raspberry Pi doesn't work, because Remit has no version for ARM.
- **Administrator rights on that computer**, in a terminal. The commands here are for Ubuntu and Debian.

Choose the name now. This page uses `mail.example.com`, so fill in your own name wherever you see it. Take one that your domain doesn't use yet. If your domain already gets mail, `mail` is often taken, and `remit.example.com` is a good choice.

## With a tunnel

### 1. Bring your domain to Cloudflare

Is your domain at Cloudflare already? Go on with step 2.

1. Make a free account at [Cloudflare](https://dash.cloudflare.com/sign-up).
2. Open **Domains** and press **Onboard a domain**. Fill in your domain, such as `example.com`, and choose the free plan.
3. Compare the DNS records that Cloudflare found with the ones at your current provider, and add what is missing. If your domain gets mail, check the `MX` and `TXT` records first, because your mail needs them.
4. Sign in at the company where you bought the domain. If DNSSEC is on there, turn it off. Then replace the nameservers with the two that Cloudflare shows you.
5. Wait until Cloudflare shows the domain as **Active** under **Domains**. This takes up to 24 hours.

### 2. Make the tunnel

1. Open **Networking** > **Tunnels** at Cloudflare and press **Create Tunnel**. Give it a name, such as `remit`, and press **Create Tunnel** again.
2. Cloudflare now shows an install command and waits. Skip that screen, because Remit brings this program itself. Open **Networking** > **Tunnels** again and click your new tunnel.
3. On the **Routes** tab, press **Add route** and pick **Published application**. Fill in `mail` as the subdomain and pick your domain. The subdomain has to be one word: the free certificate covers `mail.example.com` and leaves out `mail.home.example.com`.
4. Fill in exactly this as the **Service URL**, and press **Add route**:

   ```
   http://caddy:80
   ```

   `caddy` is the part of Remit that receives visitors. Cloudflare makes the DNS record for your address by itself.
5. On the **Overview** tab, copy the **Tunnel token**. It is a long text that starts with `eyJ`. Keep it secret, like a password.

### 3. Install on the server

Open a terminal on the server and become administrator:

```bash
sudo -i
```

If the server has no Docker yet, install it with Docker's own script:

```bash
apt-get update && apt-get install -y curl openssl nano
curl -fsSL https://get.docker.com | sh
```

Docker also has [longer steps for each Linux](https://docs.docker.com/engine/install/), and recommends those for production.

Put the token in a file. This opens an empty one:

```bash
nano tunnel.token
```

Paste the token. Save with Ctrl+O and Enter, and close with Ctrl+X.

Then install Remit, with your own address after `--origin`:

```bash
curl -fsSL https://raw.githubusercontent.com/remit-mail/reader/main/install.sh \
  | bash -s -- \
      --tls-mode tunnel \
      --origin https://mail.example.com \
      --tunnel-token-file ./tunnel.token
```

The installer asks nothing. It is done when it says `reader is up.` The token is now in Remit's own settings, so remove the file:

```bash
rm tunnel.token
```

Check the connection with `remit status`. These two lines say that it works:

```
Tunnel:    agent connected to the edge
Serving:   HTTP 200, over the public path through the edge
```

Go on with "Make your account" below.

## With a public address

This way needs a public IP address that stays the same. A rented server has one. If your provider at home gives you none, take the tunnel.

1. **Point the name at your server.** At the company that manages the DNS of your domain, add an `A` record for `mail` with the public IP address. At home that is the address of your internet connection, which your router shows. If Cloudflare manages your DNS, set the record to **DNS only**.
2. **Open ports 80 and 443.** At home, forward both ports in your router to the server. On a rented server, open them in the provider's firewall if it has one.
3. **Install Docker** as in step 3 of the tunnel, if the server has none. Become administrator first with `sudo -i`.
4. **Install Remit**, with your own address after `--origin`:

   ```bash
   curl -fsSL https://raw.githubusercontent.com/remit-mail/reader/main/install.sh \
     | bash -s -- \
         --tls-mode acme \
         --origin https://mail.example.com
   ```

It is done when it says `reader is up.` Remit gets the certificate from Let's Encrypt by itself, and renews it.

At home, the installer and `remit status` say that the address belongs to another machine. That machine is your router, so this is as it has to be.

## Make your account

Do this right away. Until you close sign-up, anyone who finds the address can make an account on your server.

1. Open `https://mail.example.com` in your browser. You see the sign-in page of Remit.
2. Press **Create account**. Fill in your name, your email address and a new, strong password, and press **Create account** under them. You open Remit with this password. It has nothing to do with the password of your mailbox.
3. Close sign-up, in the terminal on the server:

   ```bash
   remit sign-up off
   ```

To let somebody else in later, run `remit sign-up on`. Turn it off again when they have their account.

## Save the key

Remit encrypts the passwords of your mail accounts with one key. Show it with:

```bash
grep ^FAKE_KMS_DATAKEY= reader/.env
```

Save that whole line in your password manager. The key is real, whatever its name says, and no other copy exists. If you lose it, you have to enter the password of every mail account again.

Now [add your mail](../first-account/).

Remit can offer an update right after the install. Install it, and Remit is on a numbered version from then on. [Updating](../updating/) explains how.

## When it doesn't work

Start with `remit status`. `remit logs` shows more, and Ctrl+C ends it.

| What you see | What to do |
|---|---|
| `no connection to the edge`, or error 1033 from Cloudflare | Run `remit logs tunnel`. If it says `Provided Tunnel token is not valid`, copy the token again, put it in `tunnel.token` and run the installer again. |
| Error 502 from Cloudflare | The tunnel works, but its Service URL is wrong. Change it to `http://caddy:80`. |
| The browser can't find the address | The domain isn't **Active** at Cloudflare yet, or the name in the route or the DNS record is different from yours. |
| The page opens, but signing in fails with `Invalid origin` | You opened Remit at another address than the one after `--origin`. Run the installer again with the right one. |
| A certificate error, with Let's Encrypt | Run `remit logs caddy`. It says why there is no certificate. Check ports 80 and 443, and the DNS record. |
| It opens on mobile data, but not at home, with Let's Encrypt | Your router doesn't let you open your own public address from inside. Look for "NAT loopback" in its settings, or take the tunnel. |

## You already have Remit, or want another address

Run the installer again with the options on this page. Do it in the directory where you ran it the first time, because it looks for the folder `reader` there. Your accounts, mail and keys stay. Everybody signs in again at the new address.

For another address on the same tunnel, first add a route for the new name at Cloudflare. You can then leave out `--tunnel-token-file`. If people sign in with Google or Microsoft on your server, add the new address there too. [The page about Google](../../operations/google-sign-in/) says where.

To use your mail in claude.ai or another MCP client through the tunnel, set Cloudflare up as [the page about the connector](../../operations/mcp/) says.

---
title: MCP connector
description: Let an MCP client such as claude.ai, Claude Code or Le Chat read your mail.
---

# MCP connector

The connector lets an MCP client read your mail on your own instance. Any client that supports OAuth dynamic client registration can connect. claude.ai and Claude Code are set up below, and other clients follow the same steps. You allow a client in your browser, and it gets a token that works on the connector and nowhere else. A browser that is signed in to the app sees the question at once. Any other browser asks for your email and password first.

The connector runs in its own container and answers on your instance's own address, such as `https://mail.example.com/mcp`. It is on in a new install. On a server that was installed before that, it stays as it was: off until you turn it on.

## Turn it on or off

```bash
remit mcp enable
```

This generates `MCP_AUTH_SECRET`, adds `mcp` to `COMPOSE_PROFILES` and restarts. To turn it off:

```bash
remit mcp disable
```

The container goes. Client registrations and tokens stay in the database, so turning it back on at the same address restores existing connections.

**Settings → Connected apps** in the app shows what is connected. You can disconnect each one there.

A hosted client such as claude.ai or Le Chat connects from its vendor's servers, so for a hosted client the address must be reachable from the internet, with a certificate that is trusted there. The `internal` and `off` modes don't give that.

A client on your own computer, such as Claude Code, does work with `internal`. That computer first has to trust the certificate of your server, also when your browser already does. [`remit login --help`](../../getting-started/command-line/) has the steps.

## On an address of its own

The connector can answer on another host, which can be on a different domain. Then nothing of it answers on the instance's address, except the document that says where it is. Your sign-in to the app doesn't reach that address, so the connector asks for your email and password there.

1. Point the DNS of that host at the box the way the instance's own name points there. Under `--tls-mode tunnel`, add it as a second public hostname on the same tunnel, routed to `http://caddy:80`.
2. Run:

   ```bash
   remit mcp enable https://mcp.example.com
   ```

   This also sets `MCP_PUBLIC_ORIGIN`. Caddy gets a certificate for the new name in the `acme` and `internal` modes. Under `tunnel` the certificate stays at Cloudflare.

The address must be `https://` in every mode except `off`. A connection belongs to the address it was made at, so after a change of address every client has to connect again. `remit mcp enable` without an address moves the connector to the instance's own.

In the steps below, use that host instead of `mail.example.com`.

## claude.ai

1. Open **Settings → Connectors → Add custom connector**.
2. Enter the URL `https://mail.example.com/mcp`. Leave the OAuth client fields empty: claude.ai registers itself.
3. Connect. A remit page opens. Allow the access it asks for.

## Claude Code, with a browser

```bash
claude mcp add --transport http remit https://mail.example.com/mcp
```

Then run `claude mcp login remit`, or run `/mcp` inside Claude Code and pick `remit`. A browser opens with the question. Allow the access. Claude Code keeps the token and refreshes it.

## Claude Code, headless

On a machine with no browser, use the device code flow:

```bash
remit mcp login
```

It prints a short code and a URL. Open the URL on any device, enter the code, and approve it. The command then prints a `claude mcp add --header` line carrying the token. Run that line on the headless machine.

## Other MCP clients

Add the URL `https://mail.example.com/mcp` as a custom connector and leave any OAuth client ID and secret empty. The client registers itself, then opens the remit page where you allow it. A client's redirect URI must use `https`, a private-use scheme such as `cursor://`, or `http` on `localhost`, `127.0.0.1` or `[::1]`.

## Cloudflare settings

Cloudflare sits between the client and the connector when the host is proxied through it, and always under `--tls-mode tunnel`. Its defaults break the OAuth flow and the MCP transport in several ways. For a connector on an address of its own, set these for that hostname. On the instance's own address, set them for the paths `/mcp`, `/mcp/*`, `/auth/*` and `/.well-known/oauth-*`, and leave the rest of the app as it is.

| Setting | Value | Why |
|---|---|---|
| Caching | A Cache Rule that bypasses the cache | The metadata documents, tokens and tool results are per-request. A cached answer hands one client another client's response. |
| Bot Fight Mode, Super Bot Fight Mode, challenges | Off, or a WAF skip rule | A hosted client calls from its vendor's servers and Claude Code calls from a terminal. Neither can solve a challenge page. |
| Cloudflare Access | No Access application | Access answers with its own login page. The connector does its own sign-in with OAuth, which a client cannot complete behind Access. |
| WAF | No managed or custom rule that blocks `POST` with a JSON body | Every MCP request is a JSON `POST` to `/mcp`, and registration and token exchange are `POST`s too. |
| Request and response headers | No Transform Rule that removes `Authorization` or `WWW-Authenticate` | `Authorization` carries the token. `WWW-Authenticate` on a 401 tells the client where to sign in. |
| Buffering | No Worker or rule that buffers the response, and no response compression rewrite on `text/event-stream` | The MCP transport may stream its answer as server-sent events. A buffered stream reaches the client only when it ends. |

Caddy replaces any `X-Remit-Client-IP` a client sends with the address Cloudflare reports in `Cf-Connecting-Ip`. The sign-in rate limit then counts each client on its own address.

<p align="center"><a href="https://field.vn"><img src="https://raw.githubusercontent.com/lmkhang10/cloudflare-tunnel/main/assets/logo.png" width="96" height="96" alt="Field Tech Vietnam logo"></a></p>

# Cloudflare Tunnel Kit

Expose local projects through Cloudflare Tunnel from a menu bar app, a browser dashboard, or the terminal. Tunnels run in a background service, so they keep running after you close the terminal.

Built and maintained by [Field Tech Vietnam](https://field.vn).

![Cloudflare Tunnel Kit dashboard](https://raw.githubusercontent.com/lmkhang10/cloudflare-tunnel/main/images/demo.png)

## Features

- **Quick Tunnel**: a temporary `trycloudflare.com` URL, no account needed.
- **Custom domain**: your own hostname, with the tunnel, DNS route, and connector set up for you.
- **Menu bar app** for macOS that you can keep in the Dock, with start/stop controls, copy URL, and notifications.
- **Multiple Cloudflare accounts**: each project uses its own account.
- **Runs in the background**: tunnels can start at login, restart after a crash, and come back after an update.
- **Safe by default**: every change is reviewed before it runs, existing DNS records are never replaced without asking, and the UI only listens on `127.0.0.1`.
- **Real health**: each connector gets its own cloudflared metrics port, so the dashboard shows whether it is actually connected to Cloudflare, and the background service restarts connectors that hang or lose their connection.
- **Works with dev servers**: set the Host header, the local TLS server name, or allow `myapp.test` / `host.docker.internal` origins (Vite, Valet, Herd, Docker).
- **Share privately**: limit a Quick Tunnel to listed emails or `*@company.com` with a one-time PIN (cloudflared 2026.9.2+).
- **Offline page and traffic numbers** for custom domains: your own "back soon" page instead of a Cloudflare error while the tunnel is down, and requests, errors and data per hostname from Cloudflare's analytics.
- **Scriptable CLI**: `cftunnel list`, `cftunnel url` (with a QR code for phones), `cftunnel logs -f`; commands find the project from the current folder.

## Requirements

- Node.js 20 or newer
- [`cloudflared`](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) (`brew install cloudflared` on macOS)

## Install

```bash
npm install --global cloudflare-tunnel-kit
```

This adds two commands, `cftunnel` and `cf-tunnel`.

## Quick start

```bash
cftunnel
```

Then choose how to open it:

```text
1. Open the app (menu bar icon + window)
2. Open the dashboard in your browser
3. Use the terminal wizard
```

In the app, click **New tunnel** and pick **Quick Tunnel** or **Custom domain**. Your local app must be running at the URL you enter.

The first time you choose the app, it downloads its runtime (about 100 MB). On macOS it also creates `~/Applications/Cloudflare Tunnel Kit.app`. Open it once, then right-click its Dock icon and choose **Options → Keep in Dock**.

## Cloudflare accounts

Custom domains need a Cloudflare account. Open **Settings → Accounts** to connect one, or use the CLI:

```bash
cftunnel account import --all      # copy existing ~/.cloudflared/cert.pem* files
cftunnel account login --label work
cftunnel account list
```

Signing in never replaces `~/.cloudflared/cert.pem`. When you create a tunnel, choose the account that manages the hostname's domain.

## Protect a custom domain with Cloudflare Access

A custom domain is public by default. Cloudflare Access puts a login in front of it; the [Zero Trust Free plan](https://www.cloudflare.com/plans/zero-trust-services/) covers up to 50 users.

1. In Zero Trust, choose a team name and the Free plan once, and turn on **One-time PIN** under **Settings → Authentication**.
2. [Create an API token](https://dash.cloudflare.com/profile/api-tokens) with the account permissions **Access: Apps and Policies → Edit** and **Access: Service Tokens → Edit**. The token inside `cert.pem` only covers tunnels and DNS.
3. Save it for the account. It is read from the terminal, checked with Cloudflare, and kept in an owner-only file; `CLOUDFLARE_API_TOKEN` takes precedence when set.

```bash
cftunnel account token set work
cftunnel access protect myapp --allow-email "alice@example.com,*@company.com"
cftunnel access status myapp
cftunnel access off myapp
```

CI jobs and other machines skip the login page with a service token, sent as the `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers:

```bash
cftunnel access token create github-actions        # prints the secret once; it is never saved
cftunnel access protect myapp --allow-token <TOKEN_ID>
cftunnel access tokens                             # ids, expiry, and which projects allow each one
cftunnel access token rotate <TOKEN_ID>            # the old secret stops working at once
cftunnel access token revoke <TOKEN_ID>            # removes it from projects first
```

In the dashboard, **Edit** on a custom-domain project sets the allowed emails and ticks service tokens, and **Settings → Accounts → Service tokens** lists and revokes them. Creating and rotating tokens stay in the terminal so their secrets never pass through the local web service. cftunnel only edits Access applications it created (named `cftunnel: <hostname>`); it moves protection when the hostname changes and removes it when the project is deleted.

## SSH, RDP and other TCP services

A custom domain can carry a TCP service instead of a website, without Spectrum (which the Free plan does not include). Create it with an `ssh://`, `rdp://`, `smb://` or `tcp://HOST:PORT` local URL, and protect it with Access so only you can connect:

```bash
cftunnel create --url ssh://127.0.0.1:22 --name box --hostname ssh.example.com
cftunnel access protect box --allow-email you@example.com
```

On the computer you connect from (it needs `cloudflared` and this CLI):

```bash
cftunnel connect ssh.example.com --port 2222    # then: ssh -p 2222 you@127.0.0.1
cftunnel connect ssh.example.com --ssh-config   # or add a ProxyCommand entry and run plain `ssh ssh.example.com`
```

A browser window opens for the Access login. Scripts can use a service token instead by setting `TUNNEL_SERVICE_TOKEN_ID` and `TUNNEL_SERVICE_TOKEN_SECRET`. `cftunnel url PROJECT` prints the connect command for a TCP project.

## Check everything with doctor

`cftunnel doctor --deep` asks Cloudflare whether what this app set up still matches, and prints a fix for each problem. It only reads; nothing is changed. Pass a project to check just that one, and `--json` for scripts (the exit code is 1 when a check fails). The dashboard's **Check Cloudflare** button runs the same checks.

| Per account | Per custom-domain project |
| --- | --- |
| Certificate still signs in | Tunnel still exists; stale connections or a connector with no connection |
| API token works for Access, alerts and offline pages when they are in use | DNS record is a proxied CNAME to this tunnel; hostnames Universal SSL does not cover |
| Telegram alert still exists and its last delivery | Local app (HTTP or TCP) answers |
| Service tokens in use that expired, expire within 30 days, or were deleted | Access app still exists and One-time PIN is on for email rules |
| | Offline page route still exists and still runs the offline Worker; the no-cache rule still exists and still bypasses the cache |
| | Network routes and WARP Split Tunnels |

## Reach a whole private network with WARP

A custom-domain tunnel can also carry a private network, so your laptop or phone reaches home or office IPs (a NAS, a router, a database) as if it were on the LAN. Devices sign in with the Cloudflare One (WARP) client to the account's Zero Trust organization, which is free for up to 50 users.

```bash
cftunnel network add myproject 192.168.1.0/24     # --vnet NAME if the same range exists in several places
cftunnel network list myproject
cftunnel network remove myproject 192.168.1.0/24
```

Only private ranges are accepted unless you pass `--allow-public`; loopback and link-local ranges are refused. Two things to set in the Zero Trust dashboard:

- WARP leaves 10/8, 172.16/12, 192.168/16 and 100.64/10 out of the tunnel by default. Remove your range from **Split Tunnels** in the device profile, or switch it to Include mode with only your range.
- Every enrolled device can reach the route. Add a Gateway network policy if only some people should.

Deleting the project also deletes its routes.

## An offline page when the tunnel is down

When a custom domain's tunnel or app is down, visitors normally get a Cloudflare error page (1033 or 502). `cftunnel offline on` replaces it with your own page. It runs as a small [Cloudflare Worker](https://developers.cloudflare.com/workers/) in front of the hostname, so it also works while this computer is asleep or switched off.

The Worker passes every request through to the tunnel unchanged. Only when Cloudflare answers 502, 504 or 530 (the tunnel has no connector, or cloudflared cannot reach the app) does it answer instead: an HTML page for browsers (it reloads itself every 30 seconds), a short text body for API clients, both with status 503 and `Retry-After`.

1. Add to the account's API token the account permission **Workers Scripts → Edit** and the zone permissions **Workers Routes → Edit** and **Zone → Read**, then save it with `cftunnel account token set`.
2. Turn it on, optionally with your own text:

```bash
cftunnel offline on myapp --title "Back soon" --message "We are deploying. Try again in a few minutes."
cftunnel offline status myapp
cftunnel offline off myapp
```

The dashboard's **Edit** drawer has the same switch and text. cftunnel creates one Worker (`cftunnel-offline-<hostname>`) and one route (`<hostname>/*`) per project, moves them when the hostname changes, and deletes them with the project. It never takes over a route that already exists for the hostname.

**Free plan limit:** every request to the hostname runs through the Worker, and Workers Free allows 100,000 requests a day per account. Past that, Cloudflare shows error 1027 until midnight UTC, unless you set the route to **Fail open** in the Cloudflare dashboard (Workers Routes), which then skips the Worker instead. Leave the offline page off for busy hostnames.

## Turn off Cloudflare's cache while developing

Cloudflare caches static files such as CSS, JS and images, so a change you just made may not show up on the custom domain. `cftunnel cache on` adds one [Cache Rule](https://developers.cloudflare.com/cache/how-to/cache-rules/) that bypasses the cache for the project's hostname only, then purges what Cloudflare already cached for it.

```bash
cftunnel cache on myapp          # --no-purge skips clearing what is already cached
cftunnel cache status myapp
cftunnel cache off myapp         # cache the hostname normally again
```

The token needs the zone permissions **Cache Rules → Edit** and **Zone → Read**; **Cache Purge → Purge** is optional and only used to clear old files. The rule is added after the zone's existing Cache Rules, which are never changed or replaced. It is named `cftunnel: no cache for <hostname>`, follows the hostname when you change it, and is removed with the project. Free zones allow 10 Cache Rules in total. Browsers keep their own copies, so a hard reload may still be needed. The dashboard's **Edit** drawer has the same switch.

## Traffic numbers

`cftunnel stats myapp` shows the last 24 hours for a custom domain, as Cloudflare saw it: requests, visits, data served, responses by status class with the error rate, the most common error codes, and requests per hour. `--hours 1` to `24` changes the window, and `--json` prints everything. In the dashboard, open a project's **Details** and choose **Show traffic (24h)**.

The numbers come from the [GraphQL Analytics API](https://developers.cloudflare.com/analytics/graphql-api/) (`httpRequestsAdaptiveGroups`, available on the Free plan). The token needs the zone permissions **Zone → Read** and **Analytics → Read**. A rise in 502 or 530 usually means the app or the tunnel was down; 503 also counts views of the offline page.

## Tunnel health alerts in Telegram

The background service already restarts connectors that crash or lose Cloudflare, but it cannot warn you when the computer itself is asleep or offline. Cloudflare can: its Tunnel Health Alert (free on every Zero Trust plan) reports Healthy, Degraded, Down and Inactive changes for every tunnel in the account, and cftunnel points it at a Telegram bot.

1. In Telegram, open **@BotFather**, send `/newbot`, and copy the bot token. Send the new bot any message (or add it to a group and post there).
2. Make sure the account's API token has the account permission **Notifications → Edit** (add it to the token from step 2 above, or create one with only this permission), then save it with `cftunnel account token set`.
3. Turn alerts on:

```bash
cftunnel alerts telegram            # asks for the bot token, finds the chat, sends a test message
cftunnel alerts status              # asks Cloudflare when it last delivered
cftunnel alerts off
```

Setup first sends a test through the exact URL Cloudflare will use and creates nothing in Cloudflare if Telegram refuses it. The bot token is part of that webhook URL: it is stored by Cloudflare as a webhook destination and never saved on this computer. **Settings → Accounts** shows whether alerts are on, checks delivery, and turns them off.

## Commands

| Command | What it does |
|---|---|
| `cftunnel` | Choose the app, the browser dashboard, or the terminal wizard |
| `cftunnel ui` | Open the dashboard |
| `cftunnel tray` | Start the menu bar app |
| `cftunnel daemon start\|stop\|restart\|status` | Manage the background service |
| `cftunnel autostart enable\|disable\|status` | Start the service at login (macOS) |
| `cftunnel list [--json]` | Saved projects with status and public URL |
| `cftunnel start\|stop\|restart\|status [PROJECT]` | Control a saved project. `PROJECT` is an id, an id prefix, a name, or a folder; inside a project folder you can leave it out |
| `cftunnel url [PROJECT] [--qr]` | Print the public URL, or a QR code to open it on a phone |
| `cftunnel logs [PROJECT] [-f]` | Connector log, kept across restarts |
| `cftunnel edit [PROJECT] --url URL` | Change a project; also takes the origin options below |
| `cftunnel delete [PROJECT] [--local-only]` | Delete a project (custom domains also lose their tunnel and DNS record unless `--local-only`) |
| `cftunnel diag [PROJECT]` | Save a cloudflared diagnostics zip from the running connector |
| `cftunnel cleanup [PROJECT]` | Remove stale Cloudflare connections of a custom-domain tunnel |
| `cftunnel retry [PROJECT] --replace-dns` | Run the full setup again; `--replace-dns` points a hostname that already has a DNS record at this tunnel |
| `cftunnel account ...` | Manage Cloudflare accounts; `account token set` saves the API token that Access, alerts, the offline page and stats need |
| `cftunnel access protect\|off\|status [PROJECT]` | Put a custom domain behind Cloudflare Access (email PIN or service tokens) |
| `cftunnel access tokens` / `access token create\|rotate\|revoke` | Manage service tokens for CI and other machines |
| `cftunnel network list\|add\|remove [PROJECT] [CIDR]` | Send a private network through a custom-domain tunnel for WARP clients |
| `cftunnel connect HOSTNAME [--port N]` | Reach a TCP custom domain (SSH, RDP, databases) on a local port; `--ssh-config` prints an `~/.ssh/config` entry |
| `cftunnel offline on\|off\|status [PROJECT]` | Show your own page instead of a Cloudflare error while a custom domain is down |
| `cftunnel cache on\|off\|status [PROJECT]` | Stop Cloudflare caching a custom domain while you develop |
| `cftunnel stats [PROJECT] [--hours N]` | Requests, visits, errors and data for a custom domain over the last 1 to 24 hours |
| `cftunnel alerts telegram\|status\|off` | Cloudflare sends tunnel health changes to Telegram, even when this computer is off |
| `cftunnel settings get\|set KEY VALUE` | Read or change settings |
| `cftunnel update [--check]` | Check for or install a new version |
| `cftunnel doctor [PROJECT] [--deep]` | Check Node.js, cloudflared and accounts; `--deep` also checks Cloudflare (see below) |
| `cftunnel dns check --project <id>` | Check that this computer resolves a custom domain |
| `cftunnel dns flush` | Clear the DNS cache (macOS asks for your password) |

Run `cftunnel help` for every option.

### Dev servers, HTTPS and private sharing

`quick`, `create` and `edit` accept origin options (the dashboard has them under **Advanced**):

```bash
# Vite / Next.js reject unknown Host headers
cftunnel quick --url http://127.0.0.1:5173 --host-header localhost
# Laravel Valet / Herd site with a local certificate
cftunnel quick --url https://shop.test --allow-private-network --tls-name shop.test
# Only these people can open the URL (one-time PIN by email, cloudflared 2026.9.2+)
cftunnel quick --url http://127.0.0.1:8000 --allow-email "alice@example.com,*@company.com"
```

Quick Tunnels allow up to 200 requests in flight, do not support Server-Sent Events, and get a new URL on every start. Use a custom domain for webhooks that need a stable URL. A custom domain is public unless you protect it with [Cloudflare Access](#protect-a-custom-domain-with-cloudflare-access).

## Troubleshooting

| Message | Fix |
|---|---|
| The local service refused the connection | Start your local app at the URL shown on the project, then click **Start**. |
| A newly assigned Quick Tunnel URL does not resolve | Wait a moment and try the URL again. If it still fails, restart the Quick Tunnel to request a new URL. |
| The hostname already has a DNS record | Click **Replace DNS record** if the old record can go, or use another hostname. |
| Cloudflare account not connected / login expired | **Settings → Accounts → Add account** or **Sign in again**. |
| Public DNS resolves the hostname but this computer does not | Your computer or network DNS may have cached an earlier answer. Click **Clear DNS cache** on the project, then check again in a few minutes. Restart the browser if it still fails there. |
| Launch at login points to a missing node | You switched Node versions; click **Repair** in Settings or run `cftunnel autostart enable`. |

`cftunnel daemon status` shows where the logs are kept. `cftunnel logs PROJECT` prints a project's connector log, and `cftunnel diag PROJECT` collects a diagnostics zip to attach to a bug report.

## Privacy and security

- The dashboard and API only listen on `127.0.0.1` and reject requests for other hosts.
- Certificates and the optional Access API token are stored per account with owner-only permissions; secrets are redacted from logs. Service token secrets are printed once and never stored.
- If the system cannot resolve a custom hostname, the diagnostic may query Cloudflare or Google Public DNS for that hostname. The optional daily update check contacts npm and GitHub. No telemetry is sent.

## Development

```bash
npm install
npm test
node dist/cli/main.js          # run the local build
```

Publish with `make publish` after bumping the version in `package.json`.

## Built by Field Tech

<a href="https://field.vn"><img src="https://raw.githubusercontent.com/lmkhang10/cloudflare-tunnel/main/assets/logo.png" width="48" height="48" alt="Field Tech Vietnam" align="left"></a>

[**Field Tech Vietnam**](https://field.vn) builds web platforms and business systems to Japanese quality standards.

Need a web product, an internal system, or a team that ships carefully? Visit **[field.vn](https://field.vn)**.

<br clear="left">

## License

MIT. See [LICENSE](LICENSE).

<p align="center"><a href="https://field.vn"><img src="https://raw.githubusercontent.com/lmkhang10/cloudflare-tunnel/main/assets/logo.png" width="96" height="96" alt="Field Tech Vietnam logo"></a></p>

# Cloudflare Tool Kit

Cloudflare for your own projects, from a menu bar app, a browser dashboard or the terminal. **Cloudflare Tunnel is the main feature**: expose a local app on a temporary URL or your own domain, kept running by a background service. Around it, the kit manages the Cloudflare features those apps need: Access logins, WAF presets, caching, offline pages, traffic numbers, alerts and private networks over WARP.

Built and maintained by [Field Tech Vietnam](https://field.vn).

![Cloudflare Tool Kit dashboard](https://raw.githubusercontent.com/lmkhang10/cloudflare-tunnel/main/images/demo.png)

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
- **Cloudflare Access** for custom domains: an email PIN login in front of the hostname, and service tokens for CI and other machines.
- **SSH, RDP and other TCP services** over a custom domain, reached with `cftk connect`.
- **Private networks over WARP**: route a home or office range (a NAS, a router, a database) through a tunnel.
- **WAF presets** for custom domains: block vulnerability scanners, allow only some countries, and limit login attempts, within the Free plan's rule limits.
- **Offline page, no-cache switch and traffic numbers** for custom domains: your own "back soon" page instead of a Cloudflare error while the tunnel is down, a switch that stops Cloudflare caching a hostname while you develop, and requests, errors and data per hostname from Cloudflare's analytics.
- **Health alerts in Telegram** from Cloudflare itself, so they arrive even when this computer is asleep or off.
- **Doctor with one-click repairs**: checks this computer and what was set up in Cloudflare, and the dashboard fixes most problems it finds with one button.
- **Dashboard and menu bar in five languages**: English, Tiếng Việt, 简体中文, 한국어 and 日本語. **Settings → General → Language** picks one; Auto follows the browser or system language.
- **Scriptable CLI**: `cftk list`, `cftk url` (with a QR code for phones), `cftk logs -f`; commands find the project from the current folder.

## Renamed from Cloudflare Tunnel Kit

Until 0.3.x this was **Cloudflare Tunnel Kit** (`cloudflare-tunnel-kit` on npm). It now covers more of Cloudflare than tunnels, so 0.4.0 is **Cloudflare Tool Kit** (`cloudflare-tool-kit`), and the command is **`cftk`**. To switch:

```bash
npm uninstall --global cloudflare-tunnel-kit
npm install --global cloudflare-tool-kit
cftk daemon restart
```

- `cftunnel` and `cf-tunnel` still work as other names for `cftk`, so scripts keep running.
- Your projects, accounts and tokens carry over: the first run after the background service stops moves the data folder to `cloudflare-tool-kit` and leaves a link at the old path.
- `CLOUDFLARE_TUNNEL_KIT_DATA_DIR` and `CLOUDFLARE_TUNNEL_KIT_UI_PORT` still work; the new names are `CLOUDFLARE_TOOL_KIT_*`.
- Launch at login is pointed at the new install the next time the service starts. `cftk tray` builds `Cloudflare Tool Kit.app` and removes the old app; keep the new one in the Dock.
- If the app reports `Cannot find module '…/dist/desktop/main.js'` or asks for a repair, it still points to a package or Node version that was removed. Rebuild it (your projects and tokens stay):

  ```bash
  npm install --global cloudflare-tool-kit@latest && cftk tray --yes && cftk daemon restart
  ```

- Rules, Workers and routes the kit created in Cloudflare keep their `cftunnel:` names, so it still recognizes them.
- If you stay on `cloudflare-tunnel-kit` for now, nothing breaks: each release is also published under that name, so the update check keeps working, and `cftk doctor` (and the dashboard's checks) show how to switch. The old name will stop getting releases later.

## Requirements

- Node.js 20 or newer
- [`cloudflared`](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) (`brew install cloudflared` on macOS)

## Install

```bash
npm install --global cloudflare-tool-kit
```

This adds the command `cftk`, plus `cftunnel` and `cf-tunnel` as other names for it.

## Quick start

```bash
cftk
```

Then choose how to open it:

```text
1. Open the app (menu bar icon + window)
2. Open the dashboard in your browser
3. Use the terminal wizard
```

In the app, click **New tunnel** and pick **Quick Tunnel** or **Custom domain**. Your local app must be running at the URL you enter.

The first time you choose the app, it downloads its runtime (about 100 MB). On macOS it also creates `~/Applications/Cloudflare Tool Kit.app`. Open it once, then right-click its Dock icon and choose **Options → Keep in Dock**.

## Cloudflare accounts

Custom domains need a Cloudflare account. Open **Settings → Accounts** to connect one, or use the CLI:

```bash
cftk account import --all      # copy existing ~/.cloudflared/cert.pem* files
cftk account login --label work
cftk account list
```

Signing in never replaces `~/.cloudflared/cert.pem`. When you create a tunnel, choose the account that manages the hostname's domain. Commands that take an account accept its id, its label, or the first few characters of its id.

### The API token

Tunnels and DNS only need the certificate from `cftk account login`. The features below also need an [API token](https://dash.cloudflare.com/profile/api-tokens), because the certificate's own token cannot manage Access, Workers, Cache Rules, analytics or notifications. Create one **Custom token** per account with the permissions of the features you use:

| Feature | Account permissions | Zone permissions |
| --- | --- | --- |
| [Cloudflare Access](#protect-a-custom-domain-with-cloudflare-access) | Access: Apps and Policies → Edit, Access: Service Tokens → Edit | |
| [Telegram alerts](#tunnel-health-alerts-in-telegram) | Notifications → Edit | |
| [Offline page](#an-offline-page-when-the-tunnel-is-down) | Workers Scripts → Edit | Workers Routes → Edit, Zone → Read |
| [No cache](#turn-off-cloudflares-cache-while-developing) | | Cache Rules → Edit, Zone → Read, Cache Purge → Purge (optional) |
| [WAF protection](#block-scanners-countries-and-login-attempts) | | Zone WAF → Edit, Zone → Read |
| [Traffic numbers](#traffic-numbers) | | Analytics → Read, Zone → Read |
| [Hostname routes](#by-name-instead-of-ip) | Cloudflare Tunnel → Edit, Zero Trust → Read (optional: checks the WARP settings) | |

Under **Zone Resources**, include the zones of your custom domains (or all zones). Then save the token:

```bash
cftk account token set work      # asks for the token without showing it, then checks each feature
cftk account token status work   # ✓ or ✗ for each feature
cftk account token clear work
```

The token is read from the terminal, never from the dashboard, and kept in an owner-only file next to the account's certificate. `CLOUDFLARE_API_TOKEN` takes precedence when set. `token status` only reads from Cloudflare, so a token that can read but not edit something still shows ✓ there; the first change you make tells you which permission is missing.

## Protect a custom domain with Cloudflare Access

A custom domain is public by default. Cloudflare Access puts a login in front of it; the [Zero Trust Free plan](https://www.cloudflare.com/plans/zero-trust-services/) covers up to 50 users.

1. In Zero Trust, choose a team name and the Free plan once, and turn on **One-time PIN** under **Settings → Authentication**.
2. Give the account's [API token](#the-api-token) the account permissions **Access: Apps and Policies → Edit** and **Access: Service Tokens → Edit**, and save it.

```bash
cftk account token set work
cftk access protect myapp --allow-email "alice@example.com,*@company.com"
cftk access status myapp
cftk access off myapp
```

CI jobs and other machines skip the login page with a service token, sent as the `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers:

```bash
cftk access token create github-actions        # prints the secret once; it is never saved
cftk access protect myapp --allow-token <TOKEN_ID>
cftk access tokens                             # ids, expiry, and which projects allow each one
cftk access token rotate <TOKEN_ID>            # the old secret stops working at once
cftk access token revoke <TOKEN_ID>            # removes it from projects first
```

In the dashboard, **Edit** on a custom-domain project sets the allowed emails and ticks service tokens, and **Settings → Accounts → Service tokens** lists and revokes them. Creating and rotating tokens stay in the terminal so their secrets never pass through the local web service. cftk only edits Access applications it created (named `cftunnel: <hostname>`); it moves protection when the hostname changes and removes it when the project is deleted.

## SSH, RDP and other TCP services

A custom domain can carry a TCP service instead of a website, without Spectrum (which the Free plan does not include). Create it with an `ssh://`, `rdp://`, `smb://` or `tcp://HOST:PORT` local URL, and protect it with Access so only you can connect:

```bash
cftk create --url ssh://127.0.0.1:22 --name box --hostname ssh.example.com
cftk access protect box --allow-email you@example.com
```

On the computer you connect from (it needs `cloudflared` and this CLI):

```bash
cftk connect ssh.example.com --port 2222    # then: ssh -p 2222 you@127.0.0.1
cftk connect ssh.example.com --ssh-config   # or add a ProxyCommand entry and run plain `ssh ssh.example.com`
```

A browser window opens for the Access login. Scripts can use a service token instead by setting `TUNNEL_SERVICE_TOKEN_ID` and `TUNNEL_SERVICE_TOKEN_SECRET`. `cftk url PROJECT` prints the connect command for a TCP project.

## Check everything with doctor

`cftk doctor` checks this computer: Node.js, cloudflared, accounts and launch at login. `cftk doctor --deep` also asks Cloudflare whether what this app set up still matches, and prints a fix for each problem. It only reads; nothing is changed. Pass a project to check just that one, and `--json` for scripts (the exit code is 1 when a check fails). When the background service runs, doctor asks it which tunnels are running, so a tunnel it runs is never reported as stale.

In the dashboard, **Run checks** and **Check Cloudflare** run the same checks, and a problem that can be repaired gets a button next to it:

| Problem | Button | Asks first |
| --- | --- | --- |
| The tunnel was deleted in Cloudflare | Create it again | Yes |
| Stopped here, but Cloudflare lists connections | Clean up connections | Yes |
| Running here, but Cloudflare sees no connection | Restart connector | |
| No DNS record for the hostname | Create the record | Yes |
| The hostname points somewhere else | Point it at this tunnel | Yes, and shows the current record |
| The Access app was deleted | Protect it again | |
| The offline page route was deleted | Turn it on again | |
| The no-cache rule was deleted or edited | Add the rule again / Repair the rule | |
| A WAF rule was deleted or edited | Add the rules again / Repair the rules | Only when edited |

Each button runs the same action as the matching command, then checks Cloudflare again. Problems that need a decision, such as a hostname Universal SSL does not cover, keep a written fix instead.

| Per account | Per custom-domain project |
| --- | --- |
| Certificate still signs in | Tunnel still exists; stale connections or a connector with no connection |
| API token works for each feature in use (Access, alerts, offline page, no cache, WAF, traffic) | DNS record is a proxied CNAME to this tunnel; hostnames Universal SSL does not cover |
| Telegram alert still exists and its last delivery | Local app (HTTP or TCP) answers |
| Service tokens in use that expired, expire within 30 days, or were deleted | Access app still exists and One-time PIN is on for email rules |
| | Offline page route still exists and still runs the offline Worker; the no-cache rule still exists and still bypasses the cache; the WAF rules still exist and match |
| | Network routes and WARP Split Tunnels |

## Reach a whole private network with WARP

A custom-domain tunnel can also carry a private network, so your laptop or phone reaches home or office IPs (a NAS, a router, a database) as if it were on the LAN. Devices sign in with the Cloudflare One (WARP) client to the account's Zero Trust organization, which is free for up to 50 users.

```bash
cftk network add myproject 192.168.1.0/24     # --vnet NAME if the same range exists in several places
cftk network list myproject
cftk network remove myproject 192.168.1.0/24
```

Only private ranges are accepted unless you pass `--allow-public`; loopback and link-local ranges are refused. Adding and removing routes needs cloudflared 2026.10 or later, since Cloudflare retired the route endpoints older versions use on 2026-10-05 (`cftk doctor` warns about an older one). Two things to set in the Zero Trust dashboard:

- WARP leaves 10/8, 172.16/12, 192.168/16 and 100.64/10 out of the tunnel by default. Remove your range from **Split Tunnels** in the device profile, or switch it to Include mode with only your range.
- Every enrolled device can reach the route. Add a Gateway network policy if only some people should.

### By name instead of IP

A route can also carry one private name, so devices open `nas.office.example` instead of an IP. cloudflared on this computer looks the name up, so it must resolve here (your LAN's DNS, or `/etc/hosts`):

```bash
cftk network add myproject nas.office.example
cftk network remove myproject nas.office.example
```

This uses Cloudflare's hostname routes, which need an [API token](#the-api-token) with the account permission **Cloudflare Tunnel → Edit**. When you add one, cftk reads the default WARP device profile and says what would stop it from working:

- **Local Domain Fallback**: names under a listed suffix are looked up on the device's own network and never reach Gateway. The default list includes `home`, `local`, `lan`, `internal` and `localhost`, so pick a name outside it (a subdomain of a domain you own works) or remove the suffix there.
- **Split Tunnels**: Gateway answers hostname routes with an address from the account's initial resolved IP range. Cloudflare's default (`172.64.128.0/20` since August 2026) always goes through WARP, so nothing needs changing. A custom range must be routed through WARP; cftk reads the range and says when Split Tunnels leaves it out.
- Gateway must proxy TCP and UDP (Zero Trust → Settings → Network).

A project's routes, by range and by name, are listed in its **Details** in the dashboard and by `cftk network list`. Deleting the project also deletes its routes.

## Keep a hostname up with a second machine

A custom domain goes down when this computer sleeps. A tunnel can have several connectors, and Cloudflare sends each request to one that is up, so running the same tunnel on a machine that stays on (a server, a NAS, a Raspberry Pi) keeps the hostname working:

```bash
cftk replica myproject --out ./replica              # --origin URL if the app lives elsewhere
scp -r ./replica server:~/cftunnel-replica              # then, on the server, in that folder:
docker compose up -d                                    # or install the systemd unit, see README.txt
cftk connectors myproject                           # back here: this computer and another machine
```

The folder has `config.yml` (the same hostname and origin settings as here), `compose.yaml` pinned to this computer's cloudflared version, a systemd unit, and `credentials.json`. **credentials.json runs the tunnel anywhere**: copy it over SSH or a USB stick, never through chat or a git repository; if it leaks, delete and recreate the tunnel.

Requests through the replica go to the origin on that machine, `http://127.0.0.1:PORT` unless you pass `--origin`. The app must answer there too, or visitors routed through it get errors. The project's **Details** in the dashboard list its connectors and which one is this computer.

## An offline page when the tunnel is down

When a custom domain's tunnel or app is down, visitors normally get a Cloudflare error page (1033 or 502). `cftk offline on` replaces it with your own page. It runs as a small [Cloudflare Worker](https://developers.cloudflare.com/workers/) in front of the hostname, so it also works while this computer is asleep or switched off.

The Worker passes every request through to the tunnel unchanged. Only when Cloudflare answers 502, 504 or 530 (the tunnel has no connector, or cloudflared cannot reach the app) does it answer instead: an HTML page for browsers (it reloads itself every 30 seconds), a short text body for API clients, both with status 503 and `Retry-After`.

1. Give the account's [API token](#the-api-token) the account permission **Workers Scripts → Edit** and the zone permissions **Workers Routes → Edit** and **Zone → Read**, and save it.
2. Turn it on, optionally with your own text:

```bash
cftk offline on myapp --title "Back soon" --message "We are deploying. Try again in a few minutes."
cftk offline status myapp
cftk offline off myapp
```

The dashboard's **Edit** drawer has the same switch and text. cftk creates one Worker (`cftunnel-offline-<hostname>`) and one route (`<hostname>/*`) per project, moves them when the hostname changes, and deletes them with the project. It never takes over a route that already exists for the hostname.

**Free plan limit:** every request to the hostname runs through the Worker, and Workers Free allows 100,000 requests a day per account. Past that, Cloudflare shows error 1027 until midnight UTC, unless you set the route to **Fail open** in the Cloudflare dashboard (Workers Routes), which then skips the Worker instead. Leave the offline page off for busy hostnames.

## Turn off Cloudflare's cache while developing

Cloudflare caches static files such as CSS, JS and images, so a change you just made may not show up on the custom domain. `cftk cache on` adds one [Cache Rule](https://developers.cloudflare.com/cache/how-to/cache-rules/) that bypasses the cache for the project's hostname only, then purges what Cloudflare already cached for it.

```bash
cftk cache on myapp          # --no-purge skips clearing what is already cached
cftk cache status myapp
cftk cache off myapp         # cache the hostname normally again
```

The token needs the zone permissions **Cache Rules → Edit** and **Zone → Read**; **Cache Purge → Purge** is optional and only used to clear old files. The rule is added after the zone's existing Cache Rules, which are never changed or replaced. It is named `cftunnel: no cache for <hostname>`, follows the hostname when you change it, and is removed with the project. Free zones allow 10 Cache Rules in total. Browsers keep their own copies, so a hard reload may still be needed. The dashboard's **Edit** drawer has the same switch.

## Block scanners, countries and login attempts

Three presets put Cloudflare's WAF in front of a custom domain, so unwanted requests never reach your computer:

- **Block scanners**: requests for `/wp-admin`, `/wp-login.php`, `/xmlrpc.php`, `/.env`, `/.git`, `/phpmyadmin` and similar paths get a 403. These only come from bots looking for holes; a Laravel, Node or static site never serves them. `/.well-known` stays open.
- **Allow only some countries**: everyone else gets a 403. Verified bots such as search engines still pass, so the site stays in search results.
- **Limit login attempts**: more than N requests (10 by default) within 10 seconds from one IP to the paths you list (`/login` and `/admin/login` by default) blocks that IP for 10 seconds.

```bash
cftk waf set myapp --scanners on --login-limit on
cftk waf set myapp --countries VN,SG              # --countries off allows every country again
cftk waf set myapp --login-paths /login,/api/login --login-requests 5
cftk waf status myapp
cftk waf off myapp
```

The dashboard's **Edit** drawer has the same settings under **Protection**. The token needs the zone permissions **Zone WAF → Edit** and **Zone → Read**.

**How it fits the Free plan.** A Free zone has 5 custom rules and 1 rate limiting rule in all, and its rules cannot use regular expressions. So cftk uses at most one rule of each kind per zone, `cftunnel: protection` and `cftunnel: login limit`, and rebuilds them from every project's settings when one changes. Your own WAF rules are never changed, moved or deleted. On the Free plan a rate limiting rule can match the path but not the hostname, so the login limit covers its paths on every hostname in the zone; cftk tells you which other hostnames that includes. When a zone already has 5 custom rules, Cloudflare refuses the new one and cftk keeps your settings unchanged.

`cftk doctor --deep` checks that both rules still exist and match; **Check Cloudflare** in the dashboard offers to put them back, and `cftk waf repair myapp` does the same.

### Notifications when errors rise

While the background service runs, it reads the last hour of Cloudflare's numbers for each running custom domain every 30 minutes (the account needs an API token with **Analytics → Read**) and sends a desktop notification when:

- more than 10% of requests failed with a 5xx error, counted from 20 errors up (change the share under **Settings → Notifications**);
- one path causes most of the errors, such as an old service worker file;
- Worker requests are near the daily free limit, for accounts that use the offline page.

Each problem is notified once while it lasts; when it clears, a quiet "back to normal" entry goes to the activity history. Turn it off with **Notify when a custom domain's errors rise**.

## Cloudflare limits

The Free plan has limits these features share with whatever you set up yourself in Cloudflare. `cftk quota` shows, per account and zone, how much is used, and which project uses which feature:

```text
truyenfox
  Worker requests today ■□□□□□□□□□ 7,412 of 100,000 (Workers Free; resets at midnight UTC)

  example.com  Free Website
    WAF custom rules     ■■■■■■■■□□ 4 of 5 (1 by cftk)
    Rate limiting rules  □□□□□□□□□□ 0 of 1
    Cache Rules          ■□□□□□□□□□ 1 of 10
    app.example.com   offline page, WAF
    shop.example.com  no cache
```

It warns at 80% and says which feature a full list blocks. The dashboard's **Cloudflare limits** panel shows the same after **Check limits**. Both only read. Limits are listed for Free zones; other plans show what is used. Worker requests count every Worker in the account, since that is what the daily limit counts.

## Traffic numbers

`cftk stats myapp` shows the last 24 hours for a custom domain, as Cloudflare saw it:

- requests, visits and data served, and responses by status class with the error rates;
- requests per hour;
- the paths that failed most, with their status code;
- countries, the app's response time through the tunnel (typical and slowest 5%), how much Cloudflare's cache served, and verified bots such as search engines;
- findings that say what to look at: one path behind a large part of the errors, requests that hit a stopped tunnel (502/530), timeouts (504), many bots, or a slow app.

`--hours 1` to `24` changes the window, and `--json` prints everything. In the dashboard, open a project's **Details** and choose **Show traffic (24h)**.

```text
  Paths that failed most
    404  2,809  /push-sw.js
    530    354  /push-sw.js

  Countries      VN 100% · SG <1% · US <1%
  App response   108 ms typical, 218 ms for the slowest 5%

  → /push-sw.js caused 62% of the errors (404, 530): something keeps asking for a file the app does not have, such as an old service worker, favicon or script.
```

The numbers come from the [GraphQL Analytics API](https://developers.cloudflare.com/analytics/graphql-api/) (`httpRequestsAdaptiveGroups`, available on the Free plan). The token needs the zone permissions **Zone → Read** and **Analytics → Read**. Bot scores and network (ASN) names need a paid plan, so only bots Cloudflare has verified are counted. A rise in 502 or 530 usually means the app or the tunnel was down; 503 also counts views of the offline page.

## Tunnel health alerts in Telegram

The background service already restarts connectors that crash or lose Cloudflare, but it cannot warn you when the computer itself is asleep or offline. Cloudflare can: its Tunnel Health Alert (free on every Zero Trust plan) reports Healthy, Degraded, Down and Inactive changes for every tunnel in the account, and cftk points it at a Telegram bot.

1. In Telegram, open **@BotFather**, send `/newbot`, and copy the bot token. Send the new bot any message (or add it to a group and post there).
2. Give the account's [API token](#the-api-token) the account permission **Notifications → Edit**, and save it.
3. Turn alerts on:

```bash
cftk alerts telegram            # asks for the bot token, finds the chat, sends a test message
cftk alerts status              # asks Cloudflare when it last delivered
cftk alerts off
```

Setup first sends a test through the exact URL Cloudflare will use and creates nothing in Cloudflare if Telegram refuses it. The bot token is part of that webhook URL: it is stored by Cloudflare as a webhook destination and never saved on this computer. **Settings → Accounts** shows whether alerts are on, checks delivery, and turns them off.

## Commands

Set an optional folder and tags in the dashboard’s **Edit** form or when creating a tunnel. Folders appear as collapsible groups in the dashboard and as submenus in the tray, with Start and Stop controls for each group. Dashboard search matches a project name or hostname. Selecting multiple tag chips shows projects with every selected tag. Each project can have one folder and up to 10 tags. Tags are matched case-insensitively and can contain up to 32 characters each.

| Command | What it does |
|---|---|
| `cftk` | Choose the app, the browser dashboard, or the terminal wizard |
| `cftk ui` | Open the dashboard |
| `cftk tray` | Start the menu bar app |
| `cftk daemon start\|stop\|restart\|status` | Manage the background service |
| `cftk autostart enable\|disable\|status` | Start the service at login (macOS) |
| `cftk list [--folder NAME] [--tag TAG] [--json]` | List saved projects and optionally filter by folder and tag |
| `cftk folder PROJECT NAME` / `cftk folder PROJECT --clear` | Assign or clear a project’s folder |
| `cftk tag PROJECT add\|remove TAG...` / `cftk tag PROJECT --clear` | Add, remove or clear a project’s tags |
| `cftk start\|stop --all [--folder NAME]` | Start or stop all projects, or only those in the named folder. Use `--folder ""` for ungrouped projects |
| `cftk start\|stop\|restart\|status [PROJECT]` | Control a saved project. `PROJECT` is an id, an id prefix, a name, or a folder; inside a project folder you can leave it out |
| `cftk url [PROJECT] [--qr]` | Print the public URL, or a QR code to open it on a phone |
| `cftk logs [PROJECT] [-f]` | Connector log, kept across restarts |
| `cftk edit [PROJECT] --url URL` | Change a project; also takes the origin options below |
| `cftk delete [PROJECT] [--local-only]` | Delete a project (custom domains also lose their tunnel and DNS record unless `--local-only`) |
| `cftk diag [PROJECT]` | Save a cloudflared diagnostics zip from the running connector |
| `cftk cleanup [PROJECT]` | Remove stale Cloudflare connections of a custom-domain tunnel |
| `cftk retry [PROJECT] --replace-dns` | Run the full setup again; `--replace-dns` points a hostname that already has a DNS record at this tunnel |
| `cftk account ...` | Manage Cloudflare accounts; `account token set\|status\|clear` manages the [API token](#the-api-token) |
| `cftk access protect\|off\|status [PROJECT]` | Put a custom domain behind Cloudflare Access (email PIN or service tokens) |
| `cftk access tokens` / `access token create\|rotate\|revoke` | Manage service tokens for CI and other machines |
| `cftk network list\|add\|remove [PROJECT] [CIDR\|HOSTNAME]` | Send a private network, or a private name, through a custom-domain tunnel for WARP clients |
| `cftk connect HOSTNAME [--port N]` | Reach a TCP custom domain (SSH, RDP, databases) on a local port; `--ssh-config` prints an `~/.ssh/config` entry |
| `cftk offline on\|off\|status [PROJECT]` | Show your own page instead of a Cloudflare error while a custom domain is down |
| `cftk replica [PROJECT] [--out DIR] [--origin URL]` | Write what a second machine needs to run the tunnel too (Docker Compose or systemd) |
| `cftk connectors [PROJECT]` | The connectors Cloudflare sees for a tunnel: this computer and any replicas |
| `cftk quota [--json]` | How much of Cloudflare's Free limits your custom domains use: WAF and Cache Rules per zone, Worker requests today |
| `cftk waf set\|status\|off\|repair [PROJECT]` | Block scanners, allow only some countries, and limit login attempts with Cloudflare's WAF |
| `cftk cache on\|off\|status [PROJECT]` | Stop Cloudflare caching a custom domain while you develop |
| `cftk stats [PROJECT] [--hours N] [--json]` | Requests, errors, failing paths, countries, response time and bots for a custom domain over the last 1 to 24 hours |
| `cftk alerts telegram\|status\|off` | Cloudflare sends tunnel health changes to Telegram, even when this computer is off |
| `cftk settings get\|set KEY VALUE` | Read or change settings |
| `cftk update [--check]` | Check for or install a new version |
| `cftk doctor [PROJECT] [--deep] [--json]` | Check Node.js, cloudflared and accounts; `--deep` also checks Cloudflare ([details](#check-everything-with-doctor)) |
| `cftk dns check --project <id>` | Check that this computer resolves a custom domain |
| `cftk dns flush` | Clear the DNS cache (macOS asks for your password) |

Run `cftk help` for every option.

### Dev servers, HTTPS and private sharing

`quick`, `create` and `edit` accept origin options (the dashboard has them under **Advanced**):

```bash
# Vite / Next.js reject unknown Host headers
cftk quick --url http://127.0.0.1:5173 --host-header localhost
# Laravel Valet / Herd site with a local certificate
cftk quick --url https://shop.test --allow-private-network --tls-name shop.test
# Only these people can open the URL (one-time PIN by email, cloudflared 2026.9.2+)
cftk quick --url http://127.0.0.1:8000 --allow-email "alice@example.com,*@company.com"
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
| Launch at login points to a missing node | You switched Node versions; click **Repair** in Settings or run `cftk autostart enable`. |
| A feature says the API token is missing a permission | Edit the token in the Cloudflare dashboard (see [the API token](#the-api-token)), save it again with `cftk account token set`, and check with `cftk account token status`. |
| Error 1027 on a hostname with the offline page | The account used its 100,000 free Worker requests for the day. Turn the offline page off for busy hostnames, or set the route to **Fail open**. |
| Something set up earlier stopped working | Run `cftk doctor --deep` or **Check Cloudflare** in the dashboard; most problems have a repair button. |

`cftk daemon status` shows where the logs are kept. `cftk logs PROJECT` prints a project's connector log, and `cftk diag PROJECT` collects a diagnostics zip to attach to a bug report.

## Privacy and security

- The dashboard and API only listen on `127.0.0.1` and reject requests for other hosts.
- Certificates and the optional API token are stored per account with owner-only permissions, never in the database and never sent to the dashboard; secrets are redacted from logs. Service token secrets are printed once and never stored, and the Telegram bot token is kept only by Cloudflare.
- If the system cannot resolve a custom hostname, the diagnostic may query Cloudflare or Google Public DNS for that hostname. The optional daily update check contacts npm and GitHub. No telemetry is sent.

## Development

```bash
npm install
npm test
node dist/cli/main.js          # run the local build
```

Interface text is translated with `t('English text')`: the English text is the key into `src/i18n/locales/*.ts`. After adding or changing a string, `node scripts/i18n-keys.mjs` lists every key, and `tests/i18n.test.js` fails until each language has it.

Publish with `make publish` after bumping the version in `package.json`, or `make release BUMP=patch|minor|major` to bump, publish and push the tag in one step.

## Built by Field Tech

<a href="https://field.vn"><img src="https://raw.githubusercontent.com/lmkhang10/cloudflare-tunnel/main/assets/logo.png" width="48" height="48" alt="Field Tech Vietnam" align="left"></a>

[**Field Tech Vietnam**](https://field.vn) builds web platforms and business systems to Japanese quality standards.

Need a web product, an internal system, or a team that ships carefully? Visit **[field.vn](https://field.vn)**.

<br clear="left">

## License

MIT. See [LICENSE](LICENSE).

import { settingsPanelScript } from './settings-panel.js';
import { localeNames, locales, messagesFor, translator, type Locale } from '../i18n/index.js';

export interface PageOptions { shell?: 'browser' | 'desktop'; daemon?: boolean; locale?: Locale; }

/**
 * The dashboard is one self-contained page (served under a strict CSP), built from the design tokens in
 * `styles`: colors, type scale, spacing, radii, elevation, and motion, with light and dark themes.
 */
export function dashboardPage(version = '0.1.8', options: PageOptions = {}): string {
  const locale = options.locale ?? 'en'; const t = translator(locale);
  // The client script translates with the same catalog: English text in, the locale's text out.
  const boot = JSON.stringify({ cwd: process.cwd(), daemon: Boolean(options.daemon), shell: options.shell ?? 'browser', locale, messages: messagesFor(locale), languages: locales.map(code => [code, localeNames[code]]) }).replace(/</g, '\\u003c');
  return String.raw`<!doctype html>
<html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark">
<title>Cloudflare Tool Kit v${escapeAttribute(version)}</title><link rel="icon" type="image/png" href="/favicon.png">
<style>${styles}</style></head>
<body class="shell-${options.shell === 'desktop' ? 'desktop' : 'browser'}">
${icons}
<header class="topbar">
  <div class="brand"><img class="logo" src="/logo.png" alt="" width="28" height="28"><b>Cloudflare Tool Kit</b><span class="ver">v${escapeAttribute(version)}</span></div>
  <div class="service ${options.daemon ? 'on' : 'off'}" title="${options.daemon ? t('Tunnels keep running when this window closes.') : t('Tunnels stop when the terminal running cftk ui --foreground closes.')}"><i class="dot"></i>${options.daemon ? t('Background service') : t('Foreground mode')}</div>
  <div class="top-actions">
    <button class="btn ghost" data-action="doctor" title="${t('Run system checks')}"><svg class="i" aria-hidden="true"><use href="#i-activity"/></svg><span>${t('System check')}</span></button>
    <button class="btn ghost" data-action="settings" title="${t('Settings')}"><svg class="i" aria-hidden="true"><use href="#i-sliders"/></svg><span>${t('Settings')}</span></button>
    <div class="menu-anchor"><button class="btn primary" data-action="new-menu" aria-haspopup="menu" aria-expanded="false"><svg class="i" aria-hidden="true"><use href="#i-plus"/></svg><span>${t('New tunnel')}</span></button>
      <div class="menu" id="new-menu" role="menu" hidden>
        <button role="menuitem" data-new="quick"><svg class="i" aria-hidden="true"><use href="#i-bolt"/></svg><span><b>${t('Quick Tunnel')}</b><small>${t('Temporary trycloudflare.com URL. No account needed.')}</small></span></button>
        <button role="menuitem" data-new="named"><svg class="i" aria-hidden="true"><use href="#i-globe"/></svg><span><b>${t('Custom domain')}</b><small>${t('Your own hostname through a Cloudflare account.')}</small></span></button>
      </div>
    </div>
  </div>
</header>
<main class="main">
  <div id="env-banner"></div>
  <section class="panel">
    <div class="panel-head">
      <div><h1>${t('Your tunnels')}</h1><p class="muted" id="summary">${t('Saved projects · stored only on this machine')}</p></div>
      <div class="head-actions">
        <button class="btn secondary sm" data-action="start-all" disabled>${t('Start all')}</button>
        <button class="btn secondary sm" data-action="stop-all" disabled>${t('Stop all')}</button>
        <button class="btn ghost sm icon-only" data-action="refresh" aria-label="${t('Refresh')}" title="${t('Refresh')}"><svg class="i" aria-hidden="true"><use href="#i-refresh"/></svg></button>
      </div>
    </div>
    <div id="project-filters" class="project-filters hidden">
      <input id="project-search" type="search" aria-label="${t('Search by name or hostname')}" placeholder="${t('Search by name or hostname')}">
      <div id="tag-filters" class="tag-filters" role="group" aria-label="${t('Filter by tag')}"></div>
    </div>
    <datalist id="project-folders"></datalist><datalist id="project-tags"></datalist>
    <div class="list" id="projects"><div class="skeleton"></div><div class="skeleton"></div></div>
  </section>
  <section class="panel compact" aria-labelledby="env-title">
    <div class="panel-head"><div><h2 id="env-title">${t('Environment')}</h2><p class="muted" id="env-checked">${t('Checks Node.js, cloudflared, your Cloudflare accounts, and launch at login.')}</p></div><div class="row-actions"><button class="btn ghost sm" data-action="doctor">${t('Run checks')}</button><button class="btn ghost sm" data-action="doctor-deep" title="${t('Ask Cloudflare about each account and custom domain: certificate, API token, DNS, Access, alerts and routes. Read only.')}">${t('Check Cloudflare')}</button></div></div>
    <div class="checks" id="checks"><div class="check"><i class="dot"></i><div><b>${t('Not checked yet')}</b><span>${t('Checks run when the page opens.')}</span></div></div></div>
  </section>
  <section class="panel compact" aria-labelledby="quota-title">
    <div class="panel-head"><div><h2 id="quota-title">${t('Cloudflare limits')}</h2><p class="muted" id="quota-checked">${t('What your custom domains use of the Free plan: WAF and Cache Rules per zone, and Worker requests today.')}</p></div><div class="row-actions"><button class="btn ghost sm" data-action="quota" title="${t('Asks Cloudflare. Read only.')}">${t('Check limits')}</button></div></div>
    <div id="quota" class="quota"></div>
  </section>
</main>
<footer class="credit"><a href="https://field.vn" target="_blank" rel="noopener"><img src="/logo.png" alt="" width="14" height="14">${t('Built by <b>Field Tech Vietnam</b>')}<span>·</span>${t('Web &amp; system development to Japanese standards')}<span>·</span>field.vn →</a></footer>

<div id="wizard" class="drawer" aria-hidden="true"><div class="drawer-overlay" data-close></div><section class="drawer-panel" role="dialog" aria-modal="true" aria-labelledby="wizard-title" tabindex="-1">
  <div class="drawer-head"><div><h2 id="wizard-title">${t('Create a tunnel')}</h2><p class="muted" id="wizard-subtitle">${t('Step-by-step setup')}</p></div><button class="close" data-close aria-label="${t('Close')}"><svg class="i" aria-hidden="true"><use href="#i-x"/></svg></button></div>
  <ol class="stepper"><li class="active">${t('Details')}</li><li>${t('Review')}</li><li>${t('Run')}</li></ol>
  <div class="drawer-body"><form id="setup-form" novalidate>
    <div id="fields">
      <div class="field"><label for="f-name">${t('Project name')}</label><input id="f-name" name="displayName" required placeholder="${t('My local app')}"></div>
    <div class="field"><label for="f-folder">${t('Folder')} <span class="optional">${t('optional')}</span></label><input id="f-folder" name="folder" list="project-folders"></div>
    <div class="field"><label for="f-tags">${t('Tags')} <span class="optional">${t('optional')}</span></label><input id="f-tags" name="tags" list="project-tags" aria-describedby="f-tags-hint"><p class="hint" id="f-tags-hint">${t('Separate tags with commas.')}</p></div>
      <div id="named-fields" class="hidden">
        <div class="field"><label for="f-tunnel">${t('Public hostname')}</label><div class="affix"><input id="f-tunnel" name="tunnelName" placeholder="my-app" autocapitalize="off" spellcheck="false"><span>.</span><select name="accountId" id="account-select" aria-label="${t('Domain')}"></select></div><input id="f-zone" class="hidden" name="zone" placeholder="example.com" aria-label="${t('Domain')}" autocapitalize="off" spellcheck="false"><p class="hint" id="zone-hint">${t('The subdomain is also the tunnel name. Each domain is a Cloudflare account.')} <a href="#" data-open-settings="accounts">${t('Manage accounts')}</a></p></div>
      </div>
      <div class="field"><label for="f-url">${t('Local application URL')}</label><input id="f-url" name="localUrl" required value="http://127.0.0.1:8000"><p class="hint">${t('The app must be running when the tunnel starts. Custom domains also take ssh://127.0.0.1:22, rdp://… or tcp://127.0.0.1:5432; visitors reach those with <code>cftk connect</code>.')}</p></div>
      <div class="field" id="quick-protect"><label for="f-emails">${t('Only these people can open it')} <span class="optional">${t('optional')}</span></label><input id="f-emails" name="allowedEmails" placeholder="alice@example.com, *@company.com" autocapitalize="off" spellcheck="false"><p class="hint">${t('Visitors confirm a one-time PIN sent to their email. Leave empty for a public URL. Needs cloudflared 2026.9.2 or newer.')}</p></div>
      <details class="advanced" id="advanced"><summary>${t('Advanced')}</summary>
        <div class="field"><label for="f-host-header">${t('Host header')} <span class="optional">${t('optional')}</span></label><input id="f-host-header" name="o_httpHostHeader" placeholder="myapp.test" autocapitalize="off" spellcheck="false"><p class="hint">${t('For dev servers that reject unknown hosts: Vite, Valet, Herd, Docker.')}</p></div>
        <div class="field"><label for="f-tls-name">${t('TLS server name')} <span class="optional">${t('optional')}</span></label><input id="f-tls-name" name="o_originServerName" placeholder="myapp.test" autocapitalize="off" spellcheck="false"><p class="hint">${t('For an https:// local URL whose certificate names another host.')}</p></div>
        <label class="check-line"><input type="checkbox" name="o_noTLSVerify" value="true"><span>${t('Accept any local HTTPS certificate')}<br><span class="hint">${t('Use only for self-signed certificates. The link to Cloudflare stays encrypted.')}</span></span></label>
        <label class="check-line"><input type="checkbox" name="o_allowPrivateNetwork" value="true"><span>${t('Allow an address other than localhost')}<br><span class="hint">${t('For myapp.test, host.docker.internal, or a computer on your network.')}</span></span></label>
        <div class="field"><label for="f-path">${t('Project folder')}</label><input id="f-path" name="projectPath" required value="${escapeAttribute(process.cwd())}"><p class="hint">${t('Identifies the project; each project needs its own folder. Nothing is written here.')}</p></div>
      </details>
    </div>
    <div id="review" class="hidden"><div class="review"><b>${t('Review changes')}</b><ul id="effects"></ul></div><div id="plan-warnings"></div><div class="notice info" id="named-notice">${t('A custom domain setup uses the selected Cloudflare account. Existing DNS records are never overwritten automatically.')}</div></div>
    <div id="running" class="hidden"><div id="result" class="result-box"><span class="spinner" aria-hidden="true"></span>${t('Running validated workflow…')}</div></div>
  </form></div>
  <div class="drawer-foot"><button class="btn ghost" data-close>${t('Cancel')}</button><button class="btn primary" id="continue">${t('Review changes')}</button></div>
</section></div>

<div id="edit" class="drawer" aria-hidden="true"><div class="drawer-overlay" data-close-edit></div><section class="drawer-panel" role="dialog" aria-modal="true" aria-labelledby="edit-title" tabindex="-1">
  <div class="drawer-head"><div><h2 id="edit-title">${t('Edit project')}</h2><p class="muted" id="edit-subtitle">${t('A running tunnel restarts with the new settings.')}</p></div><button class="close" data-close-edit aria-label="${t('Close')}"><svg class="i" aria-hidden="true"><use href="#i-x"/></svg></button></div>
  <div class="drawer-body"><form id="edit-form" novalidate>
    <div class="field"><label for="e-name">${t('Project name')}</label><input id="e-name" name="displayName" required maxlength="80"></div>
    <div class="field"><label for="e-folder">${t('Folder')} <span class="optional">${t('optional')}</span></label><input id="e-folder" name="folder" list="project-folders"></div>
    <div class="field"><label for="e-tags">${t('Tags')} <span class="optional">${t('optional')}</span></label><input id="e-tags" name="tags" list="project-tags" aria-describedby="e-tags-hint"><p class="hint" id="e-tags-hint">${t('Separate tags with commas.')}</p></div>
    <div class="field"><label for="e-url">${t('Local application URL')}</label><input id="e-url" name="localUrl" required placeholder="http://127.0.0.1:8000"><p class="hint">${t('Change the port here if the app runs somewhere else.')}</p></div>
    <div class="field" id="edit-protect"><label for="e-emails">${t('Only these people can open it')} <span class="optional">${t('optional')}</span></label><input id="e-emails" name="allowedEmails" placeholder="alice@example.com, *@company.com" autocapitalize="off" spellcheck="false"><p class="hint">${t('One-time PIN by email. Empty makes the URL public.')}</p></div>
    <details class="advanced" id="edit-advanced"><summary>${t('Origin options')}</summary>
        <div class="field"><label for="e-host-header">${t('Host header')} <span class="optional">${t('optional')}</span></label><input id="e-host-header" name="o_httpHostHeader" placeholder="myapp.test" autocapitalize="off" spellcheck="false"><p class="hint">${t('For dev servers that reject unknown hosts: Vite, Valet, Herd, Docker.')}</p></div>
        <div class="field"><label for="e-tls-name">${t('TLS server name')} <span class="optional">${t('optional')}</span></label><input id="e-tls-name" name="o_originServerName" placeholder="myapp.test" autocapitalize="off" spellcheck="false"><p class="hint">${t('For an https:// local URL whose certificate names another host.')}</p></div>
        <label class="check-line"><input type="checkbox" name="o_noTLSVerify" value="true"><span>${t('Accept any local HTTPS certificate')}<br><span class="hint">${t('Use only for self-signed certificates. The link to Cloudflare stays encrypted.')}</span></span></label>
        <label class="check-line"><input type="checkbox" name="o_allowPrivateNetwork" value="true"><span>${t('Allow an address other than localhost')}<br><span class="hint">${t('For myapp.test, host.docker.internal, or a computer on your network.')}</span></span></label>
    </details>
    <div id="edit-named" class="hidden">
      <div class="field"><label for="e-host">${t('Public hostname')}</label><input id="e-host" name="hostname" autocapitalize="off" spellcheck="false"><p class="hint">${t('The old DNS record is deleted and the new one is created on the next start.')}</p></div>
      <div class="field"><label for="e-tunnel">${t('Tunnel name')}</label><input id="e-tunnel" name="tunnelName" autocapitalize="off" spellcheck="false"><p class="hint" id="e-tunnel-hint">${t('Lowercase letters, numbers, and hyphens.')}</p></div>
      <div class="field" id="edit-access"><label for="e-access-emails">Cloudflare Access <span class="optional">${t('optional')}</span> <span id="e-access-badge"></span></label><input id="e-access-emails" name="accessEmails" placeholder="alice@example.com, *@company.com" autocapitalize="off" spellcheck="false"><p class="hint" id="e-access-hint">${t('Only these people can open the hostname, after a one-time PIN sent by email.')}</p><div id="e-access-clients"></div></div>
      <div class="field" id="edit-offline"><label class="check-line"><input type="checkbox" name="offlineOn" value="true"><span>${t('Offline page')} <span id="e-offline-badge"></span><br><span class="hint" id="e-offline-hint">${t('When the tunnel or the app is down, visitors see this page instead of a Cloudflare error, even with this computer asleep.')}</span></span></label>
        <div id="e-offline-fields" class="hidden"><input name="offlineTitle" maxlength="80" placeholder="${t('Back soon')}" aria-label="${t('Offline page title')}" style="margin-top:var(--sp-2)"><textarea name="offlineMessage" maxlength="500" rows="3" placeholder="${t('This site is offline for a moment. Please try again shortly.')}" aria-label="${t('Offline page message')}" style="margin-top:var(--sp-2);width:100%"></textarea><p class="hint">${t('Runs as a Cloudflare Worker in front of the hostname. Every request counts against the Workers Free limit of 100,000 a day.')}</p></div></div>
      <div class="field" id="edit-nocache"><label class="check-line"><input type="checkbox" name="noCacheOn" value="true"><span>${t('No cache')} <span id="e-nocache-badge"></span><br><span class="hint" id="e-nocache-hint">${t('For sites under development: Cloudflare stops caching this hostname, so CSS and JS changes show up at once. Turning it on also clears what was already cached.')}</span></span></label></div>
      <div class="field" id="edit-waf"><label>${t('Protection')} <span id="e-waf-badge"></span></label>
        <span class="hint" id="e-waf-hint">${t('Cloudflare WAF rules in front of this hostname. Your other WAF rules are never changed.')}</span>
        <label class="check-line waf-line"><input type="checkbox" name="wafScanners" value="true"><span>${t('Block vulnerability scanners')}<br><span class="hint">${t('Requests for /wp-admin, /.env, /.git, /phpmyadmin and similar paths get a 403.')}</span></span></label>
        <label for="e-waf-countries" class="sub-label">${t('Allow only these countries')}</label>
        <input id="e-waf-countries" name="wafCountries" placeholder="${t('Empty allows every country, e.g. VN, SG')}" autocomplete="off" spellcheck="false">
        <span class="hint">${t('Two-letter codes. Verified bots such as search engines still pass.')}</span>
        <label class="check-line waf-line"><input type="checkbox" name="wafLogin" value="true"><span>${t('Limit login attempts')}<br><span class="hint" id="e-waf-login-hint">${t('More than the limit within 10 seconds from one IP is blocked for 10 seconds.')}</span></span></label>
        <div class="waf-login"><input name="wafLoginPaths" placeholder="/login, /admin/login" aria-label="${t('Paths to limit')}" autocomplete="off" spellcheck="false"><input name="wafLoginRequests" type="number" min="2" max="1000" placeholder="10" aria-label="${t('Requests per 10 seconds')}"><span class="hint">${t('per 10 s')}</span></div>
      </div>
    </div>
  </form></div>
  <div class="drawer-foot"><button class="btn ghost" data-close-edit>${t('Cancel')}</button><button class="btn primary" id="edit-save">${t('Save changes')}</button></div>
</section></div>

<div id="settings" class="drawer" aria-hidden="true"><div class="drawer-overlay" data-close-settings></div><section class="drawer-panel" role="dialog" aria-modal="true" aria-labelledby="settings-title" tabindex="-1">
  <div class="drawer-head"><div><h2 id="settings-title">${t('Settings')}</h2><p class="muted">${options.daemon ? t('Saved on this machine and applied by the background service.') : t('Foreground mode: tunnels stop when this terminal closes. Run cftk daemon start to keep them running.')}</p></div><button class="close" data-close-settings aria-label="${t('Close settings')}"><svg class="i" aria-hidden="true"><use href="#i-x"/></svg></button></div>
  <nav class="tabs" id="settings-tabs" role="tablist"></nav>
  <div class="drawer-body" id="settings-body" role="tabpanel">${t('Loading…')}</div>
</section></div>

<div class="toast hidden" id="toast" role="status" aria-live="polite"></div>
<script id="boot" type="application/json">${boot}</script>
<script>${script}</script>
</body></html>`;
}

function escapeAttribute(value: string): string { return value.replace(/[&<>"]/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[character]!); }

const styles = String.raw`
:root{
  color-scheme:light dark;
  --font:-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",Inter,system-ui,sans-serif;
  --mono:ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,monospace;
  --fs-xs:12px;--fs-sm:13px;--fs-md:14px;--fs-lg:16px;--fs-xl:20px;--fs-2xl:24px;
  --sp-1:4px;--sp-2:8px;--sp-3:12px;--sp-4:16px;--sp-5:20px;--sp-6:24px;--sp-8:32px;
  --r-sm:6px;--r-md:8px;--r-lg:12px;--r-full:999px;
  --bg:#f5f6f8;--surface:#ffffff;--surface-2:#f2f4f7;--surface-3:#e9ecf1;--border:#e2e5ea;--border-strong:#cdd2da;
  --text:#14171c;--text-2:#545d6b;--text-3:#8b93a0;
  --accent:#2463eb;--accent-hover:#1c51c8;--accent-soft:#e9effd;--accent-text:#1c51c8;--on-accent:#fff;
  --success:#15803d;--success-soft:#e6f5ea;--warning:#a35a00;--warning-soft:#fcf1df;--danger:#c92a2a;--danger-soft:#fdeceb;
  --brand:#f48120;--scrim:rgba(15,18,24,.45);
  --shadow-sm:0 1px 2px rgba(16,24,40,.06);--shadow-md:0 6px 20px rgba(16,24,40,.10);--shadow-lg:0 24px 60px rgba(16,24,40,.22);
  --focus:0 0 0 3px rgba(36,99,235,.35);
  --dur:160ms;--ease:cubic-bezier(.2,.8,.2,1);
}
@media (prefers-color-scheme:dark){:root{
  --bg:#0e1014;--surface:#16191f;--surface-2:#1c2028;--surface-3:#252a33;--border:#272c35;--border-strong:#383e4a;
  --text:#e9ecf2;--text-2:#a4acba;--text-3:#717a89;
  --accent:#5c8dff;--accent-hover:#7ba3ff;--accent-soft:#1a2540;--accent-text:#a3bfff;--on-accent:#0b1020;
  --success:#4ade80;--success-soft:#11291a;--warning:#f5b544;--warning-soft:#2e230e;--danger:#ff7b7b;--danger-soft:#341617;
  --scrim:rgba(0,0,0,.6);--shadow-sm:0 1px 2px rgba(0,0,0,.4);--shadow-md:0 8px 24px rgba(0,0,0,.45);--shadow-lg:0 24px 60px rgba(0,0,0,.6);
  --focus:0 0 0 3px rgba(92,141,255,.45);
}}
*{box-sizing:border-box}
html,body{margin:0}
body{font:var(--fs-md)/1.5 var(--font);color:var(--text);background:var(--bg);-webkit-font-smoothing:antialiased}
button,input,select,textarea{font:inherit;color:inherit}
a{color:var(--accent-text);text-decoration:none}a:hover{text-decoration:underline}
h1,h2,h3{margin:0;letter-spacing:-.01em}
h1{font-size:var(--fs-xl);font-weight:650}h2{font-size:var(--fs-lg);font-weight:650}
code,pre{font-family:var(--mono);font-size:var(--fs-xs)}
.muted{color:var(--text-2);margin:2px 0 0;font-size:var(--fs-sm)}
.hidden{display:none!important}
.i{width:16px;height:16px;flex:none;stroke:currentColor;fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
:focus-visible{outline:none;box-shadow:var(--focus)}

.btn{display:inline-flex;align-items:center;justify-content:center;gap:var(--sp-2);height:34px;padding:0 var(--sp-3);border:1px solid transparent;border-radius:var(--r-md);font-size:var(--fs-sm);font-weight:600;cursor:pointer;white-space:nowrap;transition:background var(--dur) var(--ease),border-color var(--dur) var(--ease),color var(--dur) var(--ease)}
.btn:disabled{opacity:.45;cursor:default}
.btn.sm{height:28px;padding:0 10px;font-size:var(--fs-xs)}
.btn.primary{background:var(--accent);color:var(--on-accent)}.btn.primary:not(:disabled):hover{background:var(--accent-hover)}
.btn.secondary{background:var(--surface);border-color:var(--border-strong)}.btn.secondary:not(:disabled):hover{background:var(--surface-2)}
.btn.ghost{background:transparent;color:var(--text-2)}.btn.ghost:not(:disabled):hover{background:var(--surface-3);color:var(--text)}
.btn.danger{background:var(--danger-soft);color:var(--danger)}.btn.danger:not(:disabled):hover{background:var(--danger);color:#fff}
.btn.icon-only{width:34px;padding:0}.btn.sm.icon-only{width:28px}

.badge{display:inline-flex;align-items:center;gap:6px;height:22px;padding:0 var(--sp-2);border-radius:var(--r-full);font-size:var(--fs-xs);font-weight:600;background:var(--surface-3);color:var(--text-2);white-space:nowrap}
.badge.success{background:var(--success-soft);color:var(--success)}.badge.warning{background:var(--warning-soft);color:var(--warning)}.badge.danger{background:var(--danger-soft);color:var(--danger)}
.tag{font-size:var(--fs-xs);color:var(--text-2);background:var(--surface-2);border:1px solid var(--border);border-radius:var(--r-sm);padding:0 6px;white-space:nowrap}
.dot{width:8px;height:8px;border-radius:50%;background:var(--text-3);flex:none}
.dot.ok,.service.on .dot{background:var(--success);box-shadow:0 0 0 3px var(--success-soft)}
.dot.warn{background:var(--warning)}.dot.bad{background:var(--danger)}

.switch{position:relative;display:inline-block;width:34px;height:20px;flex:none;cursor:pointer}
.switch input{position:absolute;inset:0;opacity:0;width:100%;height:100%;margin:0;cursor:pointer}
.switch i{position:absolute;inset:0;pointer-events:none;border-radius:var(--r-full);background:var(--border-strong);transition:background var(--dur) var(--ease)}
.switch i:before{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:var(--shadow-sm);transition:transform var(--dur) var(--ease)}
.switch input:checked+i{background:var(--success)}.switch input:checked+i:before{transform:translateX(14px)}
.switch input:focus-visible+i{box-shadow:var(--focus)}.switch input:disabled+i{opacity:.4}

.field{display:grid;gap:6px;margin-bottom:var(--sp-4)}
.field label,label.label{font-size:var(--fs-sm);font-weight:600}
input,select{height:36px;width:100%;padding:0 var(--sp-3);border:1px solid var(--border-strong);border-radius:var(--r-md);background:var(--surface);outline:none;transition:border-color var(--dur) var(--ease)}
textarea{display:block;padding:var(--sp-2) var(--sp-3);border:1px solid var(--border-strong);border-radius:var(--r-md);background:var(--surface);outline:none;resize:vertical}
input:focus,select:focus,textarea:focus{border-color:var(--accent);box-shadow:var(--focus)}
input[aria-invalid=true]{border-color:var(--danger)}
.hint{margin:0;font-size:var(--fs-xs);color:var(--text-2)}
.check-line{display:flex;gap:var(--sp-2);align-items:flex-start;font-size:var(--fs-sm);margin:0 0 var(--sp-3)}
.waf-line{margin:var(--sp-2) 0 4px}.sub-label{display:block;font-size:var(--fs-sm);font-weight:500;margin:var(--sp-2) 0 4px}
.waf-login{display:grid;grid-template-columns:1fr 80px auto;gap:var(--sp-2);align-items:center}
.check-line input{margin-top:3px;width:16px;height:16px;padding:0;flex:none;accent-color:var(--accent,#f38020)}
.optional{font-weight:400;color:var(--text-2)}
.qr{display:flex;gap:var(--sp-3);align-items:center;margin:var(--sp-3) 0}
.qr svg{width:132px;height:132px;background:#fff;border-radius:var(--r-sm);border:1px solid var(--border)}
.history{list-style:none;margin:var(--sp-3) 0;padding:0;font-size:var(--fs-sm);display:grid;gap:4px}
.history time{color:var(--text-2);font-size:var(--fs-xs);margin-right:var(--sp-2)}
.tools{display:flex;flex-wrap:wrap;gap:var(--sp-2);margin:var(--sp-3) 0}
.hint.field-error{color:var(--danger)}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:var(--sp-3);align-items:start}
.affix{display:flex;align-items:center;gap:4px}.affix span{color:var(--text-2)}.affix input{flex:1 1 45%;min-width:0}.affix select{flex:1 1 55%;min-width:0}#f-zone{margin-top:2px}
.advanced{margin-bottom:var(--sp-4)}.advanced summary{cursor:pointer;font-size:var(--fs-sm);color:var(--text-2);margin-bottom:var(--sp-3)}

.notice{display:block;padding:var(--sp-3);border-radius:var(--r-md);font-size:var(--fs-sm);background:var(--surface-2);border:1px solid var(--border)}
.notice.info{background:var(--accent-soft);border-color:transparent}
.notice.warning{background:var(--warning-soft);border-color:transparent;color:var(--text)}
.notice.danger{background:var(--danger-soft);border-color:transparent;color:var(--text)}
.notice b{display:block}

.topbar{position:sticky;top:0;z-index:10;height:56px;display:flex;align-items:center;gap:var(--sp-4);padding:0 var(--sp-6);background:color-mix(in srgb,var(--surface) 86%,transparent);backdrop-filter:saturate(1.6) blur(14px);border-bottom:1px solid var(--border)}
.brand{display:flex;align-items:center;gap:var(--sp-2);font-size:var(--fs-md)}
.logo{width:28px;height:28px;object-fit:contain}
.ver{font-size:var(--fs-xs);color:var(--text-3)}
.service{display:flex;align-items:center;gap:var(--sp-2);font-size:var(--fs-xs);color:var(--text-2);padding:0 var(--sp-2);height:24px;border-radius:var(--r-full);background:var(--surface-2)}
.service.off .dot{background:var(--warning)}
.top-actions{margin-left:auto;display:flex;align-items:center;gap:var(--sp-1)}

.menu-anchor{position:relative}
.menu{position:absolute;right:0;top:calc(100% + 6px);z-index:20;min-width:240px;padding:var(--sp-1);background:var(--surface);border:1px solid var(--border);border-radius:var(--r-lg);box-shadow:var(--shadow-md)}
.menu button{display:flex;gap:var(--sp-3);align-items:flex-start;width:100%;padding:var(--sp-2) var(--sp-3);border:0;border-radius:var(--r-md);background:transparent;text-align:left;cursor:pointer;font-size:var(--fs-sm)}
.menu button:hover,.menu button:focus-visible{background:var(--surface-2)}
.menu button .i{margin-top:2px;color:var(--text-2)}
.menu small{display:block;color:var(--text-2);font-size:var(--fs-xs)}
.menu .danger{color:var(--danger)}.menu .danger .i{color:var(--danger)}
.menu hr{border:0;border-top:1px solid var(--border);margin:var(--sp-1) 0}

.main{max-width:1040px;margin:0 auto;padding:var(--sp-6);display:grid;gap:var(--sp-4)}
.panel{background:var(--surface);border:1px solid var(--border);border-radius:var(--r-lg);box-shadow:var(--shadow-sm)}
.panel-head{display:flex;align-items:center;justify-content:space-between;gap:var(--sp-4);padding:var(--sp-4) var(--sp-5)}
.panel.compact .panel-head{padding-bottom:var(--sp-2)}
.head-actions{display:flex;gap:var(--sp-2);align-items:center}

.list{border-top:1px solid var(--border)}
.project-filters,.folder-head{padding:10px 16px;display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.project-filters input{width:min(100%,300px)}
.tag-filters{display:flex;gap:6px;flex-wrap:wrap}
button.tag{cursor:pointer;font:inherit;font-size:var(--fs-xs);max-width:100%;overflow-wrap:anywhere;white-space:normal}
button.tag[aria-pressed=true]{background:var(--text);color:var(--surface)}
.folder-head{background:var(--surface-2);border-bottom:1px solid var(--border)}
.folder-toggle{flex:1;min-width:0;text-align:left;justify-content:flex-start;overflow-wrap:anywhere}
.folder-toggle[aria-expanded=false] .folder-arrow{transform:rotate(-90deg)}
.folder-arrow{display:inline-block}
.row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:var(--sp-2) var(--sp-4);align-items:center;padding:var(--sp-3) var(--sp-5);border-bottom:1px solid var(--border)}
.row:last-child{border-bottom:0}
.row:hover{background:color-mix(in srgb,var(--surface-2) 60%,transparent)}
.row-main{display:flex;gap:var(--sp-3);align-items:flex-start;min-width:0}
.row-main>.dot{margin-top:7px}
.row-text{min-width:0;display:grid;gap:2px}
.row-title{display:flex;align-items:center;gap:var(--sp-2);flex-wrap:wrap}
.row-title b{font-size:var(--fs-md);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.row-meta{display:flex;align-items:center;gap:var(--sp-2);font-size:var(--fs-sm);color:var(--text-2);min-width:0}
.row-meta a,.row-meta code{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.row-meta .arrow{color:var(--text-3)}
.copy{border:0;background:transparent;color:var(--text-3);cursor:pointer;padding:2px;border-radius:var(--r-sm);display:inline-flex}.copy:hover{color:var(--text);background:var(--surface-3)}
.row-side{display:flex;align-items:center;gap:var(--sp-3)}
.autostart{display:flex;align-items:center;gap:var(--sp-2);font-size:var(--fs-xs);color:var(--text-2);cursor:pointer}
.row-extra{grid-column:1/-1;display:grid;gap:var(--sp-3)}
.row-extra:empty{display:none}
.details{background:var(--surface-2);border:1px solid var(--border);border-radius:var(--r-md);padding:var(--sp-3) var(--sp-4);display:grid;gap:var(--sp-3)}
.kv{display:grid;grid-template-columns:150px 1fr;gap:6px var(--sp-3);font-size:var(--fs-sm)}.kv>span{color:var(--text-2)}
.check-action{margin-top:6px;justify-self:start}
.traffic{display:grid;gap:var(--sp-2)}
.quota{display:grid;gap:var(--sp-4);padding:0 var(--sp-5) var(--sp-4)}.quota:empty{display:none}
.quota-account h3{margin:0 0 var(--sp-2);font-size:var(--fs-md,15px)}.quota-zone{margin-top:var(--sp-3);display:grid;gap:6px}
.quota-zone-head{display:flex;gap:var(--sp-2);align-items:baseline}
.meter-row{display:grid;grid-template-columns:minmax(180px,260px) 1fr auto;gap:var(--sp-3);align-items:center;font-size:var(--fs-sm)}
.meter{height:8px;border-radius:4px;background:var(--surface-3);overflow:hidden}.meter i{display:block;height:100%;background:var(--success)}
.meter.high i{background:var(--warning)}.meter.full i{background:var(--danger)}
.quota-projects{width:100%;border-collapse:collapse;font-size:var(--fs-sm);margin-top:4px}.quota-projects td{padding:4px 0;border-top:1px solid var(--border)}.quota-projects td:first-child{width:45%;font-family:var(--mono);font-size:var(--fs-xs)}
.traffic-finding{padding:6px 10px;border-left:3px solid var(--warning);background:var(--warning-soft);border-radius:4px;font-size:var(--fs-sm)}
.traffic-paths table{width:100%;border-collapse:collapse;margin-top:4px;font-size:var(--fs-xs);table-layout:fixed}
.traffic-paths td{padding:3px 6px 3px 0;border-top:1px solid var(--border)}.traffic-paths .status{width:38px;font-weight:600}.traffic-paths .num{width:56px;text-align:right;padding-right:12px;font-variant-numeric:tabular-nums}
.traffic-paths .path{font-family:var(--mono);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.traffic-paths .s5{color:var(--danger)}.traffic-paths .s4{color:var(--warning)}.traffic-head{display:flex;align-items:center;justify-content:space-between;gap:var(--sp-2)}.spark{width:100%;height:40px;fill:var(--accent,#f38020)}
.details pre,.result-box pre{margin:0;max-height:220px;overflow:auto;padding:var(--sp-3);border-radius:var(--r-md);background:#0d1117;color:#d6deeb;white-space:pre-wrap;word-break:break-all}
.empty-state{padding:var(--sp-8) var(--sp-5);text-align:center}
.empty-state p{color:var(--text-2);margin:var(--sp-1) 0 var(--sp-5)}
.choices{display:grid;grid-template-columns:repeat(2,minmax(0,280px));justify-content:center;gap:var(--sp-3)}
.choice{display:grid;gap:var(--sp-1);text-align:left;padding:var(--sp-4);border:1px solid var(--border);border-radius:var(--r-lg);background:var(--surface);cursor:pointer;transition:border-color var(--dur) var(--ease),box-shadow var(--dur) var(--ease)}
.choice:hover{border-color:var(--accent);box-shadow:var(--shadow-md)}
.choice .i{width:20px;height:20px;color:var(--accent)}.choice small{color:var(--text-2);font-size:var(--fs-sm)}
.skeleton{height:58px;margin:var(--sp-3) var(--sp-5);border-radius:var(--r-md);background:linear-gradient(90deg,var(--surface-2),var(--surface-3),var(--surface-2));background-size:200% 100%;animation:shimmer 1.2s infinite}
@keyframes shimmer{to{background-position:-200% 0}}

.checks{display:flex;flex-direction:column;gap:var(--sp-3);padding:0 var(--sp-5) var(--sp-4)}
.checks-all{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:var(--sp-2) var(--sp-4)}
.check-summary{display:flex;flex-wrap:wrap;align-items:center;gap:var(--sp-2) var(--sp-4);font-size:var(--fs-sm);font-weight:600}
.check-summary span{display:inline-flex;align-items:center;gap:6px}.check-summary .linklike{margin-left:auto}
.linklike{background:none;border:0;padding:0;color:var(--accent,#2563eb);font:inherit;font-size:var(--fs-xs);font-weight:600;cursor:pointer}
.check-attention{display:flex;flex-direction:column;gap:var(--sp-2);padding:var(--sp-3);border:1px solid var(--border,#e5e7eb);border-radius:10px;background:var(--surface-2,#fafafa)}
.check-group h4{margin:0 0 4px;font-size:var(--fs-xs);font-weight:600;color:var(--text-2);text-transform:uppercase;letter-spacing:.04em}
.check-row{display:grid;grid-template-columns:minmax(110px,160px) 1fr;gap:var(--sp-3);align-items:center;padding:5px 0;border-top:1px solid var(--border,#eef0f3);font-size:var(--fs-sm)}
.check-scope{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.chips{display:flex;flex-wrap:wrap;gap:4px 14px}.chip{display:inline-flex;align-items:center;gap:6px;color:var(--text-2);font-size:var(--fs-xs);cursor:default}
.check{display:flex;gap:var(--sp-2);align-items:flex-start;font-size:var(--fs-sm)}.check .dot{margin-top:6px}
.check b{display:block;font-weight:600}.check .check-hint{color:var(--text-1);margin-top:2px}.check span{display:block;color:var(--text-2);font-size:var(--fs-xs)}
.check-fix{font-size:var(--fs-xs);font-weight:600}
.panel.flash{animation:flash 1.2s var(--ease)}
@keyframes flash{0%{box-shadow:0 0 0 0 transparent}20%{box-shadow:0 0 0 4px var(--accent-soft),var(--shadow-md)}100%{box-shadow:var(--shadow-sm)}}
#env-banner:empty{display:none}

.drawer{position:fixed;inset:0;z-index:30;visibility:hidden;pointer-events:none}
.drawer.open{visibility:visible;pointer-events:auto}
.drawer-overlay{position:absolute;inset:0;background:var(--scrim);opacity:0;transition:opacity 200ms var(--ease)}
.drawer.open .drawer-overlay{opacity:1}
.drawer-panel{position:absolute;top:0;right:0;height:100%;width:min(560px,100vw);background:var(--surface);box-shadow:var(--shadow-lg);transform:translateX(100%);transition:transform 240ms var(--ease);display:flex;flex-direction:column;outline:none}
.drawer.open .drawer-panel{transform:none}
.drawer-head{display:flex;justify-content:space-between;align-items:flex-start;gap:var(--sp-4);padding:var(--sp-5) var(--sp-6) var(--sp-3)}
.drawer-body{flex:1;overflow:auto;padding:var(--sp-4) var(--sp-6) var(--sp-6)}
.drawer-foot{display:flex;justify-content:flex-end;gap:var(--sp-2);padding:var(--sp-3) var(--sp-6);border-top:1px solid var(--border)}
.close{width:32px;height:32px;display:grid;place-items:center;border:0;border-radius:var(--r-md);background:transparent;color:var(--text-2);cursor:pointer}.close:hover{background:var(--surface-3);color:var(--text)}
.stepper{display:flex;gap:var(--sp-2);list-style:none;margin:0;padding:0 var(--sp-6)}
.stepper li{flex:1;font-size:var(--fs-xs);font-weight:600;color:var(--text-3);padding-top:var(--sp-2);border-top:3px solid var(--surface-3)}
.stepper li.active{color:var(--accent-text);border-color:var(--accent)}
.review{background:var(--surface-2);border-radius:var(--r-md);padding:var(--sp-4);margin-bottom:var(--sp-3)}
.review ul{margin:var(--sp-2) 0 0;padding-left:var(--sp-5)}.review li{margin:2px 0}
.result-box{display:grid;gap:var(--sp-3);font-size:var(--fs-sm)}
.result-box .url-line{display:flex;gap:var(--sp-2);align-items:center;flex-wrap:wrap}
.result-box details summary{cursor:pointer;color:var(--text-2);font-size:var(--fs-xs)}
.spinner{display:inline-block;width:14px;height:14px;border-radius:50%;border:2px solid var(--border-strong);border-top-color:var(--accent);animation:spin .8s linear infinite;vertical-align:-2px;margin-right:var(--sp-2)}
@keyframes spin{to{transform:rotate(360deg)}}

.tabs{display:flex;gap:2px;margin:0 var(--sp-6);padding:3px;background:var(--surface-2);border-radius:var(--r-md);overflow-x:auto}
.tab{flex:1;height:28px;padding:0 var(--sp-2);border:0;border-radius:var(--r-sm);background:transparent;color:var(--text-2);font-size:var(--fs-xs);font-weight:600;cursor:pointer;white-space:nowrap}
.tab.active{background:var(--surface);color:var(--text);box-shadow:var(--shadow-sm)}
.setting{display:flex;justify-content:space-between;align-items:center;gap:var(--sp-5);padding:var(--sp-3) 0;border-bottom:1px solid var(--border)}
.setting-toggle{cursor:pointer;min-height:44px}
.setting:last-child{border-bottom:0}
.setting b{display:block;font-size:var(--fs-sm);font-weight:600}.setting span{display:block;color:var(--text-2);font-size:var(--fs-xs)}
.setting input:not([type=checkbox]),.setting select{width:200px;flex:none}
.settings-group{margin-bottom:var(--sp-5)}
.settings-group h3{font-size:var(--fs-sm);margin:0 0 var(--sp-2)}
.settings-group+.settings-group{border-top:1px solid var(--border);padding-top:var(--sp-4)}
.settings-actions,.settings-service-actions{margin-top:var(--sp-3)}
.settings-service-actions summary{font-size:var(--fs-sm);cursor:pointer}
.group-title{font-size:var(--fs-xs);font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--text-3);margin:var(--sp-5) 0 var(--sp-2)}
.account{border:1px solid var(--border);border-radius:var(--r-md);padding:var(--sp-3) var(--sp-4);margin:var(--sp-2) 0;display:grid;gap:var(--sp-2)}
.account-top{display:flex;justify-content:space-between;align-items:center;gap:var(--sp-2)}
.account code{color:var(--text-2)}
.row-actions{display:flex;flex-wrap:wrap;gap:var(--sp-2);align-items:center}
.login-box{background:var(--surface-2);border-radius:var(--r-md);padding:var(--sp-3);margin:var(--sp-3) 0;font-size:var(--fs-sm);word-break:break-all;display:grid;gap:var(--sp-2)}

.toast{position:fixed;left:50%;bottom:var(--sp-6);transform:translateX(-50%);z-index:40;max-width:min(520px,calc(100vw - 32px));display:flex;gap:var(--sp-2);align-items:center;padding:10px var(--sp-4);border-radius:var(--r-md);background:var(--text);color:var(--bg);font-size:var(--fs-sm);box-shadow:var(--shadow-md)}
.toast.error{background:var(--danger);color:#fff}

.credit{max-width:1040px;margin:0 auto;padding:0 var(--sp-6) var(--sp-8);text-align:center;font-size:var(--fs-xs)}
.credit a{color:var(--text-3);display:inline-flex;flex-wrap:wrap;justify-content:center;align-items:center;gap:6px}.credit img{border-radius:3px}.credit a:hover{color:var(--accent-text);text-decoration:none}.credit b{color:var(--text-2);font-weight:600}
@media (max-width:760px){
  .topbar{padding:0 var(--sp-4)}.top-actions .btn.ghost span,.service{display:none}
  .main{padding:var(--sp-4)}.row{grid-template-columns:1fr}.row-side{justify-content:space-between}
  .choices,.grid2{grid-template-columns:1fr}.kv{grid-template-columns:1fr}
  .setting{flex-wrap:wrap}.setting input:not([type=checkbox]),.setting select{width:100%}
}
@media (prefers-reduced-motion:reduce){*{transition:none!important;animation:none!important}}
`;

// Stroke icons in the style of Feather (MIT). Referenced with <use href="#i-name">.
const icons = String.raw`<svg width="0" height="0" style="position:absolute" aria-hidden="true">
<symbol id="i-cloud" viewBox="0 0 24 24"><path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/></symbol>
<symbol id="i-plus" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></symbol>
<symbol id="i-sliders" viewBox="0 0 24 24"><path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/></symbol>
<symbol id="i-activity" viewBox="0 0 24 24"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></symbol>
<symbol id="i-refresh" viewBox="0 0 24 24"><path d="M23 4v6h-6M1 20v-6h6"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></symbol>
<symbol id="i-more" viewBox="0 0 24 24"><circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/></symbol>
<symbol id="i-copy" viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></symbol>
<symbol id="i-external" viewBox="0 0 24 24"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14 21 3"/></symbol>
<symbol id="i-play" viewBox="0 0 24 24"><path d="M6 4l14 8-14 8z"/></symbol>
<symbol id="i-stop" viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="1.5"/></symbol>
<symbol id="i-rotate" viewBox="0 0 24 24"><path d="M1 4v6h6"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></symbol>
<symbol id="i-info" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/></symbol>
<symbol id="i-trash" viewBox="0 0 24 24"><path d="M3 6h18M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6M10 11v6M14 11v6M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></symbol>
<symbol id="i-edit" viewBox="0 0 24 24"><path d="M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z"/></symbol>
<symbol id="i-x" viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></symbol>
<symbol id="i-check" viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5"/></symbol>
<symbol id="i-alert" viewBox="0 0 24 24"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0zM12 9v4M12 17h.01"/></symbol>
<symbol id="i-bolt" viewBox="0 0 24 24"><path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/></symbol>
<symbol id="i-globe" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></symbol>
</svg>`;

const script = String.raw`
const boot=JSON.parse(document.getElementById('boot').textContent);
let token='',projects=[],accountsCache=null,mode='quick',stage=0,plan=null,running=false,wizardTrigger=null,openMenu=null;
const projectErrors={},openDetails=new Set(),busy={};
const q=(s,root)=>(root||document).querySelector(s),qa=(s,root)=>[...(root||document).querySelectorAll(s)];
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const icon=name=>'<svg class="i" aria-hidden="true"><use href="#i-'+name+'"/></svg>';
/* Interface text: the English text is the key into boot.messages; {name} placeholders are filled from vars (not escaped). */
const t=(text,vars)=>{const s=(boot.messages&&boot.messages[text])||text;return vars?s.replace(/\{(\w+)\}/g,(m,k)=>k in vars?String(vars[k]):m):s};

async function api(url,options={}){const headers={'content-type':'application/json',...(options.headers||{})};if(token)headers['x-confirmation-token']=token;const r=await fetch(url,{...options,headers});const body=await r.json().catch(()=>({error:t('Invalid server response')}));if(!r.ok)throw Object.assign(new Error(body.error||body.issues?.[0]?.reason||t('Request failed')),{issues:body.issues});return body}
function toast(message,kind,ms){const el=q('#toast');el.className='toast'+(kind==='error'?' error':'');el.innerHTML=icon(kind==='error'?'alert':'check')+'<span>'+esc(message)+'</span>';clearTimeout(toast.timer);toast.timer=setTimeout(()=>el.classList.add('hidden'),ms||(kind==='error'?6000:2800))}
function describeError(e){e=e||{};return {code:e.code,title:e.title||e.reason||e.summary||e.code||t('The workflow failed.'),detail:[e.title?e.summary:'',e.fix,(e.remediationSteps||[]).join(' ')].filter(Boolean).join(' ')}}
async function copy(text){try{await navigator.clipboard.writeText(text||'');toast(t('Tunnel URL copied'))}catch{toast(t('Copy failed. Select the URL manually.'),'error')}}

/* ---------- accounts ---------- */
async function loadAccounts(){try{accountsCache=await api('/api/accounts')}catch{accountsCache={accounts:[]}}return accountsCache}
function accountOptions(selected,includeLegacy){const list=(accountsCache&&accountsCache.accounts)||[];let html=list.map(a=>'<option value="'+esc(a.id)+'"'+(a.id===selected?' selected':'')+'>'+esc(a.label)+(a.isDefault?' '+t('(default)'):'')+'</option>').join('');if(includeLegacy||!list.length)html+='<option value=""'+(!selected?' selected':'')+'>'+t('System login (~/.cloudflared/cert.pem)')+'</option>';return html}
/* Each saved Cloudflare account is bound to one domain, so the domain list is the account picker. */
async function fillAccountSelect(){const select=q('#account-select');select.innerHTML='<option value="">'+t('Loading domains…')+'</option>';select.disabled=true;const data=await loadAccounts();const list=data.accounts||[];const zoneOf=async id=>{try{return (await api('/api/accounts/zone?accountId='+encodeURIComponent(id))).zone||''}catch{return ''}};const [legacy,...zones]=await Promise.all([zoneOf(''),...list.map(a=>zoneOf(a.id))]);const selected=data.defaultAccountId||(list.length===1?list[0].id:'');const option=(value,zone,label)=>'<option value="'+esc(value)+'" data-zone="'+esc(zone)+'"'+(value===selected?' selected':'')+'>'+esc(zone||label)+'</option>';let html=list.map((a,i)=>option(a.id,zones[i],t('{label} (domain unknown)',{label:a.label}))).join('');if(!list.length||(legacy&&!zones.includes(legacy)))html+=option('',legacy,t('System login (domain unknown)'));select.innerHTML=html;select.disabled=false;updateZone()}
function updateZone(){const zone=q('#account-select').selectedOptions[0]?.dataset.zone||'';const input=q('[name=zone]');input.classList.toggle('hidden',Boolean(zone));if(zone)input.value=''}

/* ---------- project list ---------- */
let bulkRunning=false;
const filterKey='cftk.project-filters';
let savedFilters={};
try{savedFilters=JSON.parse(localStorage.getItem(filterKey))||{}}catch{}
const strings=value=>Array.isArray(value)?value.filter(item=>typeof item==='string'):[];
const selectedTags=new Set(strings(savedFilters.tags));
const collapsedFolders=new Set(strings(savedFilters.collapsed));
const searchInput=q('#project-search');
searchInput.value=typeof savedFilters.search==='string'?savedFilters.search:'';
function saveFilters(){
  try{localStorage.setItem(filterKey,JSON.stringify({search:searchInput.value,tags:[...selectedTags],collapsed:[...collapsedFolders]}))}catch{}
}
function tagsFromInput(value){
  return [...value.matchAll(/(?:^|,)\s*(?:"((?:[^"]|"")*)"\s*(?=,|$)|([^,]*))/g)]
    .map(([,quoted,plain])=>(quoted===undefined?plain:quoted.replace(/""/g,'"')).trim()).filter(Boolean);
}
function formatTag(tag){return /[",]/.test(tag)?'"'+tag.replace(/"/g,'""')+'"':tag}
function groupingFromForm(form){return {folder:form.elements.folder.value.trim(),tags:tagsFromInput(form.elements.tags.value)}}
function filterTags(){
  const tags=new Map([...selectedTags].map(key=>[key,key]));
  for(const p of projects)for(const tag of p.tags||[])tags.set(tag.toLowerCase(),tag);
  return tags;
}
function toggleTag(tag){const key=tag.toLowerCase();if(selectedTags.has(key))selectedTags.delete(key);else selectedTags.add(key);saveFilters();render()}
function updateTagSuggestions(input){
  const parts=[...input.value.matchAll(/(?:^|,)\s*(?:"(?:[^"]|"")*"\s*(?=,|$)|[^,]*)/g)];
  const active=parts.at(-1);
  const prefix=active?.index?input.value.slice(0,active.index+1).trimEnd()+' ':'';
  const taken=new Set(tagsFromInput(prefix).map(tag=>tag.toLowerCase()));
  const last=tagsFromInput(active?.[0]||'').at(-1)?.toLowerCase()||'';
  q('#project-tags').replaceChildren(...[...filterTags()].filter(([key])=>!taken.has(key)&&key.startsWith(last)).map(([,tag])=>new Option(prefix+formatTag(tag))));
}
function patchFilters(folders){
  q('#project-filters').classList.toggle('hidden',!projects.length);
  const tags=filterTags();
  const picker=q('#tag-filters');
  const signature=JSON.stringify([...tags.keys()]);
  if(picker.dataset.signature!==signature){
    picker.replaceChildren(...[...tags].map(([key])=>{
      const button=document.createElement('button');button.className='tag';button.dataset.filterTag=key;return button;
    }));
    picker.dataset.signature=signature;
  }
  for(const button of picker.children){
    const key=button.dataset.filterTag;
    setText(button,tags.get(key));
    button.setAttribute('aria-pressed',String(selectedTags.has(key)));
  }
  const suggestions=q('#project-folders');
  const folderSignature=JSON.stringify(folders);
  if(suggestions.dataset.signature!==folderSignature){
    suggestions.replaceChildren(...folders.map(folder=>new Option(folder)));
    suggestions.dataset.signature=folderSignature;
  }
}
searchInput.addEventListener('input',()=>{saveFilters();render()});
async function load(){if(!accountsCache)await loadAccounts();try{const data=await api('/api/projects');projects=data.projects||[];render()}catch(e){q('#projects').innerHTML='<div class="empty-state"><b>'+t('Could not load projects')+'</b><p>'+esc(e.message)+'</p><button class="btn secondary" data-action="refresh">'+t('Try again')+'</button></div>'}}
function render(){
  const live=projects.filter(p=>p.status==='Running').length;
  setText(q('#summary'),projects.length?t('{live} of {total} running · Saved projects stored only on this machine',{live,total:projects.length}):t('Saved projects · stored only on this machine'));
  q('[data-action="start-all"]').disabled=bulkRunning||!projects.length||live===projects.length;
  q('[data-action="stop-all"]').disabled=bulkRunning||!live;
  patchRows();
}
/* Background refreshes only touch rows whose data changed, so hover, focus, menus, and scroll positions survive. */
const rowSignatures=new Map();
function patchRows(){
  const list=q('#projects');
  const groups=new Map();
  for(const p of projects){
    const folder=p.folder||'';
    if(!groups.has(folder))groups.set(folder,[]);
    groups.get(folder).push(p);
  }
  const folders=[...groups.keys()].filter(Boolean).sort((a,b)=>a.localeCompare(b));
  patchFilters(folders);
  if(!projects.length){if(!list.querySelector('.empty-state:not(.no-project-matches)')){list.innerHTML=emptyState();rowSignatures.clear()}return}
  list.querySelector('.empty-state:not(.no-project-matches),.skeleton')&&(list.innerHTML='');

  const search=searchInput.value.trim().toLowerCase();
  const matches=p=>(!search||[p.displayName,p.hostname,p.publicUrl].some(value=>value?.toLowerCase().includes(search)))
    &&[...selectedTags].every(key=>(p.tags||[]).some(tag=>tag.toLowerCase()===key));
  const existingRows=new Map(qa('[data-row]',list).map(el=>[el.dataset.row,el]));
  const sections=new Map(qa('[data-folder-group]',list).map(el=>[el.dataset.folderGroup,el]));
  let previousGroup=null,visibleCount=0;
  const place=(parent,element,previous)=>{
    if((previous?previous.nextElementSibling:parent.firstElementChild)!==element){
      parent.insertBefore(element,previous?previous.nextElementSibling:parent.firstElementChild);
    }
  };
  for(const folder of [...folders,...(groups.has('')?['']:[])]){
    const members=groups.get(folder),visible=members.filter(matches);
    if(!visible.length)continue;
    visibleCount+=visible.length;
    let parent=list;
    if(folders.length){
      const section=sections.get(folder)||createFolderSection(folder);
      sections.delete(folder);
      const live=members.filter(p=>p.status==='Running').length;
      const toggle=q('[data-toggle-folder]',section);
      const collapsed=collapsedFolders.has(folder);
      toggle.setAttribute('aria-expanded',String(!collapsed));
      setText(q('[data-folder-count]',section),t('{live}/{total} running',{live,total:members.length}));
      q('[data-action="start-all"]',section).disabled=bulkRunning||members.every(p=>['Running','Starting'].includes(p.status));
      q('[data-action="stop-all"]',section).disabled=bulkRunning||!live;
      place(list,section,previousGroup);
      previousGroup=section;
      parent=q('[data-folder-rows]',section);
      parent.hidden=collapsed;
    }
    let previous=null;
    for(const p of visible){
      const signature=JSON.stringify([p,busy[p.id]||'',projectErrors[p.id]||null,openDetails.has(p.id)]);
      let el=existingRows.get(p.id);
      existingRows.delete(p.id);
      if(!el||rowSignatures.get(p.id)!==signature){
        const holder=document.createElement('div');holder.innerHTML=row(p);const fresh=holder.firstElementChild;
        const oldDetails=el&&q('[data-details]',el),newDetails=q('[data-details]',fresh);
        if(oldDetails&&newDetails&&openDetails.has(p.id))newDetails.replaceWith(oldDetails);
        if(el)el.replaceWith(fresh);
        el=fresh;rowSignatures.set(p.id,signature);
      }
      place(parent,el,previous);
      previous=el;
    }
  }
  for(const [id,el] of existingRows){el.remove();rowSignatures.delete(id)}
  for(const section of sections.values())section.remove();
  const noMatches=q('.no-project-matches',list);
  if(!visibleCount&&!noMatches)list.insertAdjacentHTML('beforeend','<p class="no-project-matches empty-state">'+t('No matching tunnels')+'</p>');
  if(visibleCount&&noMatches)noMatches.remove();
  for(const id of openDetails)renderDetails(id);
}
function createFolderSection(folder){
  const section=document.createElement('section');
  section.dataset.folderGroup=folder;
  section.innerHTML='<div class="folder-head"><button class="btn ghost sm folder-toggle" data-toggle-folder><span class="folder-arrow" aria-hidden="true">▾</span><b>'+esc(folder||t('Ungrouped'))+'</b></button>'
    +'<span class="muted" data-folder-count></span>'
    +'<button class="btn secondary sm" data-action="start-all">'+t('Start folder')+'</button>'
    +'<button class="btn secondary sm" data-action="stop-all">'+t('Stop folder')+'</button></div><div data-folder-rows></div>';
  return section;
}
function emptyState(){return '<div class="empty-state"><h2>'+t('No tunnels yet')+'</h2><p>'+t('Share a local app with a temporary URL or connect your own domain.')+'</p><div class="choices"><button class="choice" data-new="quick">'+icon('bolt')+'<b>'+t('Quick Tunnel')+'</b><small>'+t('Temporary trycloudflare.com URL. No account needed.')+'</small></button><button class="choice" data-new="named">'+icon('globe')+'<b>'+t('Custom domain')+'</b><small>'+t('Your own hostname through a Cloudflare account.')+'</small></button></div></div>'}
function statusBadge(p){if(p.status==='Starting'&&!busy[p.id])return '<span class="badge"><span class="spinner" aria-hidden="true"></span>'+t('Starting…')+'</span>';if(busy[p.id])return '<span class="badge"><span class="spinner" aria-hidden="true"></span>'+esc(busy[p.id])+'</span>';if(p.status==='Running')return '<span class="badge success">'+t('Running')+'</span>';if(p.status==='Needs attention')return '<span class="badge warning">'+t('Needs attention')+'</span>';if(projectErrors[p.id])return '<span class="badge danger">'+t('Failed')+'</span>';return '<span class="badge">'+t('Stopped')+'</span>'}
function row(p){
  const isRunning=p.status==='Running',offline=isRunning&&p.edge&&p.edge!=='connected',dot=offline?'warn':isRunning?'ok':projectErrors[p.id]?'bad':p.status==='Needs attention'?'warn':'';
  const relink=p.status==='Needs attention'?'<form class="notice warning" data-relink-project="'+esc(p.id)+'"><label for="relink-'+esc(p.id)+'"><b>'+t('Project folder is missing')+'</b></label><div class="row-actions" style="margin-top:8px"><input id="relink-'+esc(p.id)+'" name="path" required value="'+esc(p.path)+'" style="flex:1 1 220px"><button type="submit" class="btn secondary sm">'+t('Relink folder')+'</button></div></form>':'';
  const url=p.publicUrl?'<a href="'+esc(p.publicUrl)+'" target="_blank" rel="noreferrer">'+esc(p.publicUrl.replace(/^https?:\/\//,''))+'</a><button class="copy" data-copy-url="'+esc(p.publicUrl)+'" aria-label="'+t('Copy URL')+'" title="'+t('Copy URL')+'">'+icon('copy')+'</button><span class="arrow">→</span>':(p.connect?'<span>'+esc(p.transport)+'://'+esc(p.hostname)+'</span><button class="copy" data-copy-url="'+esc(p.connect)+'" aria-label="'+t('Copy connect command')+'" title="'+t('Copy: {command}',{command:esc(p.connect)})+'">'+icon('copy')+'</button><span class="arrow">→</span>':p.kind==='named'&&p.hostname?'<span>'+esc(p.hostname)+'</span><span class="arrow">→</span>':'');
  const action=busy[p.id]||p.status==='Starting'?'<button class="btn secondary sm" disabled>'+esc(busy[p.id]||t('Starting…'))+'</button>':isRunning?'<button class="btn secondary sm" data-project="'+esc(p.id)+'" data-command="stop">'+icon('stop')+t('Stop')+'</button>':'<button class="btn primary sm" data-project="'+esc(p.id)+'" data-command="start">'+icon('play')+t('Start')+'</button>';
  const failure=projectErrors[p.id]&&!isRunning?'<div class="notice danger" role="alert"><b>'+esc(projectErrors[p.id].title)+'</b>'+esc(projectErrors[p.id].detail)+(projectErrors[p.id].code==='DNS_RECORD_EXISTS'?'<div class="row-actions" style="margin-top:8px"><button class="btn danger sm" data-project="'+esc(p.id)+'" data-command="replace-dns">'+t('Replace DNS record')+'</button></div>':projectErrors[p.id].code==='TUNNEL_NAME_CONFLICT'?'<div class="row-actions" style="margin-top:8px"><button class="btn danger sm" data-project="'+esc(p.id)+'" data-command="replace-tunnel">'+t('Replace old tunnel')+'</button><button class="btn secondary sm" data-action="edit" data-project="'+esc(p.id)+'">'+t('Edit tunnel name')+'</button></div>':'')+'</div>':'';
  const dnsNotice=isRunning&&p.dnsWarning?'<div class="notice warning" role="status"><b>'+esc(p.dnsWarning.reason)+'</b>'+esc(p.dnsWarning.fix)+'<div class="row-actions" style="margin-top:8px">'+(p.dnsWarning.code==='LOCAL_DNS_STALE'?'<button class="btn primary sm" data-action="dns-flush">'+icon('refresh')+t('Clear DNS cache')+'</button>':'')+'<button class="btn secondary sm" data-dns-check="'+esc(p.id)+'">'+t('Check again')+'</button></div></div>':'';
  return '<article class="row" data-row="'+esc(p.id)+'">'
   +'<div class="row-main"><i class="dot '+dot+'"></i><div class="row-text"><div class="row-title"><b>'+esc(p.displayName)+'</b><span class="tag">'+(p.kind==='named'?t('Custom domain'):t('Quick Tunnel'))+'</span>'+(p.accountLabel?'<span class="tag">'+esc(p.accountLabel)+'</span>':'')+(p.protected?'<span class="tag" title="'+t('Only listed emails can open the URL')+'">'+t('Email-protected')+'</span>':'')+(offline?'<span class="tag" title="'+t('The connector is running but has no connection to Cloudflare')+'">'+(p.edge==='connecting'?t('Connecting to Cloudflare…'):t('Connector not responding'))+'</span>':'')+(p.tags||[]).map(tag=>'<button class="tag" type="button" data-filter-tag="'+esc(tag)+'">'+esc(tag)+'</button>').join('')+'</div>'
   +'<div class="row-meta">'+url+'<code>'+esc(p.localUrl||p.path)+'</code></div></div></div>'
   +'<div class="row-side"><label class="autostart" title="'+t('Start this project when the background service launches')+'"><span class="switch"><input type="checkbox" data-autostart-project="'+esc(p.id)+'"'+(p.autoStart?' checked':'')+' aria-label="'+t('Start {name} with the service',{name:esc(p.displayName)})+'"><i aria-hidden="true"></i></span>'+t('Auto-start')+'</label>'+statusBadge(p)+action
   +'<div class="menu-anchor"><button class="btn ghost sm icon-only" data-row-menu="'+esc(p.id)+'" aria-label="'+t('More actions for {name}',{name:esc(p.displayName)})+'" aria-haspopup="menu">'+icon('more')+'</button></div></div>'
   +'<div class="row-extra">'+relink+failure+dnsNotice+'<div class="details hidden" data-details="'+esc(p.id)+'"></div></div></article>';
}
function rowMenu(p){const isRunning=p.status==='Running';return '<div class="menu" role="menu">'
  +(isRunning?'<button role="menuitem" data-project="'+esc(p.id)+'" data-command="restart">'+icon('rotate')+'<span>'+t('Restart')+'</span></button>':'')
  +'<button role="menuitem" data-project="'+esc(p.id)+'" data-command="retry">'+icon('refresh')+'<span>'+t('Retry setup')+'</span></button>'
  +'<button role="menuitem" data-action="details" data-project="'+esc(p.id)+'">'+icon('info')+'<span>'+(openDetails.has(p.id)?t('Hide details'):t('Details'))+'</span></button>'
  +(p.publicUrl?'<button role="menuitem" data-open-url="'+esc(p.publicUrl)+'">'+icon('external')+'<span>'+t('Open public URL')+'</span></button>':'')
  +(isRunning&&p.kind==='named'?'<button role="menuitem" data-dns-check="'+esc(p.id)+'">'+icon('globe')+'<span>'+t('Check DNS on this computer')+'</span></button>':'')
  +'<button role="menuitem" data-action="edit" data-project="'+esc(p.id)+'">'+icon('edit')+'<span>'+t('Edit')+'</span></button>'
  +'<hr><button role="menuitem" class="danger" data-project="'+esc(p.id)+'" data-command="delete">'+icon('trash')+'<span>'+t('Delete')+(p.kind==='named'&&p.hasTunnel?'<small>'+t('Also deletes the tunnel and DNS record')+'</small>':'')+'</span></button>'
  +(p.kind==='named'&&p.hasTunnel?'<button role="menuitem" class="danger" data-project="'+esc(p.id)+'" data-command="remove-local">'+icon('x')+'<span>'+t('Remove local only')+'<small>'+t('Cloudflare resources are kept')+'</small></span></button>':'')+'</div>'}

async function runCommand(id,command){
  const target=projects.find(x=>x.id===id)||{};
  if(command==='delete'&&!confirm(target.kind==='named'&&target.hasTunnel?(target.hostname?t('Delete {name}? The connector stops, and the Cloudflare tunnel and the DNS record for {hostname} are deleted, so the same names can be used again.',{name:target.displayName||t('this project'),hostname:target.hostname}):t('Delete {name}? The connector stops, and the Cloudflare tunnel is deleted, so the same name can be used again.',{name:target.displayName||t('this project')})):t('Delete {name}?',{name:target.displayName||t('this project')})))return;
  if(command==='remove-local'&&!confirm(t('Remove this project from the local dashboard only? The Cloudflare tunnel and DNS record are kept, so the same tunnel name cannot be reused until they are deleted.')))return;
  if(command==='replace-tunnel'&&!confirm(t('Delete the existing Cloudflare tunnel named {name} and create a new one? Anything still using that tunnel stops working.',{name:target.tunnelName||t('like this one')})))return;
  if(command==='replace-dns'&&!confirm(t('Replace the existing DNS record for {hostname}? It will point to the tunnel of this project; whatever it pointed to before stops receiving traffic.',{hostname:(projects.find(x=>x.id===id)||{}).hostname||t('this hostname')})))return;
  busy[id]={start:t('Starting…'),stop:t('Stopping…'),retry:t('Retrying…'),restart:t('Restarting…'),'remove-local':t('Removing…'),'delete':t('Deleting…'),'replace-dns':t('Updating DNS…'),'replace-tunnel':t('Replacing tunnel…')}[command]||t('Working…');delete projectErrors[id];render();
  try{const result=await api('/api/projects/'+encodeURIComponent(id)+'/'+command,{method:'POST',body:'{}'});if(result&&result.state==='failed'){projectErrors[id]=describeError(result.error);toast(projectErrors[id].title,'error')}else if(command==='delete'){delete projectErrors[id];openDetails.delete(id);toast(result&&result.warnings&&result.warnings.length?t('Deleted.')+' '+result.warnings.join(' '):t('Project deleted'),result&&result.warnings&&result.warnings.length?'error':'',result&&result.warnings&&result.warnings.length?10000:0)}else if(['start','restart','retry','replace-dns','replace-tunnel'].includes(command))toast(result&&result.localDns&&result.localDns.issue?t('Tunnel is running, but: {reason}',{reason:result.localDns.issue.reason}):t('Tunnel is running'),result&&result.localDns&&result.localDns.issue?'error':'',result&&result.localDns&&result.localDns.issue?10000:0)}
  catch(err){projectErrors[id]={title:err.message,detail:''};toast(err.message,'error')}
  finally{delete busy[id];await load()}
}

async function runBulkCommand(command,folder){
  if(bulkRunning)return;
  bulkRunning=true;
  render();
  try{
    const response=await api('/api/projects/'+command,{method:'POST',body:JSON.stringify({folder})});
    if(command==='start-all'){
      let failures=0;
      for(const {projectId,result} of response.results||[]){
        if(result.state==='failed'){
          projectErrors[projectId]=describeError(result.error);
          failures++;
        }else if(result.state==='succeeded')delete projectErrors[projectId];
      }
      if(failures)toast(failures===1?t('{n} tunnel could not start.',{n:failures}):t('{n} tunnels could not start.',{n:failures}),'error');
    }
  }catch(err){toast(err.message,'error')}
  finally{bulkRunning=false;await load()}
}

async function relinkProject(form){
  const input=form.elements.path;
  const path=input.value.trim();
  if(!path){toast(t('Enter the new project folder.'),'error');input.focus();return}
  const button=q('button[type="submit"]',form);
  if(button.disabled)return;
  button.disabled=true;
  try{
    await api('/api/projects/'+encodeURIComponent(form.dataset.relinkProject)+'/relink',{method:'POST',body:JSON.stringify({path})});
    toast(t('Project folder updated'));
    await load();
  }catch(err){toast(err.message,'error');input.focus()}
  finally{button.disabled=false}
}

async function flushDns(button){
  button.disabled=true;const label=button.innerHTML;button.innerHTML='<span class="spinner" aria-hidden="true"></span>'+t('Clearing DNS cache…');
  const currentResult=wizardResult;
  try{
    const r=await api('/api/dns/flush',{method:'POST',body:'{}'});
    const hostname=currentResult?.localDns?.hostname;
    const updated=hostname&&(r.results||[]).find(item=>item?.hostname===hostname);
    if(updated&&wizardResult===currentResult){
      wizardResult={...currentResult,localDns:updated};
      q('#result').innerHTML=resultHtml(wizardResult);
    }
    toast(r.warnings&&r.warnings.length?t('DNS cache cleared.')+' '+r.warnings.join(' '):t('DNS cache cleared.'),r.warnings&&r.warnings.length?'error':'',r.warnings&&r.warnings.length?10000:0)
  }
  catch(err){toast(err.message,'error',err.message.includes('cancelled')?0:12000)}
  finally{button.disabled=false;button.innerHTML=label;await load()}
}
async function checkDns(id,button){
  if(button&&!button.closest('.menu'))button.disabled=true;
  try{const r=await api('/api/projects/'+encodeURIComponent(id)+'/dns-check',{method:'POST',body:'{}'});toast(r.issue?r.issue.reason:r.state==='unknown'?t('Could not complete the DNS check. Check your network and try again.'):t('{hostname} resolves on this computer.',{hostname:r.hostname}),r.issue||r.state==='unknown'?'error':'',r.issue?8000:0)}
  catch(err){toast(err.message,'error')}
  finally{if(button)button.disabled=false;await load()}
}

async function renderDetails(id){
  const box=q('[data-details="'+CSS.escape(id)+'"]');if(!box)return;box.classList.remove('hidden');
  if(!box.innerHTML)box.innerHTML='<span class="muted"><span class="spinner" aria-hidden="true"></span>'+t('Loading details…')+'</span>';
  try{const project=await api('/api/projects/'+encodeURIComponent(id));const health=project.health||{},tunnel=project.tunnel||{};const p=projects.find(x=>x.id===id)||{};
    const origin=tunnel.origin||{};const originText=[origin.httpHostHeader&&'Host: '+origin.httpHostHeader,origin.originServerName&&t('TLS name: {name}',{name:origin.originServerName}),origin.noTLSVerify&&t('any certificate'),origin.allowPrivateNetwork&&t('non-localhost allowed')].filter(Boolean).join(' · ');
    let html='<div class="kv"><span>'+t('Local process')+'</span><b>'+esc(health.localProcess||t('unknown'))+'</b><span>'+t('Cloudflare connector')+'</span><b>'+esc(health.cloudflareConnector||t('unknown'))+'</b><span>'+t('Project folder')+'</span><code>'+esc(project.path)+'</code>'+(tunnel.name?'<span>'+t('Tunnel')+'</span><code>'+esc(tunnel.name)+'</code>':'')+(originText?'<span>'+t('Origin options')+'</span><span>'+esc(originText)+'</span>':'')+((tunnel.allowedEmails||[]).length?'<span>'+t('Who can open it')+'</span><span>'+esc(tunnel.allowedEmails.join(', '))+'</span>':'')+(tunnel.kind==='named'?'<span>'+t('Offline page')+'</span><span>'+(p.offlinePage?t('On: shown when the tunnel is down'):t('Off')+' <span class="hint">'+t('(Edit to turn on)')+'</span>')+'</span><span>'+t('Cloudflare cache')+'</span><span>'+(p.noCache?t('Off for this hostname (No cache)'):t('Normal'))+'</span>'+'<span>'+t('Protection')+'</span><span>'+(p.waf?t('WAF presets on (see Edit)'):t('None'))+'</span>':'')+(project.logFile?'<span>'+t('Log file')+'</span><code>'+esc(project.logFile)+'</code>':'')+'</div>';
    if(p.publicUrl){const qr=await qrFor(id,p.publicUrl);if(qr)html+='<div class="qr">'+qr+'<span class="hint">'+t('Scan to open {url} on a phone.',{url:esc(p.publicUrl)})+'</span></div>'}
    html+='<div class="tools">'+(p.status==='Running'?'<button type="button" class="btn secondary sm" data-action="diag" data-project="'+esc(id)+'">'+t('Collect diagnostics')+'</button>':'')+(tunnel.kind==='named'&&tunnel.uuid?'<button type="button" class="btn secondary sm" data-action="cleanup" data-project="'+esc(id)+'" title="'+t('Removes connections Cloudflare still lists after a crash. A running connector reconnects by itself.')+'">'+t('Clean up stale connections')+'</button>':'')+'</div>';
    if(tunnel.kind==='named'&&tunnel.uuid)html+=connectorsHtml(id)+networkHtml(id);
    if(tunnel.kind==='named'&&tunnel.hostname)html+=trafficHtml(id);
    if((project.events||[]).length)html+='<ul class="history" aria-label="'+t('Recent activity')+'">'+project.events.slice(0,8).map(ev=>'<li><time datetime="'+esc(ev.createdAt)+'">'+esc(new Date(ev.createdAt).toLocaleString())+'</time><b>'+esc(ev.title)+'</b> '+esc(ev.message)+'</li>').join('')+'</ul>';
    if(tunnel.kind==='named')html+='<div class="setting"><div><b>'+t('Cloudflare account')+'</b><span>'+t('Changing it creates a new tunnel in that account on the next start.')+'</span></div><select data-project-account="'+esc(id)+'" data-current="'+esc(p.accountId||'')+'">'+accountOptions(p.accountId||'',true)+'</select></div>';
    html+='<pre aria-label="'+t('Connector logs')+'">'+esc(project.logs||t('No logs recorded.'))+'</pre>';
    if(box._html===html)return;
    // Keep the log view where the reader left it: pinned to the bottom if it was, otherwise unchanged.
    const pre=q('pre',box),atBottom=!pre||pre.scrollTop+pre.clientHeight>=pre.scrollHeight-4,offset=pre?pre.scrollTop:0,focused=box.contains(document.activeElement);
    if(focused&&box._html)return;
    box.innerHTML=html;box._html=html;const next=q('pre',box);if(next)next.scrollTop=atBottom?next.scrollHeight:offset}
  catch(e){box.innerHTML='<div class="notice danger">'+esc(e.message)+'</div>'}
}
/** Network routes are read from Cloudflare once each time Details opens, not on every 5-second refresh. */
const networkCache={};
const connectorsCache={};
/** Connectors Cloudflare lists for the tunnel: this computer, and any replica on another machine. */
function connectorsHtml(id){const c=connectorsCache[id];
  if(!c){connectorsCache[id]={loading:true};api('/api/projects/'+encodeURIComponent(id)+'/connectors').then(r=>{connectorsCache[id]={list:r.connectors||[]}},e=>{connectorsCache[id]={error:e.message}}).finally(()=>{if(openDetails.has(id))renderDetails(id)});return ''}
  if(c.loading)return '';
  if(c.error)return '<div class="kv"><span>'+t('Connectors')+'</span><span class="hint">'+t('Could not read them: {error}',{error:esc(c.error)})+'</span></div>';
  const rows=c.list.map(x=>'<b>'+(x.here?t('This computer'):t('Another machine'))+'</b> · '+(x.connections===1?t('{n} connection',{n:x.connections}):t('{n} connections',{n:x.connections}))+(x.colos.length?' <span class="hint">('+esc(x.colos.join(', '))+')</span>':'')+(x.here?'':' <span class="hint">'+esc([x.arch,x.version&&('cloudflared '+x.version),x.originIp].filter(Boolean).join(' · '))+'</span>'));
  const hint=c.list.some(x=>!x.here)?t('Cloudflare spreads requests over every connector.'):t('Keep the hostname up while this computer sleeps: run a second connector with <code>cftk replica</code>.');
  return '<div class="kv"><span>'+t('Connectors')+'</span><span>'+(rows.length?rows.join('<br>'):'<span class="hint">'+t('None running.')+'</span>')+'<br><span class="hint">'+hint+'</span></span></div>'}
function networkHtml(id){const n=networkCache[id];
  if(!n){networkCache[id]={loading:true};api('/api/projects/'+encodeURIComponent(id)+'/network').then(r=>{networkCache[id]={routes:(r.routes||[]).concat((r.hostnames||[]).map(h=>({network:h.hostname,comment:h.comment})))}},e=>{networkCache[id]={error:e.message}}).finally(()=>{if(openDetails.has(id))renderDetails(id)});return ''}
  if(n.loading)return '';
  if(n.error)return '<div class="kv"><span>'+t('Network routes')+'</span><span class="hint">'+t('Could not read them: {error}',{error:esc(n.error)})+'</span></div>';
  if(!n.routes.length)return '';
  return '<div class="kv"><span>'+t('Network routes')+'</span><span>'+n.routes.map(r=>'<code>'+esc(r.network)+'</code>'+(r.comment?' <span class="hint">'+esc(r.comment)+'</span>':'')).join('<br>')+'<br><span class="hint">'+t('Reachable by devices signed in to WARP. Change them with <code>cftk network</code>.')+'</span></span></div>'}
const trafficCache={};
function trafficHtml(id){const tc=trafficCache[id];const button='<button type="button" class="btn secondary sm" data-action="traffic" data-project="'+esc(id)+'"'+(tc&&tc.loading?' disabled':'')+'>'+(tc&&tc.loading?'<span class="spinner" aria-hidden="true"></span>'+t('Loading…'):tc&&tc.data?t('Refresh'):t('Show traffic (24h)'))+'</button>';
  if(!tc||(!tc.data&&!tc.error))return '<div class="traffic"><div class="traffic-head"><b>'+t('Traffic')+'</b>'+button+'</div><span class="hint">'+t('Requests, errors and data for this hostname, from Cloudflare. Needs an API token with Analytics → Read.')+'</span></div>';
  if(tc.error)return '<div class="traffic"><div class="traffic-head"><b>'+t('Traffic')+'</b>'+button+'</div><div class="notice danger">'+esc(tc.error)+'</div></div>';
  const s=tc.data,n=x=>Number(x).toLocaleString(),pct=r=>r?' ('+(r*100).toFixed(r<0.01?2:1)+'%)':'';
  if(!s.requests)return '<div class="traffic"><div class="traffic-head"><b>'+t('Traffic, last {hours}h',{hours:s.hours})+'</b>'+button+'</div><span class="hint">'+t('No requests reached Cloudflare for {hostname} in that time.',{hostname:esc(s.hostname)})+'</span></div>';
  const max=Math.max(...s.hourly.map(h=>h.count),1),w=Math.max(4,Math.floor(240/s.hourly.length));
  const bars=s.hourly.map((h,i)=>{const bh=h.count?Math.max(2,Math.round(h.count/max*40)):0;return '<rect x="'+(i*w)+'" y="'+(40-bh)+'" width="'+(w-1)+'" height="'+bh+'" rx="1"><title>'+esc(new Date(h.hour).toLocaleString([], {hour:'2-digit',minute:'2-digit',day:'numeric',month:'short'}))+': '+n(h.count)+'</title></rect>'}).join('');
  return '<div class="traffic"><div class="traffic-head"><b>'+t('Traffic, last {hours}h',{hours:s.hours})+'</b>'+button+'</div>'
    +'<div class="kv"><span>'+t('Requests')+'</span><b>'+n(s.requests)+'</b><span>'+t('Visits')+'</span><b>'+n(s.visits)+'</b><span>'+t('Data served')+'</span><b>'+esc(bytes(s.bytes))+'</b><span>'+t('Responses')+'</span><span>2xx '+n(s.classes['2xx'])+' · 3xx '+n(s.classes['3xx'])+' · 4xx '+n(s.classes['4xx'])+pct(s.clientErrorRate)+' · <b'+(s.serverErrorRate>0.05?' style="color:var(--danger)"':'')+'>5xx '+n(s.classes['5xx'])+pct(s.serverErrorRate)+'</b></span>'
    +(s.topErrors.length?'<span>'+t('Top errors')+'</span><span>'+s.topErrors.map(e=>esc(String(e.status))+' ×'+n(e.count)).join(', ')+'</span>':'')+'</div>'
    +'<svg class="spark" viewBox="0 0 '+(w*s.hourly.length)+' 40" preserveAspectRatio="none" role="img" aria-label="'+t('Requests per hour')+'">'+bars+'</svg><span class="hint">'+t('Per hour, oldest on the left. Updated {time}.',{time:esc(new Date(tc.at).toLocaleTimeString(boot.locale))})+'</span>'+trafficDetailsHtml(s.details,n)+'</div>'}
/** Where the errors come from and who visits: the findings first, since they say what to do. */
function trafficDetailsHtml(d,n){if(!d)return '';
  const share=r=>r>=0.995?'100%':r>=0.01?Math.round(r*100)+'%':'<1%';
  let html=d.findings.map(f=>'<div class="traffic-finding">'+esc(f)+'</div>').join('');
  if(d.errorPaths.length)html+='<div class="traffic-paths"><b>'+t('Paths that failed most')+'</b><table>'+d.errorPaths.slice(0,8).map(p=>'<tr><td class="status s'+String(p.status)[0]+'">'+esc(String(p.status))+'</td><td class="num">'+n(p.count)+'</td><td class="path" title="'+esc(p.path)+'">'+esc(p.path)+'</td></tr>').join('')+'</table></div>';
  html+='<div class="kv">';
  if(d.countries.length)html+='<span>'+t('Countries')+'</span><span>'+d.countries.map(c=>esc(c.country||'??')+' '+share(c.share)).join(' · ')+'</span>';
  if(d.origin)html+='<span>'+t('App response')+'</span><span>'+t('{p50} ms typical, {p95} ms for the slowest 5%',{p50:n(d.origin.p50),p95:n(d.origin.p95)})+'</span>';
  if(d.cacheHitRate!==undefined)html+='<span>'+t('Cloudflare cache')+'</span><span>'+t('{share} of cacheable requests served from cache',{share:share(d.cacheHitRate)})+'</span>';
  html+='<span>'+t('Verified bots')+'</span><span>'+(d.bots.total?n(d.bots.total)+' ('+d.bots.categories.map(b=>esc(b.category)+' '+n(b.count)).join(', ')+')':t('None'))+'</span>';
  return html+'</div>'}
function bytes(v){const u=['B','KB','MB','GB','TB'];let i=0;while(v>=1024&&i<u.length-1){v/=1024;i++}return (v>=10||i===0?Math.round(v):v.toFixed(1))+' '+u[i]}
async function loadTraffic(id){trafficCache[id]={...(trafficCache[id]||{}),loading:true,error:''};renderDetails(id);
  try{trafficCache[id]={data:await api('/api/projects/'+encodeURIComponent(id)+'/traffic?hours=24'),at:Date.now()}}
  catch(e){trafficCache[id]={error:e.message}}renderDetails(id)}
const qrCache=new Map();
async function qrFor(id,url){const key=id+' '+url;if(!qrCache.has(key)){try{qrCache.set(key,(await api('/api/projects/'+encodeURIComponent(id)+'/qr')).svg)}catch{return ''}}return qrCache.get(key)}
async function runTool(button,tool){const id=button.dataset.project,label=button.textContent;button.disabled=true;button.innerHTML='<span class="spinner" aria-hidden="true"></span>'+(tool==='diagnostics'?t('Collecting…'):t('Cleaning up…'));
  try{const r=await api('/api/projects/'+encodeURIComponent(id)+'/'+tool,{method:'POST',body:'{}'});toast(tool==='diagnostics'?t('Diagnostics saved to {file}',{file:r.file}):t('Stale connections removed'),undefined,tool==='diagnostics'?10000:undefined)}
  catch(e){toast(e.message,'error')}finally{button.disabled=false;button.textContent=label}}
function toggleDetails(id){if(openDetails.has(id)){openDetails.delete(id);delete networkCache[id];const box=q('[data-details="'+CSS.escape(id)+'"]');if(box){box.classList.add('hidden');box.innerHTML='';box._html=''}}else{openDetails.add(id);renderDetails(id)}}

/* ---------- edit ---------- */
let editId=null;
async function openEdit(id,trigger){closeMenus();const p=projects.find(x=>x.id===id);if(!p)return;let tunnel={};try{tunnel=(await api('/api/projects/'+encodeURIComponent(id))).tunnel||{}}catch{}editId=id;const f=q('#edit-form');f.reset();qa('#edit-form .field-error').forEach(el=>el.remove());qa('#edit-form [aria-invalid]').forEach(el=>el.setAttribute('aria-invalid','false'));const named=p.kind==='named';f.displayName.value=p.displayName||'';f.folder.value=p.folder||'';f.tags.value=(p.tags||[]).map(formatTag).join(', ');f.localUrl.value=p.localUrl||tunnel.localUrl||'';f.hostname.value=tunnel.hostname||p.hostname||'';f.tunnelName.value=tunnel.name||'';f.tunnelName.disabled=Boolean(tunnel.uuid);q('#e-tunnel-hint').textContent=tunnel.uuid?t('Cloudflare cannot rename an existing tunnel.'):t('Lowercase letters, numbers, and hyphens.');q('#edit-named').classList.toggle('hidden',!named);const origin=tunnel.origin||{};f.o_httpHostHeader.value=origin.httpHostHeader||'';f.o_originServerName.value=origin.originServerName||'';f.o_noTLSVerify.checked=Boolean(origin.noTLSVerify);f.o_allowPrivateNetwork.checked=Boolean(origin.allowPrivateNetwork);q('#edit-advanced').open=Object.keys(origin).length>0;f.allowedEmails.value=(tunnel.allowedEmails||[]).join(', ');q('#edit-protect').classList.toggle('hidden',named);editAccess=null;editOffline=null;editNoCache=null;editWaf=null;if(named){loadEditAccess(id);loadEditOffline(id);loadEditNoCache(id);loadEditWaf(id)}q('#edit-subtitle').textContent=p.status==='Running'?t('Saving restarts the running tunnel with the new settings.'):t('Changes apply the next time the tunnel starts.');const d=q('#edit');d._trigger=trigger;d.classList.add('open');d.setAttribute('aria-hidden','false');document.body.style.overflow='hidden';setTimeout(()=>f.localUrl.focus(),250)}
function closeEdit(){const d=q('#edit');if(!d.classList.contains('open')||q('#edit-save').disabled)return;d.classList.remove('open');d.setAttribute('aria-hidden','true');document.body.style.overflow='';if(d._trigger&&d._trigger.focus&&document.contains(d._trigger))d._trigger.focus();editId=null}
let editOffline=null;
async function loadEditOffline(id){const f=q('#edit-form'),box=q('#edit-offline'),hint=q('#e-offline-hint');f.offlineOn.checked=false;f.offlineOn.disabled=true;q('#e-offline-fields').classList.add('hidden');q('#e-offline-badge').innerHTML='';
  try{const o=await api('/api/projects/'+encodeURIComponent(id)+'/offline');if(editId!==id)return;
    editOffline={id,available:o.available,enabled:o.enabled,title:o.title||'',message:o.message||''};
    box.classList.toggle('hidden',!o.available&&!o.enabled&&/SSH, RDP/.test(o.reason||''));
    f.offlineOn.checked=o.enabled;f.offlineOn.disabled=!o.available&&!o.enabled;f.offlineTitle.value=o.title||'';f.offlineMessage.value=o.message||'';
    q('#e-offline-badge').innerHTML=o.enabled?'<span class="badge success">'+t('On')+'</span>':'';
    q('#e-offline-fields').classList.toggle('hidden',!o.enabled);
    if(!o.available&&o.reason)hint.textContent=o.reason}
  catch(err){hint.textContent=err.message}}
/** Applies offline-page changes after the project itself was saved. Returns warnings to show. */
async function saveEditOffline(id){const f=q('#edit-form');if(!editOffline||editOffline.id!==id||(!editOffline.available&&!editOffline.enabled))return[];
  const on=f.offlineOn.checked,title=f.offlineTitle.value.trim(),message=f.offlineMessage.value.trim();
  if(!on){if(!editOffline.enabled)return[];await api('/api/projects/'+encodeURIComponent(id)+'/offline/off',{method:'POST',body:'{}'});return[t('Offline page removed.')]}
  if(editOffline.enabled&&title===editOffline.title&&message===editOffline.message)return[];
  const r=await api('/api/projects/'+encodeURIComponent(id)+'/offline',{method:'POST',body:JSON.stringify({title,message})});return r.warnings||[]}
let editNoCache=null;
async function loadEditNoCache(id){const f=q('#edit-form'),hint=q('#e-nocache-hint');f.noCacheOn.checked=false;f.noCacheOn.disabled=true;q('#e-nocache-badge').innerHTML='';
  try{const c=await api('/api/projects/'+encodeURIComponent(id)+'/no-cache');if(editId!==id)return;editNoCache={id,available:c.available,enabled:c.enabled};
    q('#edit-nocache').classList.toggle('hidden',!c.available&&!c.enabled&&/SSH, RDP/.test(c.reason||''));
    f.noCacheOn.checked=c.enabled;f.noCacheOn.disabled=!c.available&&!c.enabled;q('#e-nocache-badge').innerHTML=c.enabled?'<span class="badge success">'+t('On')+'</span>':'';
    if(!c.available&&c.reason)hint.textContent=c.reason}
  catch(err){hint.textContent=err.message}}
async function saveEditNoCache(id){const f=q('#edit-form');if(!editNoCache||editNoCache.id!==id||(!editNoCache.available&&!editNoCache.enabled))return[];
  const on=f.noCacheOn.checked;if(on===editNoCache.enabled)return[];
  if(!on){await api('/api/projects/'+encodeURIComponent(id)+'/no-cache/off',{method:'POST',body:'{}'});return[]}
  const r=await api('/api/projects/'+encodeURIComponent(id)+'/no-cache',{method:'POST',body:'{}'});return (r.warnings||[]).filter(w=>!/^Browsers can still/.test(w))}
let editWaf=null;
function wafFormValue(){const f=q('#edit-form');return {blockScanners:f.wafScanners.checked,countries:f.wafCountries.value.split(/[\s,]+/).map(c=>c.trim().toUpperCase()).filter(Boolean),login:f.wafLogin.checked,paths:f.wafLoginPaths.value.split(/[\s,]+/).map(x=>x.trim()).filter(Boolean),requests:f.wafLoginRequests.value?Number(f.wafLoginRequests.value):10}}
function syncWafInputs(){const f=q('#edit-form'),off=!f.wafLogin.checked||f.wafLogin.disabled;f.wafLoginPaths.disabled=off;f.wafLoginRequests.disabled=off}
async function loadEditWaf(id){const f=q('#edit-form'),hint=q('#e-waf-hint');q('#e-waf-badge').innerHTML='';['wafScanners','wafCountries','wafLogin'].forEach(n=>f[n].disabled=true);f.wafScanners.checked=false;f.wafLogin.checked=false;f.wafCountries.value='';f.wafLoginPaths.value='';f.wafLoginRequests.value='';syncWafInputs();
  try{const w=await api('/api/projects/'+encodeURIComponent(id)+'/waf');if(editId!==id)return;
    q('#edit-waf').classList.toggle('hidden',!w.available&&!w.enabled&&/SSH, RDP/.test(w.reason||''));
    f.wafScanners.checked=w.blockScanners;f.wafCountries.value=w.countries.join(', ');f.wafLogin.checked=Boolean(w.loginLimit);f.wafLoginPaths.value=(w.loginLimit?w.loginLimit.paths:['/login','/admin/login']).join(', ');f.wafLoginRequests.value=w.loginLimit?w.loginLimit.requests:10;
    ['wafScanners','wafCountries','wafLogin'].forEach(n=>f[n].disabled=!w.available&&!w.enabled);syncWafInputs();
    q('#e-waf-badge').innerHTML=w.enabled?'<span class="badge success">'+t('On')+'</span>':'';
    q('#e-waf-login-hint').textContent=t('More than the limit within 10 seconds from one IP is blocked for 10 seconds.')+(w.loginLimitAlsoCovers.length?' '+t('Cloudflare\'s Free plan cannot limit one hostname, so these paths are also limited on {hostnames}.',{hostnames:w.loginLimitAlsoCovers.join(', ')}):'');
    if(!w.available&&w.reason)hint.textContent=w.reason;
    editWaf={id,available:w.available,enabled:w.enabled,initial:JSON.stringify(wafFormValue())}}
  catch(err){hint.textContent=err.message}}
async function saveEditWaf(id){if(!editWaf||editWaf.id!==id||(!editWaf.available&&!editWaf.enabled))return[];
  const v=wafFormValue();if(JSON.stringify(v)===editWaf.initial)return[];
  if(!v.blockScanners&&!v.countries.length&&!v.login){if(editWaf.enabled)await api('/api/projects/'+encodeURIComponent(id)+'/waf/off',{method:'POST',body:'{}'});return[]}
  const r=await api('/api/projects/'+encodeURIComponent(id)+'/waf',{method:'POST',body:JSON.stringify({blockScanners:v.blockScanners,countries:v.countries,loginLimit:v.login?{paths:v.paths,requests:v.requests}:null})});return r.warnings||[]}
let editAccess=null;
async function loadEditAccess(id){const f=q('#edit-form'),input=f.accessEmails,hint=q('#e-access-hint'),box=q('#e-access-clients');input.value='';input.disabled=true;box.innerHTML='';q('#e-access-badge').innerHTML='';hint.textContent=t('Loading Cloudflare Access…');
  try{const a=await api('/api/projects/'+encodeURIComponent(id)+'/access');if(editId!==id)return;let clients=[];
    if(a.available){try{clients=(await api('/api/accounts/'+encodeURIComponent(a.accountId)+'/access-clients')).clients||[]}catch(err){hint.textContent=err.message}}
    editAccess={id,available:a.available,protected:a.protected,emails:(a.emails||[]).join(', '),clients:[...(a.clients||[])].sort().join(',')};
    q('#e-access-badge').innerHTML=a.protected?'<span class="badge success">'+t('Protected')+'</span>':'<span class="badge">'+t('Public')+'</span>';
    input.value=editAccess.emails;input.disabled=!a.available;
    hint.textContent=a.available?t('Only these people can open the hostname, after a one-time PIN sent by email. Leave empty, with no service token ticked, to make it public.'):a.reason;
    if(a.available&&clients.length)box.innerHTML='<p class="hint" style="margin-top:var(--sp-2)">'+t('Service tokens allowed (CI and other machines send CF-Access-Client-Id/Secret):')+'</p>'+clients.map(c=>'<label class="check-line"><input type="checkbox" name="accessClient" value="'+esc(c.id)+'"'+((a.clients||[]).includes(c.id)?' checked':'')+'><span>'+esc(c.name)+'<br><span class="hint">'+esc(c.id)+(c.expiresAt?' · '+t('expires {date}',{date:esc(String(c.expiresAt).slice(0,10))}):'')+'</span></span></label>').join('');
    else if(a.available)box.innerHTML='<p class="hint" style="margin-top:var(--sp-2)">'+t('No service tokens yet. Create one with <code>cftk access token create NAME</code>.')+'</p>';
  }catch(err){if(editId===id)hint.textContent=err.message}}
/** Applies Access changes after the project itself was saved. Returns warnings to show. */
async function saveEditAccess(id){const f=q('#edit-form');if(!editAccess||editAccess.id!==id||!editAccess.available)return[];
  const emails=f.accessEmails.value.trim(),clients=qa('#e-access-clients input[name=accessClient]:checked').map(el=>el.value).sort();
  if(emails.split(/[\s,;]+/).filter(Boolean).join(', ')===editAccess.emails&&clients.join(',')===editAccess.clients)return[];
  if(!emails&&!clients.length){if(!editAccess.protected)return[];await api('/api/projects/'+encodeURIComponent(id)+'/access/off',{method:'POST',body:'{}'});return[t('Access protection removed; the hostname is public.')]}
  const r=await api('/api/projects/'+encodeURIComponent(id)+'/access',{method:'POST',body:JSON.stringify({emails,clients})});return r.warnings||[]}
async function saveEdit(){const f=q('#edit-form'),p=projects.find(x=>x.id===editId);if(!p)return closeEdit();const body={displayName:f.displayName.value,localUrl:f.localUrl.value,origin:originFromForm(f)};if(p.kind==='named'){body.hostname=f.hostname.value;if(!f.tunnelName.disabled)body.tunnelName=f.tunnelName.value}else body.allowedEmails=f.allowedEmails.value;qa('#edit-form .field-error').forEach(el=>el.remove());const button=q('#edit-save');button.disabled=true;button.innerHTML='<span class="spinner" aria-hidden="true"></span>'+t('Saving…');const id=editId;busy[id]=t('Saving…');render();
  try{const grouping=groupingFromForm(f),changes={};
    if(grouping.folder!==(p.folder||''))changes.folder=grouping.folder;
    if(JSON.stringify(grouping.tags)!==JSON.stringify(p.tags||[]))changes.tags=grouping.tags;
    if(changes.tags){const distinct=new Map(changes.tags.map(tag=>[tag.toLowerCase(),tag]));
      if(changes.tags.some(tag=>[...tag].length>32))throw new Error(t('Each tag must be at most 32 characters.'));
      if(distinct.size>10)throw new Error(t('A project can have at most 10 tags.'));
    }
    const r=await api('/api/projects/'+encodeURIComponent(id)+'/update',{method:'POST',body:JSON.stringify(body)});if(Object.keys(changes).length)await api('/api/projects/'+encodeURIComponent(id)+'/settings',{method:'POST',body:JSON.stringify(changes)});delete projectErrors[id];if(p.kind==='named'){try{r.warnings=[...(r.warnings||[]),...await saveEditAccess(id)]}catch(err){r.warnings=[...(r.warnings||[]),t('Access was not updated: {error}',{error:err.message})]}try{r.warnings=[...(r.warnings||[]),...await saveEditOffline(id)]}catch(err){r.warnings=[...(r.warnings||[]),t('The offline page was not updated: {error}',{error:err.message})]}try{r.warnings=[...(r.warnings||[]),...await saveEditNoCache(id)]}catch(err){r.warnings=[...(r.warnings||[]),t('No cache was not changed: {error}',{error:err.message})]}try{r.warnings=[...(r.warnings||[]),...await saveEditWaf(id)]}catch(err){r.warnings=[...(r.warnings||[]),t('Protection was not changed: {error}',{error:err.message})]}}if(r.result&&r.result.state==='failed'){projectErrors[id]=describeError(r.result.error);projectErrors[id].detail=[projectErrors[id].detail,...(r.warnings||[])].filter(Boolean).join(' ');toast(t('Saved, but the restart failed: {error}',{error:projectErrors[id].title}),'error')}else if(r.warnings&&r.warnings.length)toast(t('Saved.')+' '+r.warnings.join(' '),'error',10000);else toast(r.restarted?t('Saved and restarted'):t('Saved'));button.disabled=false;closeEdit()}
  catch(err){for(const issue of err.issues||[]){const el=issue.field&&f.elements[fieldName(issue.field)];if(el){el.setAttribute('aria-invalid','true');const hint=document.createElement('p');hint.className='hint field-error';hint.textContent=[issue.reason,issue.fix].filter(Boolean).join(' ');el.parentElement.append(hint)}}toast(err.message,'error')}
  finally{button.disabled=false;button.textContent=t('Save changes');delete busy[id];await load()}}

/* ---------- environment ---------- */
const checkFixes={'cloudflared':['cloudflared',t('Set the cloudflared path')],'Cloudflare accounts':['accounts',t('Connect an account')],'Launch at login':['general',t('Turn on')]};
function checkHtml(c){const dot=c.state==='passed'?'ok':c.state==='failed'?'bad':c.state==='warning'?'warn':'';const fix=c.state!=='passed'&&!c.scope&&checkFixes[c.name];return '<div class="check"><i class="dot '+dot+'"></i><div><b>'+(c.scope?esc(c.scope)+' · ':'')+esc(c.name)+'</b><span>'+esc(c.detail)+'</span>'+(c.fix&&c.state!=='passed'&&!c.action?'<span class="check-hint">'+esc(c.fix)+'</span>':'')+(fix?'<a href="#" class="check-fix" data-open-settings="'+fix[0]+'">'+esc(fix[1])+' →</a>':'')+(c.action&&c.state!=='passed'?'<button type="button" class="btn secondary sm check-action" data-action="doctor-fix" data-kind="'+esc(c.action.kind)+'" data-project="'+esc(c.action.projectId)+'" data-confirm="'+esc(c.action.confirm||'')+'">'+esc(c.action.label)+'</button>':'')+'</div></div>'}
/** One-click repairs offered by doctor. Each maps to a project endpoint that already exists. */
const fixEndpoints={cleanup:'cleanup-connections',retry:'retry','replace-dns':'replace-dns',restart:'restart',access:'access',offline:'offline','no-cache':'no-cache',waf:'waf/repair'};
async function doctorFix(button){const kind=button.dataset.kind,id=button.dataset.project,endpoint=fixEndpoints[kind];if(!endpoint||!id)return;
  if(button.dataset.confirm&&!confirm(button.dataset.confirm))return;
  const label=button.textContent;button.disabled=true;button.innerHTML='<span class="spinner" aria-hidden="true"></span>'+t('Working…');
  try{const r=await api('/api/projects/'+encodeURIComponent(id)+'/'+endpoint,{method:'POST',body:'{}'});
    if(r&&r.state==='failed'){const d=describeError(r.error);toast(d.title+(d.detail?': '+d.detail:''),'error',10000)}
    else{const warnings=(r&&r.warnings||[]).filter(w=>!/^Browsers can still|100,000 requests/.test(w));toast(warnings.length?t('Done.')+' '+warnings.join(' '):t('Done. Checking again…'),warnings.length?'error':'',warnings.length?10000:0)}
    load();await doctor(false,true)}
  catch(e){toast(e.message,'error',10000);button.disabled=false;button.textContent=label}}
/*
 * The check list stays short: problems get full rows with their fix and repair button; everything else is a
 * small chip per check, one line per group (this computer, each account, each project). The detail of a chip is
 * in its tooltip, and "Show details" brings back every row.
 */
let lastChecks=null,checksExpanded=false;
function chipHtml(c){const dot=c.state==='passed'?'ok':c.state==='failed'?'bad':c.state==='warning'?'warn':'';return '<span class="chip" title="'+esc(c.detail)+'"><i class="dot '+dot+'"></i>'+esc(c.name)+'</span>'}
function renderChecks(){const checks=lastChecks||[];if(!checks.length)return;
  const problem=c=>c.state==='failed'||c.state==='warning';
  const problems=checks.filter(problem),passed=checks.filter(c=>c.state==='passed').length,info=checks.length-passed-problems.length;
  const accountLabels=new Set(((accountsCache&&accountsCache.accounts)||[]).map(a=>a.label));
  const groups=[];const byScope={};
  for(const c of checks){const key=c.scope||'';if(!byScope[key]){byScope[key]={scope:c.scope,checks:[]};groups.push(byScope[key])}byScope[key].checks.push(c)}
  const section=(title,list)=>list.length?'<div class="check-group">'+(title?'<h4>'+title+'</h4>':'')+list.map(g=>'<div class="check-row"><span class="check-scope">'+esc(g.scope||t('This computer'))+'</span><span class="chips">'+g.checks.map(chipHtml).join('')+'</span></div>').join('')+'</div>':'';
  const summary='<div class="check-summary"><span><i class="dot ok"></i>'+t('{n} passed',{n:passed})+'</span>'+(problems.length?'<span><i class="dot '+(problems.some(c=>c.state==='failed')?'bad':'warn')+'"></i>'+(problems.length===1?t('{n} needs attention',{n:1}):t('{n} need attention',{n:problems.length}))+'</span>':'')+(info?'<span title="'+t('Not a problem: things that are off, not set up, or not running right now.')+'"><i class="dot"></i>'+t('{n} for information',{n:info})+'</span>':'')+'<button type="button" class="linklike" data-action="checks-expand">'+(checksExpanded?t('Hide details'):t('Show details'))+'</button></div>';
  const attention=problems.length?'<div class="check-attention">'+problems.map(checkHtml).join('')+'</div>':'';
  const body=checksExpanded?'<div class="checks-all">'+checks.map(checkHtml).join('')+'</div>':section('',groups.filter(g=>!g.scope))+section(t('Accounts'),groups.filter(g=>g.scope&&accountLabels.has(g.scope)))+section(t('Projects'),groups.filter(g=>g.scope&&!accountLabels.has(g.scope)));
  q('#checks').innerHTML=summary+attention+body}
/** Cloudflare limits, read on demand: each check asks Cloudflare about every account and zone. */
async function loadQuota(button){const label=button&&button.innerHTML;if(button){button.disabled=true;button.innerHTML='<span class="spinner" aria-hidden="true"></span>'+t('Checking…')}
  try{const r=await api('/api/quota');q('#quota').innerHTML=quotaHtml(r);q('#quota-checked').textContent=t('Checked {time}. Read only.',{time:new Date(r.checkedAt).toLocaleTimeString(boot.locale)})}
  catch(e){q('#quota').innerHTML='<div class="notice danger">'+esc(e.message)+'</div>'}
  finally{if(button){button.disabled=false;button.innerHTML=label}}}
function meter(used,limit,label){if(limit===undefined)return '<div class="meter-row"><span>'+esc(label)+'</span><span class="hint">'+t('{n} used',{n:used})+'</span></div>';
  const share=Math.min(1,used/limit),cls=used>=limit?'full':share>=0.8?'high':'';
  return '<div class="meter-row"><span>'+esc(label)+'</span><span class="meter '+cls+'" role="meter" aria-valuemin="0" aria-valuemax="'+limit+'" aria-valuenow="'+used+'" aria-label="'+esc(label)+'"><i style="width:'+Math.round(share*100)+'%"></i></span><b>'+used.toLocaleString()+' / '+limit.toLocaleString()+'</b></div>'}
function rulesMeter(u,label){if(u.error)return '<div class="meter-row"><span>'+esc(label)+'</span><span class="hint">'+t('Could not read: {error}',{error:esc(u.error)})+'</span></div>';return meter(u.used,u.limit,label+(u.ours?' '+t('({n} by cftk)',{n:u.ours}):''))}
function quotaHtml(r){if(!r.accounts.length)return '<p class="hint">'+t('No custom-domain projects yet, so nothing uses Cloudflare limits.')+'</p>';
  const feats=p=>[p.access&&'Access',p.offline&&t('Offline page'),p.noCache&&t('No cache'),p.waf&&'WAF'].filter(Boolean).map(f=>'<span class="badge">'+f+'</span>').join(' ')||'<span class="hint">—</span>';
  return r.accounts.map(a=>{let h='<div class="quota-account"><h3>'+esc(a.label)+'</h3>';
    if(a.error)return h+'<p class="hint">'+esc(a.error)+'</p></div>';
    if(a.workers&&a.workers.error)h+='<p class="hint">'+t('Worker requests today could not be read: {error}',{error:esc(a.workers.error)})+'</p>';
    else if(a.workers)h+=meter(a.workers.requests,a.workers.limit,t('Worker requests today (resets at midnight UTC)'));
    for(const z of a.zones){h+='<div class="quota-zone"><div class="quota-zone-head"><b>'+esc(z.name)+'</b><span class="hint">'+esc(z.planName||z.plan||'')+'</span></div>'
      +rulesMeter(z.customRules,t('WAF custom rules'))+rulesMeter(z.rateLimitRules,t('Rate limiting rules'))+rulesMeter(z.cacheRules,t('Cache Rules'))
      +(z.plan!=='free'?'<p class="hint">'+t('Limits depend on the plan; see Cloudflare\'s dashboard.')+'</p>':'')
      +z.warnings.map(w=>'<div class="traffic-finding">'+esc(w)+'</div>').join('')
      +'<table class="quota-projects">'+z.projects.map(p=>'<tr><td>'+esc(p.hostname)+'</td><td>'+feats(p)+'</td></tr>').join('')+'</table></div>'}
    h+=a.projects.map(p=>'<p class="hint">'+t('{hostname}: zone not found.',{hostname:esc(p.hostname)})+'</p>').join('')+a.warnings.map(w=>'<div class="traffic-finding">'+esc(w)+'</div>').join('');
    return h+'</div>'}).join('')}
/* Manual runs (from a button) get visible feedback: busy buttons, a summary toast, and the panel scrolled into view. */
async function doctor(manual,deep){
  const buttons=qa(deep?'[data-action="doctor-deep"]':'[data-action="doctor"]');
  if(manual)buttons.forEach(b=>{b.disabled=true;b._label=b.innerHTML;b.innerHTML='<span class="spinner" aria-hidden="true"></span>'+t('Checking…')});
  try{
    const data=await api('/api/doctor'+(deep?'?deep=1':''));
    lastChecks=data.checks;renderChecks();
    q('#env-checked').textContent=t('Last checked {time}.',{time:new Date().toLocaleTimeString(boot.locale)});
    const failed=data.checks.filter(c=>c.state==='failed'),attention=data.checks.filter(c=>c.state==='failed'||c.state==='warning');
    q('#env-banner').innerHTML=failed.length?'<div class="notice danger" role="alert"><b>'+esc(t('{names} needs attention',{names:failed.map(c=>c.name).join(', ')}))+'</b>'+esc(failed.map(c=>c.detail).join(' '))+'</div>':'';
    if(manual){
      const panel=q('#env-title').closest('.panel');panel.scrollIntoView({behavior:'smooth',block:'center'});panel.classList.remove('flash');void panel.offsetWidth;panel.classList.add('flash');
      toast(attention.length?(attention.length>1?t('{n} checks need attention: {names}',{n:attention.length,names:attention.map(c=>c.name).join(', ')}):t('1 check needs attention: {names}',{names:attention.map(c=>c.name).join(', ')})):t('All {n} checks passed',{n:data.checks.length}),failed.length?'error':'');
    }
  }catch(e){toast(e.message,'error')}
  finally{if(manual)buttons.forEach(b=>{b.disabled=false;if(b._label)b.innerHTML=b._label})}
}

/* ---------- menus ---------- */
function closeMenus(){qa('.menu').forEach(m=>{if(m.id==='new-menu')m.hidden=true;else m.remove()});qa('[data-row-menu][aria-expanded="true"],[data-action="new-menu"][aria-expanded="true"]').forEach(b=>b.setAttribute('aria-expanded','false'));openMenu=null;if(streamRenderPending)queueMicrotask(renderStreamProjects)}
function toggleNewMenu(button){const menu=q('#new-menu');const open=menu.hidden;closeMenus();if(open){menu.hidden=false;button.setAttribute('aria-expanded','true');openMenu=menu;menu.querySelector('button').focus()}}
function toggleRowMenu(button){const id=button.dataset.rowMenu;const already=button.parentElement.querySelector('.menu');closeMenus();if(already)return;const p=projects.find(x=>x.id===id);if(!p)return;button.insertAdjacentHTML('afterend',rowMenu(p));openMenu=button.nextElementSibling;button.setAttribute('aria-expanded','true');openMenu.querySelector('button').focus()}

/* ---------- create wizard ---------- */
let wizardResult=null;
function openWizard(nextMode,trigger){closeMenus();mode=nextMode;stage=0;plan=null;wizardResult=null;wizardTrigger=trigger;q('#setup-form').reset();q('#advanced').open=false;delete q('[name=tunnelName]').dataset.edited;qa('#setup-form .field-error').forEach(el=>el.remove());qa('#setup-form [aria-invalid]').forEach(el=>el.setAttribute('aria-invalid','false'));q('[name=projectPath]').value=boot.cwd;q('[name=localUrl]').value='http://127.0.0.1:8000';q('#named-fields').classList.toggle('hidden',mode!=='named');q('#named-notice').classList.toggle('hidden',mode!=='named');q('#quick-protect').classList.toggle('hidden',mode==='named');q('#wizard-title').textContent=mode==='named'?t('Set up a custom domain'):t('Create a Quick Tunnel');q('#wizard-subtitle').textContent=mode==='named'?t('Your own hostname through a Cloudflare account'):t('No Cloudflare login required');if(mode==='named')fillAccountSelect();showStage();const drawer=q('#wizard');drawer.classList.add('open');drawer.setAttribute('aria-hidden','false');document.body.style.overflow='hidden';q('.drawer-panel',drawer).focus();setTimeout(()=>q('[name=displayName]').focus(),250)}
function closeWizard(){if(running)return;wizardResult=null;const drawer=q('#wizard');drawer.classList.remove('open');drawer.setAttribute('aria-hidden','true');document.body.style.overflow='';if(wizardTrigger?.focus)wizardTrigger.focus();wizardTrigger=null}
function canClose(target){if(running)return false;const overlay=q('#wizard .drawer-overlay');return target===overlay||Boolean(target.closest?.('#wizard [data-close]'))}
function showStage(){q('#fields').classList.toggle('hidden',stage!==0);q('#review').classList.toggle('hidden',stage!==1);q('#running').classList.toggle('hidden',stage!==2);qa('.stepper li').forEach((el,i)=>el.classList.toggle('active',i<=stage));q('#continue').textContent=stage===0?t('Review changes'):stage===1?t('Confirm and run'):t('Done');q('#continue').disabled=stage===2&&running}
function originFromForm(f){const origin={};for(const name of ['httpHostHeader','originServerName']){const v=String(f.elements['o_'+name].value||'').trim();if(v)origin[name]=v}for(const name of ['noTLSVerify','allowPrivateNetwork'])if(f.elements['o_'+name].checked)origin[name]=true;return origin}
function fieldName(field){return field==='hostname'?'tunnelName':['httpHostHeader','originServerName','noTLSVerify','allowPrivateNetwork'].includes(field)?'o_'+field:field}
function values(){const data=Object.fromEntries(new FormData(q('#setup-form')));for(const k of Object.keys(data))if(k.startsWith('o_'))delete data[k];const origin=originFromForm(q('#setup-form'));if(Object.keys(origin).length)data.origin=origin;if(mode!=='quick'||!String(data.allowedEmails||'').trim())delete data.allowedEmails;const zone=(q('#account-select').selectedOptions[0]?.dataset.zone||String(data.zone||'')).trim().toLowerCase().replace(/^\.+/,'');delete data.zone;if(mode==='named')data.hostname=data.tunnelName&&zone?data.tunnelName+'.'+zone:'';else{delete data.tunnelName;delete data.accountId}return {...data,...groupingFromForm(q('#setup-form')),profile:data.profile||'custom'}}
function reveal(el){const box=el.closest('details');if(box)box.open=true;return el}
function validate(data){let first=null;const mark=(name,bad)=>{const el=q('#setup-form [name='+name+']');el.setAttribute('aria-invalid',bad?'true':'false');if(bad&&!first)first=el};mark('displayName',!data.displayName);mark('localUrl',!/^https?:\/\//.test(data.localUrl||''));mark('projectPath',!String(data.projectPath||'').trim());if(mode==='named'){mark('tunnelName',!data.tunnelName);mark('zone',!data.hostname&&Boolean(data.tunnelName))}if(first){reveal(first).focus();throw new Error(mode==='named'&&!data.hostname?t('Enter a subdomain and a domain.'):t('Check the highlighted fields.'))}}
function resultHtml(result){let html='';if(result&&result.state==='succeeded'){html='<div class="notice info"><b>'+icon('check')+' '+(mode==='named'?t('Connector started'):t('Quick Tunnel URL assigned'))+'</b>'+(result.publicUrl?'<div class="url-line"><a href="'+esc(result.publicUrl)+'" target="_blank" rel="noreferrer">'+esc(result.publicUrl)+'</a><button type="button" class="btn secondary sm" data-copy-url="'+esc(result.publicUrl)+'">'+icon('copy')+t('Copy URL')+'</button></div>':'')+'</div>'+(result.localDns&&result.localDns.issue?'<div class="notice warning" role="status"><b>'+esc(result.localDns.issue.reason)+'</b>'+esc(result.localDns.issue.fix)+(result.localDns.issue.code==='LOCAL_DNS_STALE'?'<div class="row-actions" style="margin-top:8px"><button type="button" class="btn primary sm" data-action="dns-flush">'+icon('refresh')+t('Clear DNS cache')+'</button></div>':'')+'</div>':'')}else{const d=describeError(result&&result.error);html='<div class="notice danger"><b>'+esc(d.title)+'</b>'+esc(d.detail)+'</div>'}return html+'<details><summary>'+t('Technical details')+'</summary><pre>'+esc(JSON.stringify(result,null,2))+'</pre></details>'}
function markIssues(issues){let first=null;for(const issue of issues||[]){const el=issue.field&&q('#setup-form [name='+fieldName(issue.field)+']');if(el){reveal(el);el.setAttribute('aria-invalid','true');const box=el.closest('.field')||el.parentElement;let hint=box.querySelector('.field-error');if(!hint){hint=document.createElement('p');hint.className='hint field-error';box.append(hint)}hint.textContent=[issue.reason,issue.fix].filter(Boolean).join(' ');first=first||el}}first?.focus()}
function slug(value){return String(value||'').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g,'').replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,63)}
async function next(){try{if(stage===0){const data=values();qa('#setup-form .field-error').forEach(el=>el.remove());validate(data);try{plan=await api('/api/plans/'+mode,{method:'POST',body:JSON.stringify(data)})}catch(err){markIssues(err.issues);throw err}q('#effects').innerHTML=plan.effects.map(x=>'<li>'+esc(x)+'</li>').join('');q('#plan-warnings').innerHTML=(plan.warnings||[]).map(w=>'<div class="notice warning" role="note">'+esc(w)+'</div>').join('');stage=1;showStage()}else if(stage===1){stage=2;running=true;showStage();q('#result').innerHTML='<span><span class="spinner" aria-hidden="true"></span>'+t('Running validated workflow…')+'</span>';const result=await api('/api/execute',{method:'POST',body:JSON.stringify({planId:plan.id,confirmations:plan.confirmations})});wizardResult=result;q('#result').innerHTML=resultHtml(result);if(result.state==='failed'&&result.projectId)projectErrors[result.projectId]=describeError(result.error);await load()}else closeWizard()}catch(e){if(stage===2)q('#result').innerHTML=resultHtml({state:'failed',error:{title:e.message}});toast(e.message,'error')}finally{if(stage===2){running=false;showStage()}}}

${settingsPanelScript}

/* ---------- events ---------- */
document.addEventListener('click',async e=>{
  if(canClose(e.target)){closeWizard();return}
  if(e.target.closest?.('[data-close-edit]')){e.preventDefault();return closeEdit()}
  const btn=e.target.closest('button,a');
  if(openMenu&&!e.target.closest('.menu')&&!(btn&&(btn.dataset.rowMenu||btn.dataset.action==='new-menu')))closeMenus();
  if(!btn)return;
  if(btn.dataset.action==='new-menu')return toggleNewMenu(btn);
  if(btn.dataset.rowMenu)return toggleRowMenu(btn);
  if(btn.dataset.new)return openWizard(btn.dataset.new,btn);
  if(btn.id==='continue'){e.preventDefault();return next()}
  if(btn.dataset.copyUrl!==undefined){e.preventDefault();return copy(btn.dataset.copyUrl)}
  if(btn.dataset.openUrl){closeMenus();return window.open(btn.dataset.openUrl,'_blank','noreferrer')}
  if(btn.dataset.action==='refresh')return load();
  if(btn.dataset.action==='doctor')return doctor(true);
  if(btn.dataset.action==='doctor-deep')return doctor(true,true);
  if(btn.dataset.action==='doctor-fix')return doctorFix(btn);
  if(btn.dataset.action==='quota')return loadQuota(btn);
  if(btn.dataset.action==='checks-expand'){checksExpanded=!checksExpanded;return renderChecks()}
  if(btn.dataset.action==='dns-flush'){e.preventDefault();return flushDns(btn)}
  if(btn.dataset.dnsCheck){closeMenus();return checkDns(btn.dataset.dnsCheck,btn)}
  if(btn.dataset.filterTag!==undefined)return toggleTag(btn.dataset.filterTag);
  const folder=btn.closest('[data-folder-group]')?.dataset.folderGroup;
  if(btn.hasAttribute('data-toggle-folder')){
    if(collapsedFolders.has(folder))collapsedFolders.delete(folder);else collapsedFolders.add(folder);
    saveFilters();return render();
  }
  if(btn.dataset.action==='start-all'||btn.dataset.action==='stop-all')return runBulkCommand(btn.dataset.action,folder);
  if(btn.dataset.action==='details'&&btn.dataset.project){closeMenus();return toggleDetails(btn.dataset.project)}
  if(btn.dataset.action==='diag'&&btn.dataset.project)return runTool(btn,'diagnostics');
  if(btn.dataset.action==='traffic'&&btn.dataset.project)return loadTraffic(btn.dataset.project);
  if(btn.dataset.action==='cleanup'&&btn.dataset.project)return runTool(btn,'cleanup-connections');
  if(btn.dataset.action==='edit'&&btn.dataset.project)return openEdit(btn.dataset.project,q('[data-row-menu="'+CSS.escape(btn.dataset.project)+'"]'));
  if(btn.id==='edit-save'){e.preventDefault();return saveEdit()}
  if(btn.dataset.project&&btn.dataset.command){closeMenus();return runCommand(btn.dataset.project,btn.dataset.command)}
});
document.addEventListener('submit',async e=>{if(e.target.dataset.relinkProject){e.preventDefault();await relinkProject(e.target)}});
document.addEventListener('focusin',e=>{if(e.target.name==='tags')updateTagSuggestions(e.target)});
document.addEventListener('input',e=>{const el=e.target;if(el.name==='tags')updateTagSuggestions(el);if(el.name==='tunnelName'){const clean=el.value.toLowerCase().replace(/[^a-z0-9-]/g,'-');if(clean!==el.value)el.value=clean;el.dataset.edited='true'}if(el.name==='displayName'){const tunnel=q('[name=tunnelName]');if(tunnel&&!tunnel.dataset.edited)tunnel.value=slug(el.value)}if(el.name==='zone')el.value=el.value.toLowerCase().replace(/\s/g,'');if(el.getAttribute('aria-invalid')==='true'){el.setAttribute('aria-invalid','false');(el.closest('.field')||el.parentElement).querySelector('.field-error')?.remove()}});
document.addEventListener('change',async e=>{const el=e.target;if(el.id==='account-select')return updateZone();if(el.name==='offlineOn'){q('#e-offline-fields').classList.toggle('hidden',!el.checked);return}if(el.name==='wafLogin')return syncWafInputs();try{if(el.dataset.setting)return saveSetting(el);if(el.hasAttribute('data-autostart'))return changeAutostart(el);if(el.dataset.autostartProject){await api('/api/projects/'+encodeURIComponent(el.dataset.autostartProject)+'/settings',{method:'POST',body:JSON.stringify({autoStart:el.checked})});toast(el.checked?t('Starts with the service'):t('Auto-start off'));const p=projects.find(x=>x.id===el.dataset.autostartProject);if(p)p.autoStart=el.checked;return}if(el.dataset.projectAccount){const id=el.dataset.projectAccount;const body={accountId:el.value};try{await api('/api/projects/'+encodeURIComponent(id)+'/settings',{method:'POST',body:JSON.stringify(body)})}catch(err){if(!/Confirm/.test(err.message))throw err;if(!confirm(err.message+' '+t('Continue?'))){el.value=el.dataset.current;return}await api('/api/projects/'+encodeURIComponent(id)+'/settings',{method:'POST',body:JSON.stringify({...body,confirmNewTunnel:true})})}toast(t('Account updated. Start the project to create its tunnel there.'));load()}}catch(err){toast(err.message,'error');if(el.type==='checkbox')el.checked=!el.checked;if(el.dataset.projectAccount)el.value=el.dataset.current}});
document.addEventListener('keydown',e=>{if(e.key!=='Escape')return;if(openMenu){const owner=openMenu.previousElementSibling;closeMenus();owner?.focus?.();return}if(q('#edit').classList.contains('open')){closeEdit();return}if(q('#wizard').classList.contains('open')&&!running)closeWizard();else if(q('#settings').classList.contains('open'))closeSettings()});
document.addEventListener('keydown',e=>{if(!openMenu||!['ArrowDown','ArrowUp'].includes(e.key))return;const items=qa('button',openMenu);const index=items.indexOf(document.activeElement);const nextIndex=(index+(e.key==='ArrowDown'?1:-1)+items.length)%items.length;items[nextIndex].focus();e.preventDefault()});

document.addEventListener('visibilitychange',()=>{if(!document.hidden&&token&&!streamLive)load().then(schedulePoll)});
api('/api/session').then(x=>{token=x.confirmationToken;load().then(connectStream);doctor();const params=new URLSearchParams(location.search);if(params.get('settings')){openSettings(params.get('settings'));params.delete('settings');history.replaceState(null,'',location.pathname+(params.size?'?'+params:'')+location.hash)}}).catch(e=>toast(e.message,'error'));
/* Refresh every 10s, or every 2s while a tunnel is starting; the delay is chosen after each load. */
function setText(el,value){if(el&&el.textContent!==value)el.textContent=value}
/* Updates arrive from /api/stream only when something changes. Polling is a fallback while the stream is down. */
let streamLive=false,streamRenderPending=false;
function renderStreamProjects(){
  if(!streamRenderPending||openMenu)return;
  streamRenderPending=false;
  render();
}
function connectStream(){
  if(!window.EventSource)return schedulePoll();
  const source=new EventSource('/api/stream');
  source.addEventListener('open',()=>{streamLive=true});
  source.addEventListener('error',()=>{streamLive=false;schedulePoll()});
  source.addEventListener('projects',event=>{try{projects=JSON.parse(event.data).projects||[];streamRenderPending=true;renderStreamProjects()}catch{}});
}
function schedulePoll(){clearTimeout(schedulePoll.timer);if(streamLive)return;schedulePoll.timer=setTimeout(async()=>{if(streamLive)return;if(!document.hidden&&!Object.keys(busy).length&&!openMenu)await load();schedulePoll()},projects.some(p=>p.status==='Starting')?2000:10000)}
/* Connector logs are not part of the stream; refresh them every 5s only while a Details panel is open. */
setInterval(()=>{if(!document.hidden)for(const id of openDetails)renderDetails(id)},5000)
`;

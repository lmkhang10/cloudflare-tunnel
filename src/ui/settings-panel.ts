// Runs in the dashboard's inline script. Its helpers share the local API client and dialog state.
export const settingsPanelScript = String.raw`
const settingsTabs = [
  ['general', 'General'], ['tunnels', 'Tunnels'], ['accounts', 'Accounts'],
  ['cloudflared', 'Connector'], ['notifications', 'Notifications'], ['updates', 'Updates'],
];
const settingDependencies = {
  maxRestartAttempts: 'autoRestartOnCrash',
  updateCheckIntervalHours: 'checkForUpdates',
  autoInstallUpdates: 'checkForUpdates',
};
let settingsTab = 'general', settingsRender = 0;

function openSettings(tab, trigger) {
  closeMenus();
  if (tab) settingsTab = settingsTabs.some(([id]) => id === tab) ? tab : 'general';
  const drawer = q('#settings');
  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  document.body.style.overflow = 'hidden';
  q('.drawer-panel', drawer).focus();
  drawer._trigger = trigger;
  void renderSettings();
}

function closeSettings() {
  settingsRender++;
  const drawer = q('#settings');
  drawer.classList.remove('open');
  drawer.setAttribute('aria-hidden', 'true');
  document.body.style.overflow = '';
  drawer._trigger?.focus?.();
  accountsCache = null;
  void load();
}

function settingRow(label, hint, control, isToggle = false) {
  const tag = isToggle ? 'label' : 'div';
  return '<'+tag+' class="setting'+(isToggle ? ' setting-toggle' : '')+'"><span><b>'+esc(label)+'</b>'
    +(hint ? '<span>'+esc(hint)+'</span>' : '')+'</span>'+control+'</'+tag+'>';
}

function switchControl(attrs, checked) {
  return '<span class="switch"><input type="checkbox" '+attrs+(checked ? ' checked' : '')+'><i aria-hidden="true"></i></span>';
}

function settingsFields(data, keys, extra = {}) {
  return keys.map(key => {
    const def = data.definitions.find(item => item.key === key);
    if (!def) return '';
    const { values } = data;
    const value = values[key];
    const dependency = settingDependencies[key];
    const controlAttrs = 'data-setting="'+esc(key)+'" data-saved="'+esc(value)+'" aria-label="'+esc(def.label)+'"'
      +(dependency ? ' data-requires-setting="'+dependency+'"'+(values[dependency] ? '' : ' disabled') : '');
    let control;
    if (def.type === 'boolean') control = switchControl(controlAttrs, value);
    else if (def.type === 'enum') control = '<select '+controlAttrs+'>'+def.values.map(option => '<option'+(option === value ? ' selected' : '')+'>'+esc(option)+'</option>').join('')+'</select>';
    else if (def.type === 'integer') control = '<input type="number" '+controlAttrs+' min="'+esc(def.min)+'" max="'+esc(def.max)+'" step="1" value="'+esc(value)+'">';
    else control = '<input type="text" '+controlAttrs+' value="'+esc(value)+'" placeholder="Auto-detect">';
    return settingRow(def.label, extra[key] || def.hint, control, def.type === 'boolean');
  }).join('');
}

function settingsGroup(title, content) {
  return '<section class="settings-group"><h3>'+esc(title)+'</h3>'+content+'</section>';
}

function desktopAvailable(data) {
  return boot.shell === 'desktop' || Boolean(data.capabilities?.desktopInstalled);
}

const installDesktopHint = '<p class="hint">Run <code>cftunnel tray</code> to install and open the desktop app.</p>';

async function generalSettings(data) {
  let service;
  if (boot.daemon) {
    const activePort = location.port || '80';
    const portField = settingsFields(data, ['uiPort'], {
      uiPort: 'Active port: '+activePort+'. Enter 0 to pick a port automatically. A saved port applies after the service restarts.',
    });
    let login = '';
    if (data.capabilities?.platform === 'darwin') {
      try { login = await autostartBlock(); }
      catch (error) { login = '<div class="notice warning">'+esc(error.message)+'</div>'; }
    }
    service = settingsGroup('Background service', portField + login
      +'<details class="settings-service-actions"><summary>Service actions</summary><p class="hint">Stopping the service disconnects all running tunnels.</p><button class="btn danger sm" data-service="shutdown">Stop the service</button></details>');
  } else {
    service = settingsGroup('Foreground session', '<p class="hint">Run <code>cftunnel daemon start</code> to manage a background service and its startup settings.</p>');
  }
  const desktopKeys = [
    ...(boot.daemon ? ['trayEnabled', 'openWindowOnLaunch'] : []),
    ...(data.capabilities?.platform === 'darwin' ? ['showDockIcon'] : []),
  ];
  return service + (desktopAvailable(data)
    ? (desktopKeys.length ? settingsGroup('Desktop app', settingsFields(data, desktopKeys)) : '')
    : settingsGroup('Desktop app', installDesktopHint));
}

async function autostartBlock() {
  const state = await api('/api/autostart');
  if (!state.supported) return '';
  const control = switchControl('data-autostart data-saved="'+state.enabled+'" data-loaded="'+state.loaded+'" aria-label="Launch at login"', state.enabled);
  return settingRow('Launch at login', state.detail, control, true)
    +(state.stale ? '<button class="btn secondary sm" data-autostart-repair'+(state.loaded ? ' data-loaded="true"' : '')+'>Repair login item</button>' : '');
}

function tunnelSettings(data) {
  if (!boot.daemon) return '<p class="hint">Project auto-start and crash recovery apply to the background service.</p>';
  return settingsGroup('When the service starts', settingsFields(data, ['restoreTunnelsOnLaunch']))
    + settingsGroup('After a connector stops unexpectedly', settingsFields(data, ['autoRestartOnCrash', 'maxRestartAttempts'], {
      maxRestartAttempts: 'Used when automatic restart is on.',
    }));
}

async function connectorSettings(data) {
  const { cloudflared: version = {} } = await api('/api/updates');
  const pathLabel = data.capabilities?.connectorPath ?? (data.capabilities ? 'Executable unavailable' : 'Not checked yet');
  return settingsGroup('cloudflared', '<div class="kv"><span>Executable</span><code id="settings-connector-path">'+esc(pathLabel)+'</code>'
    +'<span>Installed version</span><b>'+esc(version.current || 'Not checked yet')+'</b>'
    +'<span>Latest release</span><b>'+esc(version.latest || 'Unknown')+'</b></div>'
    +(version.available ? '<p class="hint">Update cloudflared with <code>'+esc(version.hint)+'</code>.</p>' : '')
    +'<div class="row-actions settings-actions"><button class="btn secondary sm" data-update="check">Check cloudflared version</button></div>')
    +settingsGroup('Next tunnel start', settingsFields(data, ['cloudflaredPath', 'protocol', 'noAutoupdate', 'logLevel']));
}

async function updateSettingsPanel(data) {
  const state = await api('/api/updates');
  let release = '<div class="kv"><span>Installed</span><b>'+esc(state.current || 'Unknown')+'</b>'
    +'<span>Latest release</span><b>'+esc(state.latest || 'Unknown')+'</b>'
    +'<span>Last check</span><b>'+esc(state.checkedAt ? new Date(state.checkedAt).toLocaleString() : 'Never')+'</b></div>';
  if (state.error) release += '<p class="hint">'+esc(state.error)+'</p>';
  const canInstall = boot.daemon && state.installKind === 'global';
  release += '<div class="row-actions settings-actions"><button class="btn secondary sm" data-update="check">Check now</button>'
    +(state.available && canInstall
      ? '<button class="btn primary sm" data-update="install"'+(state.installing ? ' disabled' : '')+'>Install '+esc(state.latest)+' and restart</button>' : '')+'</div>';
  if (state.available && !canInstall && state.installCommand) {
    release += '<p class="hint">Update from the terminal with <code>'+esc(state.installCommand)+'</code>.</p>';
  }
  return settingsGroup('Cloudflare Tunnel Kit', release)
    +(boot.daemon ? settingsGroup('Automatic updates', settingsFields(data, [
      'checkForUpdates', 'updateCheckIntervalHours', ...(canInstall ? ['autoInstallUpdates'] : []),
    ])+(state.installKind === 'local' ? '<p class="hint">Automatic installation is available for global npm installs.</p>' : '')) : '');
}

async function renderSettings() {
  const request = ++settingsRender;
  const tab = settingsTab;
  const tabs = q('#settings-tabs');
  tabs.innerHTML = settingsTabs.map(([id, label]) =>
    '<button type="button" class="tab'+(id === tab ? ' active' : '')+'" role="tab" id="settings-tab-'+id
      +'" aria-controls="settings-body" tabindex="'+(id === tab ? '0' : '-1')+'" aria-selected="'+(id === tab)+'" data-settings-tab="'+id+'">'+label+'</button>').join('');
  const body = q('#settings-body');
  body.setAttribute?.('aria-labelledby', 'settings-tab-'+tab);
  body.innerHTML = '<p class="hint" role="status">Loading settings…</p>';
  try {
    let html;
    if (tab === 'accounts') html = await accountsHtml();
    else {
      const data = await api('/api/settings');
      if (tab === 'general') html = await generalSettings(data);
      if (tab === 'tunnels') html = tunnelSettings(data);
      if (tab === 'cloudflared') html = await connectorSettings(data);
      if (tab === 'updates') html = await updateSettingsPanel(data);
      if (tab === 'notifications') html = desktopAvailable(data)
        ? settingsGroup('Desktop notifications', settingsFields(data, ['notifyOnDisconnect', 'notifyOnQuickUrl', 'notifyOnTrafficProblems', 'trafficAlertErrorRate'])
          +'<p class="hint">The tray app must be running and allowed to show system notifications.</p>')
        : installDesktopHint;
    }
    if (request === settingsRender) {
      body.innerHTML = html || '';
      if (tab === 'accounts') displayAccountLogin();
    }
  } catch (error) {
    if (request === settingsRender) body.innerHTML = '<div class="notice danger" role="alert">'+esc(error.message)
      +' <button class="btn secondary sm" data-settings-tab="'+tab+'">Try again</button></div>';
  }
}

function accountBadge(account) {
  if (account.certMissing) return '<span class="badge danger">Certificate missing</span>';
  if (account.status === 'ok') return '<span class="badge success">Verified</span>';
  if (account.status === 'auth-failed') return '<span class="badge danger">Sign-in expired</span>';
  if (account.status === 'error') return '<span class="badge warning">Check failed</span>';
  return '<span class="badge">Not verified</span>';
}

function accountButtons(account) {
  const id = ' data-id="'+esc(account.id)+'"';
  const inUse = account.tunnelCount > 0;
  return '<div class="row-actions"><button class="btn secondary sm" data-account="verify"'+id+(account.certMissing ? ' disabled' : '')+'>Verify</button>'
    +'<button class="btn ghost sm" data-account="rename"'+id+'>Rename</button>'
    +'<button class="btn ghost sm" data-account="relogin"'+id+'>Sign in again</button>'
    +(account.accessReady ? '<button class="btn ghost sm" data-account="clients"'+id+'>Service tokens</button>' : '')
    +(account.alerts ? '<button class="btn ghost sm" data-account="alerts-check"'+id+'>Check alerts</button><button class="btn ghost sm" data-account="alerts-off"'+id+'>Turn off alerts</button>' : '')
    +'<button class="btn danger sm" data-account="remove"'+id+(inUse ? ' disabled title="This account is used by a saved project"' : '')+'>Remove</button></div>';
}

/** The API token itself is set only from the terminal, so it never passes through this page. */
function accessHint(account) {
  return account.accessReady
    ? '<p class="hint">Cloudflare Access: API token saved. Protect a custom domain from its Edit panel.</p>'
    : '<p class="hint">Cloudflare Access: no API token. Run <code>cftunnel account token set '+esc(account.id)+'</code> to protect custom domains.</p>';
}

/** Alerts are set up from the terminal because the Telegram bot token is part of the webhook URL. */
function alertsHint(account) {
  const chat = account.alerts ? String(account.alerts.chatId) : '';
  return account.alerts
    ? '<p class="hint">Tunnel health alerts: on, sent by Cloudflare to Telegram chat '+esc(chat.startsWith('@') || chat.length <= 4 ? chat : '…'+chat.slice(-4))+'.</p>'
    : '<p class="hint">Tunnel health alerts: off. Run <code>cftunnel alerts telegram --account '+esc(account.id)+'</code> to get Healthy/Down changes in Telegram, even when this computer is off.</p>';
}

async function checkAlerts(id, card) {
  card.querySelector('.alerts-check')?.remove();
  const box = document.createElement('p'); box.className = 'hint alerts-check'; box.textContent = 'Checking Cloudflare…'; card.append(box);
  try {
    const s = await api('/api/accounts/'+encodeURIComponent(id)+'/alerts');
    box.textContent = s.remoteError ? 'Could not check Cloudflare: '+s.remoteError
      : s.remote && !s.remote.policyFound ? 'Cloudflare no longer has this alert. Run cftunnel alerts telegram again.'
      : 'Cloudflare has the alert. Last delivered: '+(s.remote?.lastSuccess || 'not yet')+(s.remote?.lastFailure ? '. Last failure: '+s.remote.lastFailure : '')+'.';
  } catch (error) { box.textContent = error.message; }
}

async function showAccessClients(id, card) {
  card.querySelector('.access-clients')?.remove();
  const box = document.createElement('div'); box.className = 'access-clients'; box.innerHTML = '<p class="hint"><span class="spinner" aria-hidden="true"></span>Loading service tokens…</p>';
  card.append(box);
  try {
    const { clients } = await api('/api/accounts/'+encodeURIComponent(id)+'/access-clients');
    box.innerHTML = (clients.length ? clients.map(c => '<div class="row-actions"><span><b>'+esc(c.name)+'</b><br><span class="hint">'+esc(c.id)
      +(c.expiresAt ? ' · expires '+esc(String(c.expiresAt).slice(0, 10)) : '')+(c.projects.length ? ' · used by '+c.projects.length+' project(s)' : '')+'</span></span>'
      +'<button class="btn danger sm" data-account="revoke-client" data-id="'+esc(id)+'" data-client="'+esc(c.id)+'">Revoke</button></div>').join('')
      : '<p class="hint">No service tokens yet.</p>')
      +'<p class="hint">Create or rotate tokens with <code>cftunnel access token create NAME</code>; the secret is shown once in the terminal.</p>';
  } catch (error) { box.innerHTML = '<p class="hint">'+esc(error.message)+'</p>'; }
}

async function accountsHtml() {
  const [data, discovery] = await Promise.all([
    api('/api/accounts'), api('/api/accounts/discover').catch(error => ({ candidates: [], error: error.message })),
  ]);
  accountsCache = data;
  const selected = data.defaultAccountId || '';
  const accountOptionsHtml = '<option value=""'+(selected ? '' : ' selected')+'>System login</option>'
    +data.accounts.map(account => '<option value="'+esc(account.id)+'"'+(account.id === selected ? ' selected' : '')
      +(account.certMissing ? ' disabled' : '')+'>'+esc(account.label)+(account.certMissing ? ' (certificate missing)' : '')+'</option>').join('');
  const select = '<select aria-label="Default account" data-setting="defaultAccountId" data-saved="'+esc(selected)+'">'+accountOptionsHtml+'</select>';
  const accounts = data.accounts.map(account => '<div class="account"><div class="account-top"><b>'+esc(account.label)
    +'</b>'+accountBadge(account)+'</div><p class="hint">'+esc(account.tunnelCount)+' saved project(s) use this account.</p>'
    +accessHint(account)+alertsHint(account)+accountButtons(account)+'</div>').join('');
  const fresh = discovery.candidates.filter(candidate => !candidate.alreadyImported && !candidate.duplicateOf);
  let importPanel = '';
  if (discovery.error) importPanel = settingsGroup('Import certificates', '<p class="hint">'+esc(discovery.error)+'</p>');
  if (fresh.length) importPanel = settingsGroup('Import certificates', '<p class="hint">Copy existing certificates into the app.</p><div class="row-actions">'
    +fresh.map(candidate => '<button class="btn secondary sm" data-import="'+esc(candidate.candidateId)+'">Import '+esc(candidate.fileName)+'</button>').join('')
    +(fresh.length > 1 ? '<button class="btn secondary sm" data-import-all>Import all</button>' : '')+'</div>');

  return settingsGroup('Cloudflare accounts', settingRow('Default for new custom domains', 'Each saved project keeps its assigned account.', select)
    +(accounts || '<p class="hint">No accounts are connected. Quick Tunnels can run without an account.</p>')
    +'<div id="login-box"></div><div class="row-actions settings-actions"><button class="btn primary" data-account="add">'+icon('plus')+'Add Cloudflare account</button></div>')
    +importPanel;
}

let accountLogin = null, startingAccountLogin = false;
function displayAccountLogin() {
  const box = q('#login-box');
  if (!box || !accountLogin) return;
  const job = accountLogin;
  box.innerHTML = '<div class="login-box">'+(job.state === 'running'
    ? '<b><span class="spinner" aria-hidden="true"></span>Waiting for Cloudflare sign-in…</b>'
      +(job.loginUrl ? '<a href="'+esc(job.loginUrl)+'" target="_blank" rel="noreferrer">Open the Cloudflare sign-in page</a>' : '<span>Finish authorizing in your browser.</span>')
    : '<b>Sign-in failed</b><span>'+esc(job.error?.summary || 'Try signing in again.')+'</span>')+'</div>';
}

async function startLogin(payload) {
  if (startingAccountLogin || accountLogin?.state === 'running') throw new Error('A Cloudflare sign-in is already in progress.');
  startingAccountLogin = true;
  try {
    accountLogin = await api('/api/accounts/login', { method: 'POST', body: JSON.stringify(payload) });
    displayAccountLogin();
    if (accountLogin.state === 'running') setTimeout(() => void pollAccountLogin(), 1500);
  } finally { startingAccountLogin = false; }
}

async function pollAccountLogin() {
  try {
    accountLogin = await api('/api/accounts/login/'+encodeURIComponent(accountLogin.id));
    if (accountLogin.state === 'running') setTimeout(() => void pollAccountLogin(), 1500);
    if (accountLogin.state === 'succeeded') {
      accountLogin = null;
      accountsCache = null;
      toast('Cloudflare account connected');
      if (settingsTab === 'accounts' && q('#settings').classList.contains('open')) await renderSettings();
      return;
    }
    displayAccountLogin();
  } catch (error) {
    accountLogin = { state: 'failed', error: { summary: error.message } };
    displayAccountLogin();
  }
}

async function accountAction(action, id, button) {
  if (action === 'add') {
    if (accountLogin?.state === 'running') { displayAccountLogin(); return; }
    q('#login-box').innerHTML = '<div class="login-box"><label for="new-account-label">Account name</label>'
      +'<input id="new-account-label" maxlength="60" placeholder="Work or personal">'
      +'<div class="row-actions"><button class="btn primary sm" data-account="add-confirm">Sign in with Cloudflare</button></div></div>';
    q('#new-account-label').focus();
    return;
  }
  if (action === 'add-confirm') return startLogin({ label: q('#new-account-label').value });
  if (action === 'relogin') return startLogin({ accountId: id });
  if (action === 'rename') {
    const card = button.closest('.account');
    if (card.querySelector('.rename')) return;
    const row = document.createElement('div');
    row.className = 'row-actions rename';
    row.innerHTML = '<input maxlength="60" aria-label="New account name"><button class="btn primary sm" data-account="rename-save" data-id="'+esc(id)+'">Save</button>';
    card.append(row);
    const input = row.querySelector('input');
    input.value = card.querySelector('.account-top b').textContent;
    input.focus();
    return;
  }
  if (action === 'clients') return showAccessClients(id, button.closest('.account'));
  if (action === 'alerts-check') return checkAlerts(id, button.closest('.account'));
  if (action === 'alerts-off') {
    if (!confirm('Remove the tunnel health alert and its Telegram webhook from Cloudflare?')) return;
    await api('/api/accounts/'+encodeURIComponent(id)+'/alerts/off', { method: 'POST', body: '{}' });
    toast('Tunnel health alerts turned off');
    if (settingsTab === 'accounts') return renderSettings();
    return;
  }
  if (action === 'revoke-client') {
    if (!confirm('Revoke this service token? Projects that allow it are updated first, and machines using it lose access.')) return;
    const result = await api('/api/accounts/'+encodeURIComponent(id)+'/access-clients/revoke', { method: 'POST', body: JSON.stringify({ id: button.dataset.client }) });
    toast(result.updatedProjects?.length ? 'Service token revoked and removed from '+result.updatedProjects.length+' project(s)' : 'Service token revoked');
    return showAccessClients(id, button.closest('.account'));
  }
  const resource = '/api/accounts/'+encodeURIComponent(id)+'/';
  if (action === 'remove' && !confirm('Remove the local copy of this account certificate?')) return;
  const rename = action === 'rename-save';
  const body = rename ? { label: button.parentElement.querySelector('input').value } : {};
  const result = await api(resource + (rename ? 'rename' : action), { method: 'POST', body: JSON.stringify(body) });
  if (action === 'verify') toast(result.ok ? 'Account verified' : (result.error?.summary || 'Verification failed'), result.ok ? '' : 'error');
  if (action === 'remove') toast('Account removed');
  if (rename) toast('Account renamed');
  if (settingsTab === 'accounts') await renderSettings();
}

function setControlValue(control, value) {
  if (control.type === 'checkbox') control.checked = value === true || value === 'true';
  else control.value = String(value ?? '');
}

async function saveSetting(control) {
  const { setting: key, saved } = control.dataset;
  const value = control.type === 'checkbox' ? control.checked : control.type === 'number' ? control.valueAsNumber : control.value;
  if (control.type === 'number' && (!Number.isInteger(value) || !control.validity?.valid)) {
    setControlValue(control, saved);
    toast('Enter a valid number between '+control.min+' and '+control.max+'.', 'error');
    return;
  }
  control.disabled = true;
  try {
    const result = await api('/api/settings', { method: 'POST', body: JSON.stringify({ [key]: value }) });
    const actual = result.values[key];
    setControlValue(control, actual);
    control.dataset.saved = String(actual);
    qa('[data-requires-setting="'+key+'"]').forEach(field => { field.disabled = !actual; });
    if (key === 'defaultAccountId') accountsCache = null;
    if (key === 'cloudflaredPath' && result.capabilities) {
      setText(q('#settings-connector-path'), result.capabilities.connectorPath || 'Executable unavailable');
    }
    const applyMessage = {
      uiPort: 'Saved. Restart the background service to use the new port.',
      trayEnabled: 'Saved. Applies when the background service restarts.',
      openWindowOnLaunch: 'Saved. Applies the next time the tray starts.',
      restoreTunnelsOnLaunch: 'Saved. Applies the next time the service starts.',
      cloudflaredPath: 'Saved. Applies the next time a tunnel starts.',
      protocol: 'Saved. Applies the next time a tunnel starts.',
      noAutoupdate: 'Saved. Applies the next time a tunnel starts.',
      logLevel: 'Saved. Applies the next time a custom-domain tunnel starts.',
    };
    toast(applyMessage[key] || 'Settings saved');
  } catch (error) {
    setControlValue(control, saved);
    toast(error.message, 'error');
  } finally {
    const dependency = settingDependencies[key];
    control.disabled = Boolean(dependency && q('[data-setting="'+dependency+'"]')?.checked === false);
  }
}

async function changeAutostart(control) {
  if (control.dataset.loaded === 'true' && !control.checked
    && !confirm('Turning off launch at login can stop the running service and disconnect its tunnels. Continue?')) {
    setControlValue(control, control.dataset.saved);
    return;
  }
  control.disabled = true;
  try {
    await api('/api/autostart', { method: 'POST', body: JSON.stringify({ enabled: control.checked }) });
    toast(control.checked ? 'Launch at login turned on' : 'Launch at login turned off');
    await renderSettings();
  } catch (error) {
    setControlValue(control, control.dataset.saved);
    toast(error.message, 'error');
  } finally { control.disabled = false; }
}

function selectSettingsTab(tab) {
  settingsTab = tab;
  const rendering = renderSettings();
  q('#settings-tab-'+tab)?.focus?.();
  return rendering;
}

function waitForUpdatedService(previousPid, deadline = Date.now() + 45_000) {
  setTimeout(async () => {
    try {
      const response = await fetch('/api/health', { signal: AbortSignal.timeout(2000) });
      const health = response.ok && await response.json();
      if (health?.daemon && health.pid !== previousPid) { location.reload(); return; }
    } catch { /* The daemon briefly stops during an update. */ }
    if (Date.now() < deadline) waitForUpdatedService(previousPid, deadline);
    else toast('The service did not return at this address. Run cftunnel daemon status to find it.', 'error', 12000);
  }, 1000);
}

async function handleSettingsClick(event) {
  const item = event.target.closest?.('[data-action="settings"],[data-open-settings],[data-settings-tab],[data-close-settings],[data-account],[data-import],[data-import-all],[data-update],[data-autostart-repair],[data-service]');
  if (!item) return;
  event.preventDefault();
  if (item.matches('[data-close-settings]')) return closeSettings();
  if (item.dataset.action === 'settings') return openSettings('general', item);
  if (item.dataset.openSettings) {
    if (q('#wizard').classList.contains('open') && !running) closeWizard();
    return openSettings(item.dataset.openSettings, item);
  }
  if (item.dataset.settingsTab) return selectSettingsTab(item.dataset.settingsTab);

  const selectedTab = settingsTab;
  item.disabled = true;
  try {
    if (item.dataset.account) return await accountAction(item.dataset.account, item.dataset.id, item);
    if (item.dataset.import || item.hasAttribute('data-import-all')) {
      const ids = item.dataset.import ? [item.dataset.import] : qa('[data-import]').map(button => button.dataset.import);
      let imported = 0;
      try {
        for (const id of ids) {
          await api('/api/accounts/import', { method: 'POST', body: JSON.stringify({ candidateId: id }) });
          imported++;
        }
        toast(imported === 1 ? 'Account imported' : imported+' accounts imported');
      } finally {
        if (imported && selectedTab === settingsTab) await renderSettings();
      }
      return;
    }
    if (item.dataset.update === 'check') {
      const state = await api('/api/updates/check', { method: 'POST', body: '{}' });
      if (selectedTab === 'cloudflared') {
        if (!state.cloudflared?.latest) toast('Could not check the latest cloudflared release.', 'error');
        else toast(state.cloudflared.available ? 'A cloudflared update is available' : 'cloudflared version checked');
      } else toast(state.error || (state.available ? 'An update is available' : 'Version checked'), state.error ? 'error' : '');
      if (selectedTab === settingsTab) await renderSettings();
      return;
    }
    if (item.dataset.update === 'install') {
      if (!confirm('Install the update and restart the background service? Running tunnels will reconnect.')) return;
      const before = await api('/api/health');
      await api('/api/updates/install', { method: 'POST', body: '{}' });
      toast('Update installed. Reconnecting…');
      waitForUpdatedService(before.pid);
      return;
    }
    if (item.hasAttribute('data-autostart-repair')) {
      if (item.dataset.loaded === 'true' && !confirm('Repairing the running login item can disconnect its tunnels. Continue?')) return;
      await api('/api/autostart', { method: 'POST', body: '{"enabled":true}' });
      toast('Launch at login repaired');
      if (selectedTab === settingsTab) await renderSettings();
      return;
    }
    if (item.dataset.service === 'shutdown' && confirm('Stop the background service and disconnect its tunnels?')) {
      await api('/api/daemon/shutdown', { method: 'POST', body: '{}' });
      toast('The background service is stopping.');
    }
  } catch (error) { toast(error.message, 'error'); }
  finally { item.disabled = false; }
}
document.addEventListener('click', handleSettingsClick);
document.addEventListener('keydown', event => {
  const tab = event.target.closest?.('#settings-tabs [data-settings-tab]');
  if (!tab || !['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
  const index = settingsTabs.findIndex(([id]) => id === tab.dataset.settingsTab);
  const offset = event.key === 'ArrowLeft' ? -1 : 1;
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? settingsTabs.length - 1
    : (index + offset + settingsTabs.length) % settingsTabs.length;
  event.preventDefault();
  void selectSettingsTab(settingsTabs[next][0]);
});
`;

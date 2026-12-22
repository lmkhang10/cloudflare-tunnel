// Electron main process for the menu bar app. It never opens the database: every action goes
// through the background daemon's loopback API, so the native better-sqlite3 build is not needed here.
import { app, BrowserWindow, Menu, Notification, Tray, clipboard, dialog, nativeImage, nativeTheme, shell, type MenuItemConstructorOptions } from 'electron';
import path from 'node:path';
import { findDaemon, type DaemonInfo } from '../daemon/lock.js';
import { spawnDetached } from '../daemon/client.js';
import { folderMenuItems } from './folder-menu.js';
import { trayIconPng } from './icon.js';
import { logoPath } from './bundle.js';
import { followRename } from '../app/package-info.js';
import { resolveLocale, translator, type Translate } from '../i18n/index.js';

const dataDir = process.env.CLOUDFLARE_TOOL_KIT_DATA_DIR ?? process.env.CLOUDFLARE_TUNNEL_KIT_DATA_DIR ?? '';
const nodePath = process.env.CFTUNNEL_NODE ?? 'node';
const cliPath = process.env.CFTUNNEL_CLI ?? '';
const REFRESH_MS = 4_000;

interface Snapshot { projects: any[]; settings: any; autostart: any; updates: any; }

let daemon: DaemonInfo | undefined;
let tray: Tray | undefined;
let mainWindow: BrowserWindow | undefined;
let quitting = false;
let lastEventId: number | undefined;
let firstVersion: string | undefined;
let lastMenuKey = '';
let snapshot: Snapshot = { projects: [], settings: {}, autostart: {}, updates: {} };
const icons = { idle: templateIcon(false), running: templateIcon(true) };

/** The language setting, else the system language; read per call because the snapshot refreshes. */
function currentTranslator(): Translate {
  return translator(resolveLocale(snapshot.settings?.language, app.getLocale()));
}

function templateIcon(filled: boolean) {
  const image = nativeImage.createFromBuffer(trayIconPng(32, { filled }), { scaleFactor: 2 });
  image.setTemplateImage(true);
  return image;
}

async function api(method: 'GET' | 'POST', pathname: string, body: unknown = {}): Promise<any> {
  const t = currentTranslator();
  if (!daemon) throw new Error(t('The background service is not running.'));
  const response = await fetch(`${daemon.url}${pathname}`, { method, headers: { 'content-type': 'application/json', 'x-confirmation-token': daemon.token }, body: method === 'POST' ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(method === 'GET' ? 5_000 : 120_000) });
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(value.error ?? t('Request failed ({status}).', { status: response.status }));
  return value;
}

async function ensureDaemon(): Promise<DaemonInfo | undefined> {
  daemon = await findDaemon(dataDir);
  if (daemon || !cliPath) return daemon;
  try { await spawnDetached(nodePath, [followRename(cliPath), 'daemon', 'start']); } catch { return undefined; }
  for (let attempt = 0; attempt < 75 && !daemon; attempt++) { await new Promise(resolve => setTimeout(resolve, 200)); daemon = await findDaemon(dataDir); }
  return daemon;
}

/** The Dock icon shows while the window is open (so it can be Cmd-Tabbed) or always when the setting is on. */
let dockVisible: boolean | undefined;
/** Calling app.dock.show() re-activates the app on macOS, so only touch the Dock when the wanted state changes. */
function syncDock(): void {
  if (process.platform !== 'darwin' || !app.dock) return;
  const windowVisible = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
  const wanted = Boolean(snapshot.settings.showDockIcon || windowVisible);
  if (wanted === dockVisible) return;
  dockVisible = wanted;
  if (wanted) void app.dock.show(); else app.dock.hide();
}

async function openWindow(tab?: string): Promise<void> {
  const t = currentTranslator();
  if (!daemon && !await ensureDaemon()) { dialog.showErrorBox('Cloudflare Tool Kit', t('The background service could not be started. Run `cftk daemon start` in a terminal for details.')); return; }
  const url = `${daemon!.url}/?shell=desktop${tab ? `&settings=${encodeURIComponent(tab)}` : ''}`;
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = new BrowserWindow({ icon: logoPath(), width: 1120, height: 780, minWidth: 420, minHeight: 520, title: 'Cloudflare Tool Kit', show: false, backgroundColor: nativeTheme.shouldUseDarkColors ? '#0e1014' : '#f5f6f8', webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false } });
    mainWindow.on('close', event => { if (!quitting) { event.preventDefault(); mainWindow?.hide(); } });
    mainWindow.on('show', syncDock); mainWindow.on('hide', syncDock);
    mainWindow.once('ready-to-show', () => mainWindow?.show());
    const external = (target: string) => { try { const parsed = new URL(target); if (['http:', 'https:'].includes(parsed.protocol)) void shell.openExternal(target); } catch {} };
    mainWindow.webContents.setWindowOpenHandler(({ url: target }) => { external(target); return { action: 'deny' }; });
    mainWindow.webContents.on('will-navigate', (event, target) => { if (new URL(target).origin !== new URL(daemon!.url).origin) { event.preventDefault(); external(target); } });
    await mainWindow.loadURL(url);
  } else if (tab || !mainWindow.webContents.getURL().startsWith(daemon!.url)) await mainWindow.loadURL(url);
  mainWindow.show(); mainWindow.focus();
  if (process.platform === 'darwin') app.focus({ steal: true });
}

async function act(label: string, operation: () => Promise<unknown>): Promise<void> {
  try { await operation(); } catch (error) { notify(label, error instanceof Error ? error.message : String(error)); }
  await refresh();
}

function notify(title: string, body: string): void {
  if (!Notification.isSupported()) return;
  const notification = new Notification({ title, body, silent: false });
  notification.on('click', () => void openWindow());
  notification.show();
}

async function relaunchForNewVersion(): Promise<void> {
  // The CLI reinstalls the desktop runtime if the new release pins another Electron, then starts a fresh tray.
  if (!cliPath) return;
  const t = currentTranslator();
  try { await spawnDetached(nodePath, [followRename(cliPath), 'tray', '--yes', '--background', '--delay', '1500']); }
  catch (error) { notify(t('Desktop update'), error instanceof Error ? error.message : String(error)); firstVersion = daemon?.version; return; }
  quitting = true; app.exit(0);
}

async function refresh(): Promise<void> {
  try {
    if (!daemon) daemon = await findDaemon(dataDir);
    if (daemon) {
      const health = await api('GET', '/api/health');
      firstVersion ??= health.version;
      if (health.version !== firstVersion) return relaunchForNewVersion();
      // The service may come back on another port; keep an open window pointed at the live one.
      if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.getURL().startsWith(daemon.url)) void mainWindow.loadURL(`${daemon.url}/?shell=desktop`);
      const [projects, settings, autostart, updates, events] = await Promise.all([
        api('GET', '/api/projects'), api('GET', '/api/settings'), api('GET', '/api/autostart').catch(() => ({})), api('GET', '/api/updates').catch(() => ({})), api('GET', `/api/events?after=${lastEventId ?? 0}`).catch(() => ({ events: [], lastId: lastEventId ?? 0 })),
      ]);
      snapshot = { projects: projects.projects, settings: settings.values, autostart, updates };
      // Events from before the tray started are history, not news.
      if (lastEventId !== undefined) for (const event of events.events) if (event.notify) notify(event.title, event.message);
      lastEventId = events.lastId;
    }
  } catch { daemon = undefined; }
  syncDock();
  renderMenu();
}

function renderMenu(): void {
  if (!tray) return;
  const running = snapshot.projects.filter(project => project.status === 'Running');
  const updates = snapshot.updates ?? {};
  const locale = resolveLocale(snapshot.settings?.language, app.getLocale());
  const t = translator(locale);
  const key = JSON.stringify({ locale, daemon: Boolean(daemon), projects: snapshot.projects.map(p => [p.id, p.displayName, p.status, p.publicUrl, p.autoStart, p.folder]), auto: snapshot.autostart, update: [updates.available, updates.latest, updates.installing, updates.installKind] });
  if (key === lastMenuKey) return;
  lastMenuKey = key;
  tray.setImage(running.length ? icons.running : icons.idle);
  const runningLabel = t('{running} of {total} tunnels running', { running: running.length, total: snapshot.projects.length });
  tray.setToolTip(daemon ? `Cloudflare Tool Kit — ${runningLabel}` : `Cloudflare Tool Kit — ${t('background service stopped')}`);
  // Statuses arrive from the server in English; map them to display text.
  const statusLabel = (status: string) => ({ Running: t('Running'), Stopped: t('Stopped'), Starting: t('Starting'), 'Needs attention': t('Needs attention') } as Record<string, string>)[status] ?? status;
  const project = (item: any): MenuItemConstructorOptions => {
    const isRunning = item.status === 'Running';
    const target = item.publicUrl as string | undefined;
    return {
      label: `${isRunning ? '●' : item.status === 'Starting' ? '◐' : '○'}  ${item.displayName}`,
      submenu: [
        { label: target ?? item.hostname ?? (item.kind === 'named' ? t('Custom domain') : t('Quick Tunnel')), enabled: false },
        { label: `${statusLabel(item.status)}${item.accountLabel ? ` · ${item.accountLabel}` : ''}`, enabled: false },
        { type: 'separator' },
        ...(item.status === 'Starting'
          ? [{ label: t('Starting…'), enabled: false }]
          : isRunning
          ? [{ label: t('Stop'), click: () => act(t('Stop {name}', { name: item.displayName }), () => api('POST', `/api/projects/${encodeURIComponent(item.id)}/stop`)) }, { label: t('Restart'), click: () => act(t('Restart {name}', { name: item.displayName }), () => api('POST', `/api/projects/${encodeURIComponent(item.id)}/restart`)) }]
          : [{ label: t('Start'), click: () => act(t('Start {name}', { name: item.displayName }), async () => { const result = await api('POST', `/api/projects/${encodeURIComponent(item.id)}/start`); if (result?.state === 'failed') throw new Error(result.error?.summary ?? result.error?.reason ?? t('The tunnel could not start.')); }) }]) as MenuItemConstructorOptions[],
        { type: 'separator' },
        { label: t('Copy public URL'), enabled: Boolean(target), click: () => clipboard.writeText(target ?? '') },
        { label: t('Open public URL'), enabled: Boolean(target), click: () => void shell.openExternal(target!) },
        { label: t('Start with the service'), type: 'checkbox', checked: Boolean(item.autoStart), click: menuItem => act(t('Auto-start'), () => api('POST', `/api/projects/${encodeURIComponent(item.id)}/settings`, { autoStart: menuItem.checked })) },
      ],
    };
  };
  const projectItems = folderMenuItems(snapshot.projects, project, {
    start: t('Start folder'), stop: t('Stop folder'),
    run: (folder, command) => act(command === 'start' ? t('Start folder') : t('Stop folder'), async () => {
      const result = await api('POST', `/api/projects/${command}-all`, { folder });
      const failures = result?.results?.filter((entry: any) => entry.result?.state === 'failed').length;
      if (failures) throw new Error(failures === 1 ? t('{n} tunnel could not start.', { n: failures }) : t('{n} tunnels could not start.', { n: failures }));
    }),
  });
  const template: MenuItemConstructorOptions[] = daemon ? [
    { label: runningLabel, enabled: false },
    { type: 'separator' },
    ...(snapshot.projects.length ? projectItems : [{ label: t('No saved projects yet'), enabled: false }]),
    { type: 'separator' },
    { label: t('Start all'), enabled: running.length < snapshot.projects.length, click: () => act(t('Start all'), () => api('POST', '/api/projects/start-all')) },
    { label: t('Stop all'), enabled: running.length > 0, click: () => act(t('Stop all'), () => api('POST', '/api/projects/stop-all')) },
    { type: 'separator' },
    { label: t('Open Cloudflare Tool Kit…'), click: () => void openWindow() },
    { label: t('Settings…'), click: () => void openWindow('general') },
    { label: t('Open in browser'), click: () => void shell.openExternal(daemon!.url) },
    { type: 'separator' },
    { label: t('Launch at login'), type: 'checkbox', checked: Boolean(snapshot.autostart.enabled), enabled: snapshot.autostart.supported !== false, click: menuItem => act(t('Launch at login'), () => api('POST', '/api/autostart', { enabled: menuItem.checked })) },
    updates.available
      ? updates.installKind === 'global'
        ? { label: updates.installing ? t('Installing {version}…', { version: updates.latest }) : t('Install update {version} and restart', { version: updates.latest }), enabled: !updates.installing, click: () => act(t('Update'), () => api('POST', '/api/updates/install')) }
        : { label: t('Update {version} available…', { version: updates.latest }), click: () => void openWindow('updates') }
      : { label: t('Check for updates'), click: () => act(t('Update check'), async () => { const state = await api('POST', '/api/updates/check'); if (!state.available) notify('Cloudflare Tool Kit', t('You are on the latest version ({version}).', { version: state.current })); }) },
    { type: 'separator' },
    { label: t('Built by Field Tech Vietnam · field.vn'), click: () => void shell.openExternal('https://field.vn') },
    { type: 'separator' },
    { label: t('Quit menu bar app (tunnels keep running)'), click: () => { quitting = true; app.quit(); } },
    { label: t('Quit and stop all tunnels'), click: () => act(t('Quit'), async () => { await api('POST', '/api/daemon/shutdown'); quitting = true; app.quit(); }) },
  ] : [
    { label: t('Background service is not running'), enabled: false },
    { label: t('Start background service'), click: () => act(t('Start service'), async () => { if (!await ensureDaemon()) throw new Error(t('The background service did not start.')); }) },
    { type: 'separator' },
    { label: t('Quit'), click: () => { quitting = true; app.quit(); } },
  ];
  tray.setContextMenu(Menu.buildFromTemplate(template));
}

// A dedicated profile keeps the single-instance lock away from ~/Library/Application Support/Electron,
// which every unpackaged Electron app on the machine shares.
if (dataDir) app.setPath('userData', path.join(dataDir, 'desktop-profile'));
// app.quit() is ignored before "ready"; exit so a second launch never shows a second icon.
if (!app.requestSingleInstanceLock()) app.exit(0);
else {
  app.setName('Cloudflare Tool Kit');
  app.on('second-instance', (_event, argv) => { if (argv.includes('--open-window')) void openWindow(); });
  // The tray keeps running with no windows open.
  app.on('window-all-closed', () => undefined);
  app.on('activate', () => void openWindow());
  app.on('before-quit', () => { quitting = true; });
  app.whenReady().then(async () => {
    if (process.platform === 'darwin') { app.dock?.setIcon(logoPath()); app.dock?.hide(); }
    tray = new Tray(icons.idle);
    tray.setToolTip('Cloudflare Tool Kit');
    await ensureDaemon();
    await refresh();
    setInterval(() => void refresh(), REFRESH_MS);
    // Launched from the Dock, Finder, or Spotlight there are no flags: show the window. The service starts the tray with --background.
    if (!process.argv.includes('--background') || snapshot.settings.openWindowOnLaunch) await openWindow();
  });
}

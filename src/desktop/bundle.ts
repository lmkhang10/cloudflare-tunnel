import os from 'node:os';
import path from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runCommand } from '../providers/command-runner.js';
import { LEGACY_PACKAGE_NAME, PACKAGE_NAME } from '../app/package-info.js';
import { desktopMainPath, ELECTRON_VERSION, type RuntimeStatus } from './runtime.js';

export const APP_NAME = 'Cloudflare Tool Kit';
export const APP_BUNDLE_ID = 'vn.cftunnel.app';

type Runner = (executable: string, args: string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
export interface BundleConfig { version: string; electron: string; main: string; nodePath: string; cliPath: string; dataDir: string; }

export function logoPath(): string { return fileURLToPath(new URL('../../assets/logo.png', import.meta.url)); }
export function appBundlePath(home = os.homedir()): string { return path.join(home, 'Applications', `${APP_NAME}.app`); }
/** The app from before the rename to Cloudflare Tool Kit. */
export function legacyAppBundlePath(home = os.homedir()): string { return path.join(home, 'Applications', 'Cloudflare Tunnel Kit.app'); }

/** Removes the app from before the rename, only when its config shows this tool built it. Returns whether it did. */
export function removeLegacyAppBundle(home = os.homedir()): boolean {
  const legacy = legacyAppBundlePath(home);
  if (!existsSync(legacy) || !readBundleConfig(legacy)) return false;
  rmSync(legacy, { recursive: true, force: true });
  return true;
}
export function appBundleBinary(bundle = appBundlePath()): string { return path.join(bundle, 'Contents', 'MacOS', 'Electron'); }

/** The bundle records where node, the CLI, and the data folder live, because Dock launches get no environment. */
export function readBundleConfig(bundle = appBundlePath()): BundleConfig | undefined {
  try { return JSON.parse(readFileSync(path.join(bundle, 'Contents', 'Resources', 'app', 'config.json'), 'utf8')); } catch { return undefined; }
}

export function bundleIsCurrent(config: Omit<BundleConfig, 'main' | 'electron'>, bundle = appBundlePath()): boolean {
  const saved = readBundleConfig(bundle);
  return Boolean(saved && existsSync(appBundleBinary(bundle)) && saved.electron === ELECTRON_VERSION && saved.main === desktopMainPath()
    && saved.version === config.version && saved.nodePath === config.nodePath && saved.cliPath === config.cliPath && saved.dataDir === config.dataDir);
}

/**
 * Rebuilds an installed app that points at another install: the package before the rename, an older version, or a
 * Node version that nvm removed. Opening it as it is fails with "Cannot find module".
 * Returns the app's binary, or undefined when this tool's app is not installed. Throws when the rebuild fails.
 */
export async function syncAppBundle(options: { runtime: RuntimeStatus; config: Omit<BundleConfig, 'main' | 'electron'>; target?: string; run?: Runner }): Promise<string | undefined> {
  const { runtime, config, run, target = appBundlePath() } = options;
  if (!readBundleConfig(target)) return undefined;
  if (!bundleIsCurrent(config, target)) {
    if (!runtime.binary) return undefined;
    try { await installAppBundle({ electronBinary: runtime.binary, electronVersion: runtime.version, config, target, run }); }
    // `cftk tray` may have rebuilt it at the same moment.
    catch (error) { if (!bundleIsCurrent(config, target)) throw error; }
  }
  return appBundleBinary(target);
}

/**
 * Builds ~/Applications/Cloudflare Tool Kit.app from the downloaded Electron runtime, so the app has its own name,
 * icon, and Dock identity ("Keep in Dock" then launches this app, not a bare Electron).
 * The Electron copy is an APFS clone when possible, so it takes almost no extra disk space.
 */
export async function installAppBundle(options: { electronBinary: string; electronVersion?: string; config: Omit<BundleConfig, 'main' | 'electron'>; target?: string; run?: Runner }): Promise<string> {
  const run: Runner = options.run ?? ((executable, args) => runCommand({ executable, args, timeoutMs: 120_000 }));
  const target = options.target ?? appBundlePath();
  const source = options.electronBinary.slice(0, options.electronBinary.indexOf('.app/') + 4);
  if (!source.endsWith('.app')) throw new Error('The desktop runtime is not a macOS app bundle.');
  mkdirSync(path.dirname(target), { recursive: true });
  const work = mkdtempSync(path.join(path.dirname(target), '.cftunnel-bundle-'));
  const staged = path.join(work, path.basename(target));
  const previous = path.join(work, 'previous.app');
  let keepBackup = false;
  try {
    await prepareAppBundle(source, staged, { ...options.config, electron: options.electronVersion ?? ELECTRON_VERSION, main: desktopMainPath() }, run);
    if (existsSync(target)) renameSync(target, previous);
    try { renameSync(staged, target); }
    catch (error) {
      if (existsSync(previous)) {
        keepBackup = true;
        renameSync(previous, target);
        keepBackup = false;
      }
      throw error;
    }
  } finally {
    if (!keepBackup) rmSync(work, { recursive: true, force: true });
  }
  await run('/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister', ['-f', target]);
  return target;
}

/**
 * The app's entry point. It runs without the package, so it must cope on its own when the package it was built from
 * is gone: it follows the rename when the new package sits next to the old one, else it says how to repair the app.
 */
const LAUNCHER = `import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const config = JSON.parse(readFileSync(new URL('./config.json', import.meta.url), 'utf8'));
const renamed = file => file.replace(/([\\\\/])${LEGACY_PACKAGE_NAME}(?=[\\\\/])/, '$1${PACKAGE_NAME}');
const moved = !existsSync(config.main) && existsSync(renamed(config.main));
const main = moved ? renamed(config.main) : config.main;
if (existsSync(main)) {
  process.env.CFTUNNEL_NODE ??= config.nodePath;
  process.env.CFTUNNEL_CLI ??= moved ? renamed(config.cliPath) : config.cliPath;
  process.env.CLOUDFLARE_TOOL_KIT_DATA_DIR ??= config.dataDir;
  await import(pathToFileURL(main).href);
} else {
  const { app, dialog } = await import('electron');
  dialog.showErrorBox('${APP_NAME} needs a repair', 'The cftk package this app was built from is no longer installed. To repair the app, run this in Terminal:\\n\\nnpm install --global ${PACKAGE_NAME} && cftk tray\\n\\nMissing: ' + main);
  app.exit(1);
}
`;

async function prepareAppBundle(source: string, target: string, config: BundleConfig, run: Runner): Promise<void> {
  if ((await run('cp', ['-cR', source, target])).exitCode !== 0) {
    rmSync(target, { recursive: true, force: true });
    const copied = await run('cp', ['-R', source, target]);
    if (copied.exitCode !== 0) throw new Error(`Could not create ${target}: ${copied.stderr.trim()}`);
  }

  const contents = path.join(target, 'Contents'); const plist = path.join(contents, 'Info.plist');
  for (const [key, value] of [['CFBundleName', APP_NAME], ['CFBundleDisplayName', APP_NAME], ['CFBundleIdentifier', APP_BUNDLE_ID], ['CFBundleIconFile', 'AppIcon.icns']]) {
    const result = await run('plutil', ['-replace', key, '-string', value, plist]);
    if (result.exitCode !== 0) throw new Error(`Could not update the app's Info.plist (${key}): ${result.stderr.trim()}`);
  }
  const icon = await run('sips', ['-s', 'format', 'icns', logoPath(), '--out', path.join(contents, 'Resources', 'AppIcon.icns')]);
  if (icon.exitCode !== 0) throw new Error(`Could not build the app icon: ${icon.stderr.trim()}`);

  // Electron loads Resources/app before its default app; this tiny app sets the environment and loads the real main.
  const appDir = path.join(contents, 'Resources', 'app');
  mkdirSync(appDir, { recursive: true });
  writeFileSync(path.join(appDir, 'config.json'), JSON.stringify(config, null, 2));
  writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ name: 'cloudflare-tool-kit-desktop', productName: APP_NAME, version: config.version, type: 'module', main: 'main.js' }, null, 2));
  writeFileSync(path.join(appDir, 'main.js'), LAUNCHER);

  // Editing Info.plist invalidates Electron's signature; an ad-hoc signature lets macOS launch the local copy.
  const signed = await run('codesign', ['--force', '--deep', '--sign', '-', target]);
  if (signed.exitCode !== 0) throw new Error(`Could not sign ${target}: ${signed.stderr.trim()}`);
}

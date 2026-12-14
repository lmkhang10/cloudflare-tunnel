import path from 'node:path';
import { existsSync, lstatSync, readFileSync, renameSync, symlinkSync } from 'node:fs';

/** The data folder's name. Before 0.4.0 the product was Cloudflare Tunnel Kit and used LEGACY_DIR_NAME. */
export const DIR_NAME = 'cloudflare-tool-kit';
export const LEGACY_DIR_NAME = 'cloudflare-tunnel-kit';

export interface AppPaths {
  dataDir: string;
  database: string;
  projectsDir: string;
  backupsDir: string;
  accountsDir: string;
  logsDir: string;
  runtimeDir: string;
  daemonFile: string;
}

export function appPathsFor(dataDir: string, platform: string = process.platform): AppPaths {
  const paths = platform === 'win32' ? path.win32 : path;
  return {
    dataDir,
    database: paths.join(dataDir, 'state.db'),
    projectsDir: paths.join(dataDir, 'projects'),
    backupsDir: paths.join(dataDir, 'backups'),
    accountsDir: paths.join(dataDir, 'accounts'),
    logsDir: paths.join(dataDir, 'logs'),
    runtimeDir: paths.join(dataDir, 'desktop-runtime'),
    daemonFile: paths.join(dataDir, 'daemon.json'),
  };
}

/** Variables from before the rename keep working: CLOUDFLARE_TUNNEL_KIT_* fills in CLOUDFLARE_TOOL_KIT_*. */
export function adoptLegacyEnv(env: Record<string, string | undefined> = process.env): void {
  for (const key of ['DATA_DIR', 'UI_PORT']) if (!env[`CLOUDFLARE_TOOL_KIT_${key}`] && env[`CLOUDFLARE_TUNNEL_KIT_${key}`]) env[`CLOUDFLARE_TOOL_KIT_${key}`] = env[`CLOUDFLARE_TUNNEL_KIT_${key}`];
}

/**
 * The data directory used by the CLI, daemon, and tray: CLOUDFLARE_TOOL_KIT_DATA_DIR wins over the platform default.
 * The default folder from before the rename is moved to the new name once no background service runs from it,
 * and a link is left in its place, because saved projects keep absolute paths to their certificates and configs.
 */
export function resolveDataDir(env: Record<string, string | undefined> = process.env, options: { platform?: string; home?: string } = {}): string {
  adoptLegacyEnv(env);
  if (env.CLOUDFLARE_TOOL_KIT_DATA_DIR) return env.CLOUDFLARE_TOOL_KIT_DATA_DIR;
  const current = resolveAppPaths({ env, ...options }).dataDir;
  return migrateLegacyDataDir(current, path.join(path.dirname(current), LEGACY_DIR_NAME));
}

export function migrateLegacyDataDir(current: string, legacy: string): string {
  if (existsSync(current) || !existsSync(legacy)) return current;
  try { if (lstatSync(legacy).isSymbolicLink()) return current; } catch { return current; }
  // A background service from before the rename still has the old folder open: move it after it stops.
  if (daemonAlive(legacy)) return legacy;
  try { renameSync(legacy, current); } catch { return legacy; }
  try { symlinkSync(current, legacy, 'dir'); } catch { /* the move worked; old absolute paths may need the link */ }
  return current;
}

function daemonAlive(dir: string): boolean {
  try {
    const pid = Number(JSON.parse(readFileSync(path.join(dir, 'daemon.json'), 'utf8')).pid);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
    process.kill(pid, 0); return true;
  } catch (error) { return (error as NodeJS.ErrnoException)?.code === 'EPERM'; }
}

export function resolveAppPaths(input: {
  platform?: string;
  home?: string;
  env?: Record<string, string | undefined>;
} = {}): AppPaths {
  const platform = input.platform ?? process.platform;
  const env = input.env ?? process.env;
  const home = input.home ?? env.HOME ?? env.USERPROFILE ?? '';
  if (!home && platform !== 'win32') throw new Error('Unable to determine the user home directory.');

  const paths = platform === 'win32' ? path.win32 : path;
  const root = platform === 'darwin'
    ? paths.join(home, 'Library', 'Application Support')
    : platform === 'win32'
      ? (env.LOCALAPPDATA ?? paths.join(home, 'AppData', 'Local'))
      : (env.XDG_DATA_HOME ?? paths.join(home, '.local', 'share'));
  if (!root) throw new Error('Unable to determine the local application-data directory.');

  return appPathsFor(paths.join(root, DIR_NAME), platform);
}

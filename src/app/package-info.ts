import { existsSync, readFileSync } from 'node:fs';

/** The npm name since 0.4.0, and the one from before the rename. The old one ended with 0.5.3, which only points here. */
export const PACKAGE_NAME = 'cloudflare-tool-kit';
export const LEGACY_PACKAGE_NAME = 'cloudflare-tunnel-kit';

/** Name and version of the package this code was installed from. */
export function installedPackage(): { name: string; version: string } {
  try {
    const value = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    return { name: typeof value.name === 'string' ? value.name : PACKAGE_NAME, version: String(value.version ?? '') };
  } catch { return { name: PACKAGE_NAME, version: '' }; }
}

/** The commands that move an install from the old package name to the new one. */
export const SWITCH_COMMANDS = `npm uninstall --global ${LEGACY_PACKAGE_NAME} && npm install --global ${PACKAGE_NAME} && cftk daemon restart`;

/** The same file in the new package, when switching removed the old one that a running tray still names. */
export function followRename(file: string, exists: (file: string) => boolean = existsSync): string {
  const renamed = file.split(/([\\/])/).map(part => part === LEGACY_PACKAGE_NAME ? PACKAGE_NAME : part).join('');
  return !exists(file) && exists(renamed) ? renamed : file;
}

/** A doctor check for installs made under the old name; undefined for the new name. */
export function packageNameCheck(name: string): { name: string; state: 'warning'; detail: string; fix: string } | undefined {
  if (name !== LEGACY_PACKAGE_NAME) return undefined;
  return {
    name: 'Package name', state: 'warning',
    detail: `Cloudflare Tunnel Kit is now Cloudflare Tool Kit. ${LEGACY_PACKAGE_NAME} no longer gets updates; your projects carry over when you switch.`,
    fix: SWITCH_COMMANDS,
  };
}

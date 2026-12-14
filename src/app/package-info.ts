import { readFileSync } from 'node:fs';

/** The npm name since 0.4.0, and the one from before the rename. Both are published for a while, from the same code. */
export const PACKAGE_NAME = 'cloudflare-tool-kit';
export const LEGACY_PACKAGE_NAME = 'cloudflare-tunnel-kit';

/** Name and version of the package this code was installed from: updates must use the same name. */
export function installedPackage(): { name: string; version: string } {
  try {
    const value = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    return { name: typeof value.name === 'string' ? value.name : PACKAGE_NAME, version: String(value.version ?? '') };
  } catch { return { name: PACKAGE_NAME, version: '' }; }
}

/** The commands that move an install from the old package name to the new one. */
export const SWITCH_COMMANDS = `npm uninstall --global ${LEGACY_PACKAGE_NAME} && npm install --global ${PACKAGE_NAME} && cftk daemon restart`;

/** A doctor check for installs made under the old name; undefined for the new name. */
export function packageNameCheck(name: string): { name: string; state: 'warning'; detail: string; fix: string } | undefined {
  if (name !== LEGACY_PACKAGE_NAME) return undefined;
  return {
    name: 'Package name', state: 'warning',
    detail: `Cloudflare Tunnel Kit is now Cloudflare Tool Kit. This install still updates as ${LEGACY_PACKAGE_NAME}, which will stop getting releases; your projects carry over when you switch.`,
    fix: SWITCH_COMMANDS,
  };
}

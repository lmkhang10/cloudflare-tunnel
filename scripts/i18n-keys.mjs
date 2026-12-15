// Lists every interface message key: the English text passed to t('...') in the dashboard, settings panel and
// tray menu, plus the setting labels and hints from settings.ts (rendered through t(def.label)).
// Usage: node scripts/i18n-keys.mjs  → JSON array on stdout. tests/i18n.test.js uses extractKeys().
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
export const sourceFiles = ['src/ui/page.ts', 'src/ui/settings-panel.ts', 'src/desktop/main.ts'];
const unescape = raw => raw.replace(/\\(.)/g, (_, c) => ({ n: '\n', t: '\t' })[c] ?? c);

export function extractKeys() {
  const keys = new Set();
  for (const file of sourceFiles) {
    const text = readFileSync(new URL(file, root), 'utf8');
    for (const match of text.matchAll(/\bt\('((?:[^'\\]|\\.)*)'/g)) keys.add(unescape(match[1]));
  }
  const settings = readFileSync(new URL('src/app/settings.ts', root), 'utf8');
  for (const match of settings.matchAll(/\b(?:label|hint): '((?:[^'\\]|\\.)*)'/g)) keys.add(unescape(match[1]));
  return [...keys].sort();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.stdout.write(JSON.stringify(extractKeys(), null, 2) + '\n');

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { migrateLegacyDataDir, resolveAppPaths, resolveDataDir } from '../dist/index.js';

test('uses Application Support on macOS', () => {
  const paths = resolveAppPaths({ platform: 'darwin', home: '/Users/alice', env: {} });
  assert.equal(paths.dataDir, '/Users/alice/Library/Application Support/cloudflare-tool-kit');
  assert.equal(paths.database, path.join(paths.dataDir, 'state.db'));
  assert.equal(paths.projectsDir, path.join(paths.dataDir, 'projects'));
});

test('honors XDG_DATA_HOME on Linux', () => {
  const paths = resolveAppPaths({ platform: 'linux', home: '/home/alice', env: { XDG_DATA_HOME: '/data' } });
  assert.equal(paths.dataDir, '/data/cloudflare-tool-kit');
});

test('uses LOCALAPPDATA on Windows', () => {
  const paths = resolveAppPaths({ platform: 'win32', home: 'C:\\Users\\Alice', env: { LOCALAPPDATA: 'C:\\Local' } });
  assert.match(paths.dataDir, /Local.*cloudflare-tool-kit/);
});

test('fails instead of writing to an unknown broad location', () => {
  assert.throws(() => resolveAppPaths({ platform: 'linux', home: '', env: {} }), /home directory/);
});

test('the data folder from before the rename moves once, leaving a link for saved absolute paths', async () => {
  const { mkdtemp, mkdir, writeFile, readFile, lstat, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const pathModule = (await import('node:path')).default;
  const root = await mkdtemp(pathModule.join(tmpdir(), 'cf-rename-'));
  const legacy = pathModule.join(root, 'cloudflare-tunnel-kit'); const current = pathModule.join(root, 'cloudflare-tool-kit');
  await mkdir(pathModule.join(legacy, 'accounts'), { recursive: true }); await writeFile(pathModule.join(legacy, 'accounts', 'cert.pem'), 'cert');

  // A running service from before the rename keeps using the old folder.
  await writeFile(pathModule.join(legacy, 'daemon.json'), JSON.stringify({ pid: process.ppid }));
  assert.equal(migrateLegacyDataDir(current, legacy), legacy);

  await writeFile(pathModule.join(legacy, 'daemon.json'), JSON.stringify({ pid: 999999 }));
  assert.equal(migrateLegacyDataDir(current, legacy), current);
  assert.ok((await lstat(legacy)).isSymbolicLink());
  assert.equal(await readFile(pathModule.join(legacy, 'accounts', 'cert.pem'), 'utf8'), 'cert', 'old absolute paths still resolve');
  assert.equal(migrateLegacyDataDir(current, legacy), current, 'runs once');
  await rm(root, { recursive: true, force: true });
});

test('variables from before the rename still apply', () => {
  const env = { CLOUDFLARE_TUNNEL_KIT_DATA_DIR: '/old', CLOUDFLARE_TUNNEL_KIT_UI_PORT: '5000', CLOUDFLARE_TOOL_KIT_UI_PORT: '6000' };
  assert.equal(resolveDataDir(env), '/old');
  assert.equal(env.CLOUDFLARE_TOOL_KIT_UI_PORT, '6000', 'the new name wins');
});

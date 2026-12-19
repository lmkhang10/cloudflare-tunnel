import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, access } from 'node:fs/promises';
import Database from 'better-sqlite3';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openStateDatabase, StateStore, migrations } from '../dist/index.js';

test('persists a project and resumable workflow without secret content', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cf-kit-db-'));
  const filename = path.join(root, 'state.db');
  const db = openStateDatabase(filename);
  const store = new StateStore(db);
  const project = store.saveProject({ displayName: 'Shop', path: '/work/shop', profile: 'custom' });
  const run = store.createWorkflow({ projectId: project.id, kind: 'named' });

  store.recordStep(run.id, {
    name: 'tunnel',
    state: 'succeeded',
    attempts: 1,
    effects: ['Created tunnel abc.'],
    safeResult: { authorization: 'Bearer private-token', tunnelId: 'abc' },
  });

  assert.equal(store.listProjects()[0].displayName, 'Shop');
  const saved = store.getWorkflow(run.id);
  assert.equal(saved.steps[0].state, 'succeeded');
  assert.match(JSON.stringify(saved), /\[REDACTED\]/);
  assert.doesNotMatch(JSON.stringify(saved), /private-token/);
  db.close();
  await rm(root, { recursive: true, force: true });
});

test('applies the initial migration only once across reopen', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cf-kit-migration-'));
  const filename = path.join(root, 'state.db');
  openStateDatabase(filename).close();
  const reopened = openStateDatabase(filename);
  const rows = reopened.prepare('SELECT version FROM schema_migrations').all();
  assert.deepEqual(rows, [{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 }, { version: 6 }, { version: 7 }, { version: 8 }, { version: 9 }, { version: 10 }]);
  reopened.close();
  await rm(root, { recursive: true, force: true });
});

test('upgrades a version 1 database with a backup and keeps existing projects', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cf-kit-v1-'));
  const filename = path.join(root, 'state.db');
  const legacy = new Database(filename);
  legacy.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  legacy.exec(migrations[0].sql);
  legacy.prepare('INSERT INTO schema_migrations VALUES (1, ?)').run(new Date().toISOString());
  legacy.prepare("INSERT INTO projects VALUES ('p1', 'Old', '/work/old', 'custom', 'x', 'x')").run();
  legacy.close();
  const db = openStateDatabase(filename);
  const store = new StateStore(db);
  assert.equal(store.getProject('p1').autoStart, false);
  store.setProjectAutoStart('p1', true);
  assert.equal(store.getProject('p1').autoStart, true);
  store.saveSettings({ trayEnabled: false });
  assert.deepEqual(store.getSettings(), { trayEnabled: false });
  await access(`${filename}.pre-migration-backup`);
  db.close(); await rm(root, { recursive: true, force: true });
});

test('version 9 lets one folder hold several projects and keeps their tunnels', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cf-kit-v9-'));
  const filename = path.join(root, 'state.db');
  const legacy = new Database(filename);
  legacy.pragma('foreign_keys = ON');
  legacy.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  for (const migration of migrations.filter(item => item.version < 9)) { legacy.exec(migration.sql); legacy.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(migration.version, 'x'); }
  legacy.prepare("INSERT INTO projects(id, display_name, path, profile, created_at, updated_at, auto_start) VALUES ('p1', 'Old', '/work/site', 'custom', 'x', 'x', 1)").run();
  legacy.prepare("INSERT INTO tunnels(id, project_id, kind, hostname, created_at, updated_at) VALUES ('t1', 'p1', 'named', 'a.example.com', 'x', 'x')").run();
  legacy.close();
  const db = openStateDatabase(filename);
  const store = new StateStore(db);
  assert.equal(store.getProject('p1').autoStart, true);
  assert.equal(store.getTunnelForProject('p1').hostname, 'a.example.com');
  const second = store.saveProject({ displayName: 'Admin', path: '/work/site', profile: 'custom' });
  assert.notEqual(second.id, 'p1');
  assert.equal(store.listProjects().filter(project => project.path === '/work/site').length, 2);
  // Cascades still work after the rebuild.
  db.prepare("DELETE FROM projects WHERE id='p1'").run();
  assert.equal(store.getTunnelForProject('p1'), undefined);
  db.close(); await rm(root, { recursive: true, force: true });
});

test('migrates version 9 projects to optional grouping and round-trips independent changes', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'cf-kit-grouping-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filename = path.join(root, 'state.db');
  const legacy = new Database(filename);
  legacy.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  for (const migration of migrations.filter(item => item.version <= 9)) {
    legacy.exec(migration.sql);
    legacy.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(migration.version, 'x');
  }
  legacy.prepare("INSERT INTO projects VALUES ('old', 'Legacy', '/legacy', 'custom', 'x', 'x', 1)").run();
  legacy.close();

  const db = openStateDatabase(filename);
  try {
    const store = new StateStore(db);
    assert.equal(store.getProject('old').folder, undefined);
    assert.deepEqual(store.getProject('old').tags, []);
    assert.equal(store.getProject('old').autoStart, true);
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name='projects_folder'").get());
    store.setProjectGrouping('old', { folder: 'Work', tags: ['Shop', 'Test'] });
    store.setProjectGrouping('old', { tags: ['Shop'] });
    store.setProjectGrouping('old', { folder: null });
    assert.throws(() => store.setProjectGrouping('missing', { tags: [] }), /Project not found/);
  } finally { db.close(); }

  const reopened = openStateDatabase(filename);
  try {
    const project = new StateStore(reopened).getProject('old');
    assert.equal(project.folder, undefined);
    assert.deepEqual(project.tags, ['Shop']);
    assert.equal(project.updatedAt, 'x');
  } finally { reopened.close(); }
});

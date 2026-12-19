import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openStateDatabase, StateStore, TunnelKitService } from '../dist/index.js';

test('relinks a project and removes only local records', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cf-project-management-'));
  await mkdir(path.join(root, 'old')); await mkdir(path.join(root, 'new'));
  const db = openStateDatabase(path.join(root, 'state.db')); const store = new StateStore(db);
  const project = store.saveProject({ displayName: 'Shop', path: path.join(root, 'old'), profile: 'custom' });
  const calls = [];
  const service = new TunnelKitService({ store, supervisor: { status: () => ({ state: 'stopped', logs: '' }) }, quickWorkflow: {}, namedWorkflow: {}, cloudflare: { delete: async () => calls.push('delete') } });
  await service.relinkProject(project.id, path.join(root, 'new'));
  assert.equal(store.getProject(project.id).path, await realpath(path.join(root, 'new')));
  await service.removeLocal(project.id);
  assert.equal(store.listProjects().length, 0);
  assert.deepEqual(calls, []);
  db.close(); await rm(root, { recursive: true, force: true });
});

test('rejects relinking to a missing project folder', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cf-project-invalid-relink-'));
  const db = openStateDatabase(path.join(root, 'state.db')); const store = new StateStore(db);
  const project = store.saveProject({ displayName: 'Shop', path: root, profile: 'custom' });
  const service = new TunnelKitService({ store, supervisor: {}, quickWorkflow: {}, namedWorkflow: {}, cloudflare: {} });
  await assert.rejects(service.relinkProject(project.id, path.join(root, 'missing')), /existing project directory/);
  db.close(); await rm(root, { recursive: true, force: true });
});

test('refuses local removal while a managed connector is running', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cf-project-running-'));
  const db = openStateDatabase(path.join(root, 'state.db')); const store = new StateStore(db);
  const project = store.saveProject({ displayName: 'Shop', path: root, profile: 'custom' });
  store.saveSession({ projectId: project.id, processKey: 'quick:shop', state: 'running' });
  const service = new TunnelKitService({ store, supervisor: { status: () => ({ state: 'running', logs: '' }) }, quickWorkflow: {}, namedWorkflow: {}, cloudflare: {} });
  await assert.rejects(service.removeLocal(project.id), /Stop the connector/);
  db.close(); await rm(root, { recursive: true, force: true });
});

test('normalizes grouping changes, preserves omitted fields, and rejects invalid settings before saving', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'cf-project-grouping-'));
  const db = openStateDatabase(path.join(root, 'state.db'));
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  const store = new StateStore(db);
  const project = store.saveProject({ displayName: 'Shop', path: root, profile: 'custom' });
  const service = new TunnelKitService({ store, supervisor: {}, quickWorkflow: {}, namedWorkflow: {}, cloudflare: {} });

  const result = await service.updateProjectSettings(project.id, { folder: '  Commerce ', tags: [' Sale ', 'sale', '', ' Staff '] });
  assert.equal(result.folder, 'Commerce');
  assert.deepEqual(result.tags, ['Sale', 'Staff']);
  for (const invalid of [
    { folder: 7 }, { tags: 'Sale' }, { tags: [null] }, { tags: ['x'.repeat(33)] },
    { tags: Array.from({ length: 11 }, (_, i) => 'tag' + i) },
  ]) {
    await assert.rejects(service.updateProjectSettings(project.id, { autoStart: true, ...invalid }), /[Ff]older|[Tt]ag/);
  }
  assert.equal(store.getProject(project.id).autoStart, false);
  const moved = await service.updateProjectSettings(project.id, { folder: '  ' });
  assert.equal(moved.folder, undefined);
  assert.deepEqual(moved.tags, ['Sale', 'Staff']);
  assert.deepEqual((await service.updateProjectSettings(project.id, { tags: [] })).tags, []);
});

test('folder bulk actions include the ungrouped filter and keep other connectors running', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'cf-project-bulk-folder-'));
  const db = openStateDatabase(path.join(root, 'state.db'));
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  const store = new StateStore(db);
  const makeProject = (displayName, folder) => store.saveProject({ displayName, folder, path: root, profile: 'custom' }).id;
  const shop = makeProject('Shop', 'Commerce');
  const admin = makeProject('Admin', 'Commerce');
  const docs = makeProject('Docs', 'Other');
  const loose = makeProject('Loose');
  const running = new Set([shop, docs]);
  for (const id of [shop, admin, docs, loose]) store.saveSession({ projectId: id, processKey: id, state: 'running' });
  let globalStops = 0;
  const service = new TunnelKitService({
    store, quickWorkflow: { stop: async id => { running.delete(id); } }, namedWorkflow: {}, cloudflare: {},
    supervisor: { status: id => ({ state: running.has(id) ? 'running' : 'stopped' }), stopAll: async () => { globalStops++; } },
  });
  service.start = async id => { running.add(id); return { state: 'succeeded' }; };
  assert.deepEqual((await service.startAll({ folder: ' Commerce ' })).map(row => row.projectId), [admin]);
  assert.deepEqual((await service.startAll({ folder: '' })).map(row => row.projectId), [loose]);
  await service.stopAll({ folder: 'Commerce' });
  assert.deepEqual(running, new Set([docs, loose]));
  await service.stopAll({ folder: '' });
  assert.deepEqual(running, new Set([docs]));
  assert.equal(globalStops, 0);
  await service.stopAll();
  assert.equal(running.size, 0);
  assert.equal(globalStops, 1);
});

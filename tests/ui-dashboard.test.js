import test from 'node:test';
import assert from 'node:assert/strict';
import { createContext, runInContext } from 'node:vm';
import { dashboardPage } from '../dist/ui/page.js';
import { createServer } from '../dist/ui/server.js';

test('renders the English project dashboard and both guided setup choices', () => {
  const html = dashboardPage();
  assert.match(html, /Your tunnels/);
  assert.match(html, /Quick Tunnel/);
  assert.match(html, /Custom domain/);
  assert.match(html, /Saved projects/);
  assert.match(html, /Review changes/);
  assert.match(html, /data-action="doctor"/);
  assert.match(html, /v0\.1\.8/);
  assert.match(html, /Remove local/);
  assert.doesNotMatch(html, /No plan yet/);
  assert.match(html, /class="drawer"/);
  assert.match(html, /class="drawer-overlay"/);
  assert.match(html, /role="dialog" aria-modal="true"/);
  assert.doesNotMatch(html, /<dialog|showModal\(/);
  assert.match(html, /document\.body\.style\.overflow='hidden'/);
  assert.match(html, /e\.key(===|!==)'Escape'/);
  assert.match(html, /wizardTrigger\?\.focus/);
  assert.match(html, /<div class="drawer-overlay" data-close>/);
  assert.match(html, /<button class="close" data-close/);
  assert.match(html, /<button class="btn ghost" data-close>Cancel/);
  assert.match(html, /target===overlay/);
  assert.match(html, /!running/);
  assert.match(html, /publicUrl/);
  assert.match(html, /Copy URL/);
  assert.match(html, /navigator\.clipboard\.writeText/);
  assert.match(html, /data-action="details"/);
  assert.match(html, /\/api\/projects\//);
  assert.match(html, /cloudflareConnector/);
  assert.match(html, /result\.state==='failed'/, 'project actions surface workflow failures');
  assert.match(html, /Starting…/);
});

test('creates a service-injected UI server', () => {
  const service = { listProjects: async () => [], doctor: async () => ({ ok: true, checks: [] }) };
  const server = createServer({ service });
  assert.equal(typeof server.listen, 'function');
  server.close();
});

test('routes relink and local-only removal through protected mutations', async () => {
  const calls = [];
  const service = {
    listProjects: async () => [],
    doctor: async () => ({ ok: true, checks: [] }),
    relinkProject: async (id, nextPath) => calls.push(['relink', id, nextPath]),
    removeLocal: async id => calls.push(['remove', id]),
  };
  const server = createServer({ service, sessionToken: 'test-session-token' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    const request = (pathname, body) => fetch(`http://127.0.0.1:${port}${pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-confirmation-token': 'test-session-token' },
      body: JSON.stringify(body),
    });
    assert.equal((await request('/api/projects/p1/relink', { path: '/new/project' })).status, 200);
    assert.equal((await request('/api/projects/p1/remove-local', {})).status, 200);
    assert.deepEqual(calls, [['relink', 'p1', '/new/project'], ['remove', 'p1']]);
  } finally { server.close(); }
});

test('rejects credential-shaped fields at the local HTTP boundary', async () => {
  let called = false;
  const service = { prepareNamed: async () => { called = true; return {}; } };
  const server = createServer({ service, sessionToken: 'test-session-token' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    const response = await fetch(`http://127.0.0.1:${port}/api/plans/named`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-confirmation-token': 'test-session-token' },
      body: JSON.stringify({ hostname: 'dev.example.com', credentialsContent: 'must-not-enter-the-app' }),
    });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /secret or credential fields/i);
    assert.equal(called, false);
  } finally { server.close(); }
});

test('ships page scripts that parse', async () => {
  const { Script } = await import('node:vm');
  const html = dashboardPage('1.0.0', { shell: 'desktop', daemon: true });
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1]);
  assert.ok(scripts.length > 0);
  for (const source of scripts) assert.doesNotThrow(() => new Script(source), 'inline dashboard script must be valid JavaScript');
});

function dashboardScript(responses, boot = {}) {
  const listeners = new Map();
  const streamListeners = new Map();
  const elements = new Map();
  const calls = [];
  const element = selector => {
    if (!elements.has(selector)) elements.set(selector, { innerHTML: '', dataset: {}, children: [], value: '', addEventListener() {}, replaceChildren() {}, querySelector: () => ({}), classList: { toggle() {} } });
    return elements.get(selector);
  };
  const context = createContext({
    document: {
      getElementById: () => ({ textContent: JSON.stringify(boot) }),
      addEventListener: (type, listener) => listeners.set(type, [...(listeners.get(type) ?? []), listener]),
      querySelector: element,
      querySelectorAll: () => [],
    },
    setTimeout: () => {}, clearTimeout: () => {}, setInterval: () => {}, queueMicrotask,
    window: { EventSource: true },
    location: { port: '45900' },
    EventSource: class { addEventListener(type, listener) { streamListeners.set(type, listener); } },
    fetch: async (url, options) => {
      if (url === '/api/session') return new Promise(() => {});
      if (options.method === 'POST') calls.push([url, JSON.parse(options.body)]);
      const configured = responses[url];
      const [body, status] = (typeof configured === 'function' ? await configured(options) : configured) ?? [{}, 200];
      return Response.json(body, { status });
    },
  });
  const source = dashboardPage().match(/<script>([\s\S]*?)<\/script>/)[1];
  runInContext(source, context);
  const dispatch = async (type, target) => {
    for (const listener of listeners.get(type) ?? []) await listener({ target, preventDefault() {} });
  };
  return {
    calls, element, dispatch, streamEvent: (type, event) => streamListeners.get(type)(event),
    run: source => runInContext(source, context),
    click: (dataset, selector) => {
      const button = { dataset, closest: query => query === 'button,a' || (selector && query.includes(selector)) ? button : null, matches: () => false, hasAttribute: () => false };
      return dispatch('click', button);
    },
  };
}

test('shows a rejected account action in the dashboard toast', async () => {
  const page = dashboardScript({ '/api/accounts/a1/verify': [{ error: 'The account was removed.' }, 400] });
  await page.click({ account: 'verify', id: 'a1' }, '[data-account]');
  assert.match(page.element('#toast').innerHTML, /The account was removed/);
});

test('leaves the saved port in place when a numeric setting is cleared', async () => {
  const page = dashboardScript({});
  const input = { dataset: { setting: 'uiPort', saved: '4455' }, type: 'number', value: '', valueAsNumber: NaN };
  await page.dispatch('change', input);
  assert.equal(page.calls.length, 0);
  assert.equal(input.value, '4455');
  assert.match(page.element('#toast').innerHTML, /Enter a valid number/);
});

test('switch artwork leaves pointer clicks to the input and the settings label activates it', async () => {
  const html = dashboardPage();
  assert.match(html, /\.switch i\{[^}]*pointer-events:none/);
  const page = dashboardScript({});
  const field = page.run(`settingsFields({ definitions: [{ key: 'autoRestartOnCrash', type: 'boolean', label: 'Restart automatically' }], values: { autoRestartOnCrash: true } }, ['autoRestartOnCrash'])`);
  assert.match(field, /^<label class="setting setting-toggle">[\s\S]*Restart automatically[\s\S]*<input type="checkbox"[\s\S]*<\/label>$/);
});

test('an older settings load cannot replace the current tab with its error', async () => {
  let finishLoginStatus;
  const loginStatus = new Promise(resolve => { finishLoginStatus = resolve; });
  const page = dashboardScript({
    '/api/settings': [{ values: { autoRestartOnCrash: false, maxRestartAttempts: 5 }, definitions: [
      { key: 'maxRestartAttempts', group: 'tunnels', type: 'integer', label: 'Restart attempts', min: 1, max: 50 },
    ], capabilities: { platform: 'darwin' } }, 200],
    '/api/autostart': () => loginStatus,
  }, { daemon: true });
  const old = page.run("settingsTab='general';renderSettings()");
  await page.run("settingsTab='tunnels';renderSettings()");
  finishLoginStatus([{ error: 'Old tab failed' }, 400]);
  await old;
  assert.match(page.element('#settings-body').innerHTML, /data-setting="maxRestartAttempts"[^>]*disabled/);
  assert.doesNotMatch(page.element('#settings-body').innerHTML, /Old tab failed/);
});

test('shows settings that apply to the active mode and offers a cloudflared check', async () => {
  const page = dashboardScript({
    '/api/settings': [{ values: { uiPort: 7000, trayEnabled: true }, definitions: [
      { key: 'uiPort', group: 'general', type: 'integer', label: 'Local UI port' },
      { key: 'trayEnabled', group: 'general', type: 'boolean', label: 'Start the tray' },
    ], capabilities: { platform: 'linux', desktopInstalled: false } }, 200],
    '/api/updates': [{ cloudflared: {} }, 200],
    '/api/autostart': [{ supported: false }, 200],
  }, { daemon: false });
  await page.run('renderSettings()');
  assert.doesNotMatch(page.element('#settings-body').innerHTML, /data-setting="(?:uiPort|trayEnabled)"/);
  await page.run("settingsTab='cloudflared';renderSettings()");
  assert.match(page.element('#settings-body').innerHTML, /data-update="check"/);
  assert.doesNotMatch(page.element('#settings-body').innerHTML, /not found on PATH/);
});

test('Accounts offers a default selector and reveals account load failures', async () => {
  const page = dashboardScript({
    '/api/accounts': [{ accounts: [{ id: 'work', label: 'Work', tunnelCount: 2 }], defaultAccountId: 'work' }, 200],
    '/api/accounts/discover': [{ candidates: [] }, 200],
  });
  await page.run("settingsTab='accounts';renderSettings()");
  assert.match(page.element('#settings-body').innerHTML, /data-setting="defaultAccountId"/);
  assert.match(page.element('#settings-body').innerHTML, /value="work" selected/);
  const errorPage = dashboardScript({ '/api/accounts': [{ error: 'Accounts unavailable' }, 400] });
  await errorPage.run("settingsTab='accounts';renderSettings()");
  assert.match(errorPage.element('#settings-body').innerHTML, /Accounts unavailable/);
});

test('refreshes the named setup result when flushing resolves its stale DNS warning', async () => {
  const hostname = 'dev.example.com';
  const page = dashboardScript({
    '/api/execute': [{ state: 'succeeded', projectId: 'p1', publicUrl: 'https://' + hostname,
      localDns: { state: 'stale-cache', hostname, issue: { code: 'LOCAL_DNS_STALE', reason: 'Stale DNS warning', fix: 'Clear the DNS cache.' } },
    }, 200],
    '/api/dns/flush': [{ results: [{ state: 'ok', hostname }], warnings: [] }, 200],
  });
  await page.run("mode='named';stage=1;plan={id:'plan',confirmations:[]};next()");
  const result = page.element('#result');
  assert.match(result.innerHTML, /Stale DNS warning/);
  await page.click({ action: 'dns-flush' });
  assert.match(page.element('#toast').innerHTML, /DNS cache cleared/);
  assert.doesNotMatch(result.innerHTML, /Stale DNS warning|data-action="dns-flush"/);
  assert.match(result.innerHTML, /Connector started/);
  assert.match(result.innerHTML, /https:\/\/dev\.example\.com/);
});

test('renders a project stream change once an open menu closes', async () => {
  const page = dashboardScript({});
  page.run("render=()=>{q('#summary').textContent=projects[0].status};openMenu={};connectStream()");
  page.streamEvent('projects', { data: JSON.stringify({ projects: [{ id: 'p1', status: 'Running' }] }) });
  assert.equal(page.element('#summary').textContent, undefined);
  page.run('closeMenus()');
  await Promise.resolve();
  assert.equal(page.element('#summary').textContent, 'Running');
});

test('keeps per-project failures and recovery actions from Start all', async () => {
  const page = dashboardScript({
    '/api/projects/start-all': [{ results: [
      { projectId: 'p1', result: { state: 'failed', error: { code: 'DNS_RECORD_EXISTS', reason: 'DNS record exists.' } } },
      { projectId: 'p2', result: { state: 'succeeded' } },
    ] }, 200],
  });
  page.run("projectErrors.p2={title:'Old error'}");
  await page.click({ action: 'start-all' });
  const row = page.run("row({id:'p1',kind:'named',status:'Stopped'})");
  assert.match(row, /DNS record exists/);
  assert.match(row, /Replace DNS record/);
  assert.doesNotMatch(page.run("row({id:'p2',kind:'quick',status:'Stopped'})"), /Old error/);
  assert.match(page.element('#toast').innerHTML, /1 tunnel could not start/);
});

test('offers relinking for a missing project folder and submits the replacement path', async () => {
  const page = dashboardScript({ '/api/projects/p1/relink': [{}, 200] });
  const row = page.run("row({id:'p1',displayName:'Shop',path:'/old/shop',status:'Needs attention'})");
  assert.match(row, /Project folder is missing/);
  assert.match(row, /data-relink-project="p1"/);
  assert.doesNotMatch(page.run("row({id:'p1',path:'/old/shop',status:'Stopped'})"), /data-relink-project/);
  const form = { dataset: { relinkProject: 'p1' }, elements: { path: { value: ' /new/shop ' } }, querySelector: () => ({}) };
  await page.dispatch('submit', form);
  assert.deepEqual(page.calls, [['/api/projects/p1/relink', { path: '/new/shop' }]]);
  assert.match(page.element('#toast').innerHTML, /Project folder updated/);
});

test('pushes project changes over Server-Sent Events only when they change', async () => {
  let projects = [{ id: 'p1', status: 'Stopped' }];
  const server = createServer({ service: { listProjects: async () => projects }, streamIntervalMs: 50 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const controller = new AbortController();
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/stream`, { signal: controller.signal });
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    const reader = response.body.getReader(); const decoder = new TextDecoder(); let text = '';
    const readUntil = async pattern => { while (!pattern.test(text)) text += decoder.decode((await reader.read()).value); };
    await readUntil(/"Stopped"/);
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(text.match(/event: projects/g).length, 1, 'no repeat while nothing changed');
    projects = [{ id: 'p1', status: 'Running' }];
    await readUntil(/"Running"/);
    assert.equal(text.match(/event: projects/g).length, 2);
  } finally { controller.abort(); server.closeAllConnections(); server.close(); }
});

test('renders escaped folder labels and interactive project tags', () => {
  const page = dashboardScript({});
  const section = { dataset: {} };
  page.run('document.createElement=()=>q("#test-folder")');
  Object.assign(page.element('#test-folder'), section);
  const folder = page.run('createFolderSection("<Work>")');
  assert.equal(folder.dataset.folderGroup, '<Work>');
  assert.match(folder.innerHTML, /&lt;Work&gt;.*Start folder.*Stop folder/);
  assert.match(page.run('createFolderSection("").innerHTML'), />Ungrouped</);
  const row = page.run('row({id:"p1",tags:["A&B"],kind:"quick"})');
  assert.match(row, /<button class="tag" type="button" data-filter-tag="A&amp;B">A&amp;B<\/button>/);
});

test('routes folder and tag settings and preserves the empty folder bulk filter', async t => {
  const calls = [];
  const service = {
    updateProjectSettings: async (id, grouping) => { calls.push(['settings', id, grouping]); },
    startAll: async filter => { calls.push(['start', filter]); return []; },
    stopAll: async filter => { calls.push(['stop', filter]); },
  };
  const server = createServer({ service, sessionToken: 'grouping-token' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body) => fetch(url + path, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-confirmation-token': 'grouping-token' },
    body: JSON.stringify(body),
  });
  assert.equal((await post('/api/projects/p1/settings', { folder: 'Work', tags: ['Blue'] })).status, 200);
  assert.equal((await post('/api/projects/start-all', { folder: 'Work' })).status, 200);
  assert.equal((await post('/api/projects/stop-all', { folder: '' })).status, 200);
  assert.deepEqual(calls, [['settings', 'p1', { folder: 'Work', tags: ['Blue'] }], ['start', { folder: 'Work' }], ['stop', { folder: '' }]]);
});

test('round-trips tags saved through the CLI that contain commas or quotes', () => {
  const page = dashboardScript({});
  const result = page.run(`tagsFromInput(['Front, back', 'Say "hi"', 'QA'].map(formatTag).join(', '))`);
  assert.deepEqual([...result], ['Front, back', 'Say "hi"', 'QA']);
});

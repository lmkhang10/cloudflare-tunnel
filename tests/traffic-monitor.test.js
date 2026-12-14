import test from 'node:test';
import assert from 'node:assert/strict';
import { ActivityFeed, TrafficMonitor, trafficProblems } from '../dist/index.js';

const summary = (overrides = {}) => ({
  hostname: 'app.example.com', since: '', until: '', hours: 1, requests: 1000, visits: 0, bytes: 0,
  classes: { '2xx': 700, '3xx': 0, '4xx': 100, '5xx': 200, other: 0 }, serverErrorRate: 0.2, clientErrorRate: 0.1,
  topErrors: [{ status: 504, count: 150 }, { status: 404, count: 100 }, { status: 530, count: 50 }], hourly: [],
  details: { errorPaths: [], countries: [], cache: [], bots: { total: 0, categories: [] }, findings: ['/push-sw.js caused 60% of the errors (404): something keeps asking for a file.', '150 requests timed out (504): the app took too long to answer, or the tunnel could not reach it.'] },
  ...overrides,
});

test('an hour with many 5xx and one failing path gives two problems', () => {
  const problems = trafficProblems(summary(), 10);
  assert.deepEqual(problems.map(problem => problem.key), ['5xx', 'path:/push-sw.js']);
  assert.match(problems[0].message, /^20% of requests to app\.example\.com in the last hour failed \(504 ×150, 530 ×50\)\. 150 requests timed out/);
  assert.deepEqual(trafficProblems(summary(), 25).map(problem => problem.key), ['path:/push-sw.js'], 'below the threshold');
  assert.deepEqual(trafficProblems(summary({ classes: { '2xx': 10, '3xx': 0, '4xx': 5, '5xx': 10, other: 0 }, serverErrorRate: 0.4 }), 10), [], 'too few errors to matter');
});

test('the monitor notifies once per problem and reports when it clears', async () => {
  const feed = new ActivityFeed();
  let current = summary(); let settings = { notifyOnTrafficProblems: true, trafficAlertErrorRate: 10 }; let workers = [{ accountId: 'a1', label: 'work', warning: 'Workers have used 85% of today\'s free requests.' }];
  const logs = [];
  const monitor = new TrafficMonitor({
    projects: () => [{ projectId: 'p1', name: 'Shop' }], traffic: async () => current, workers: async () => workers,
    settings: () => settings, feed, log: (level, message) => logs.push(message),
  });
  await monitor.check();
  let events = feed.list().events;
  assert.deepEqual(events.map(event => [event.title, event.notify]), [['Shop: many failed requests', true], ['Shop: errors from /push-sw.js', true], ['work: Worker requests near the daily limit', true]]);
  assert.equal(events[0].type, 'traffic-alert'); assert.equal(events[0].projectId, 'p1');

  await monitor.check();
  assert.equal(feed.list().events.length, 3, 'nothing repeated while the problems last');

  // A failed read keeps the problem open instead of calling it solved.
  const healthy = current; current = undefined;
  monitor.deps.traffic = async () => { throw new Error('timeout'); };
  await monitor.check();
  assert.equal(feed.list().events.length, 3); assert.match(logs[0], /Traffic check for Shop failed: timeout/);

  monitor.deps.traffic = async () => summary({ classes: { '2xx': 990, '3xx': 0, '4xx': 10, '5xx': 0, other: 0 }, serverErrorRate: 0, topErrors: [], details: { ...healthy.details, findings: [] } });
  workers = [{ accountId: 'a1', label: 'work' }];
  await monitor.check();
  events = feed.list().events.slice(3);
  assert.deepEqual(events.map(event => [event.title, event.notify]), [['Shop: back to normal', false], ['Shop: back to normal', false], ['work: back to normal', false]]);

  settings = { ...settings, notifyOnTrafficProblems: false };
  monitor.deps.traffic = async () => healthy;
  await monitor.check();
  assert.equal(feed.list().events.length, 6, 'off means no reads and no notifications');
});

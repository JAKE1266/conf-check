/** Path lookup, flatten, diff, and lint tests. */
import assert from 'node:assert/strict';
import { parsePath, getPath, flatten, diffConfig, lintConfig, summarize } from '../lib/structure.js';

let n = 0;
const test = (name, fn) => {
  try { fn(); console.log(`ok   ${name}`); n++; }
  catch (e) { console.error(`FAIL ${name}\n     ${e.stack}`); process.exitCode = 1; }
};

const doc = {
  server: { host: 'localhost', port: 8080, tls: [{ cert: '/a' }, { cert: '/b' }] },
  'weird.key': 1,
  list: [10, 20],
};

test('parsePath handles dots, indices, wildcards, quoted segments', () => {
  assert.deepEqual(parsePath('server.port'), ['server', 'port']);
  assert.deepEqual(parsePath('server.tls[0].cert'), ['server', 'tls', 0, 'cert']);
  assert.deepEqual(parsePath('a["weird.key"]'), ['a', 'weird.key']);
  assert.deepEqual(parsePath('servers[*].port'), ['servers', { wildcard: true }, 'port']);
  assert.deepEqual(parsePath(''), []);
  assert.deepEqual(parsePath('.'), []);
});

test('getPath resolves values', () => {
  assert.deepEqual(getPath(doc, 'server.port'), { found: true, value: 8080 });
  assert.deepEqual(getPath(doc, 'server.tls[1].cert'), { found: true, value: '/b' });
  assert.deepEqual(getPath(doc, 'list[0]'), { found: true, value: 10 });
  assert.deepEqual(getPath(doc, '["weird.key"]'), { found: true, value: 1 });
});

test('getPath reports misses without throwing', () => {
  assert.equal(getPath(doc, 'server.nope').found, false);
  assert.equal(getPath(doc, 'server.port.deep').found, false);
  assert.equal(getPath(doc, 'list[9]').found, false);
  assert.equal(getPath(doc, 'server[0]').found, false);
});

test('getPath wildcard fans out', () => {
  assert.deepEqual(getPath(doc, 'server.tls[*].cert'), { found: true, value: ['/a', '/b'] });
});

test('getPath whole document', () => {
  assert.deepEqual(getPath(doc, ''), { found: true, value: doc });
});

test('getPath does not read prototype properties', () => {
  assert.equal(getPath({}, 'constructor').found, false);
  assert.equal(getPath({}, '__proto__').found, false);
});

test('flatten produces dotted paths', () => {
  assert.deepEqual(flatten({ a: { b: [1, 2] } }), { 'a.b.0': 1, 'a.b.1': 2 });
  assert.deepEqual(flatten({ a: [] }), { a: [] });
  assert.deepEqual(flatten({ a: {} }), { a: {} });
});

test('diffConfig detects added, removed, changed', () => {
  const d = diffConfig({ a: 1, b: 2 }, { a: 1, b: 3, c: 4 });
  assert.deepEqual(d.added, [{ path: 'c', value: 4 }]);
  assert.deepEqual(d.removed, []);
  assert.deepEqual(d.changed, [{ path: 'b', from: 2, to: 3 }]);
});

test('diffConfig reports removals', () => {
  const d = diffConfig({ a: 1, b: 2 }, { a: 1 });
  assert.deepEqual(d.removed, [{ path: 'b', value: 2 }]);
});

test('diffConfig is type-strict', () => {
  const d = diffConfig({ a: 1 }, { a: '1' });
  assert.deepEqual(d.changed, [{ path: 'a', from: 1, to: '1' }]);
});

test('diffConfig treats array order as significant', () => {
  const d = diffConfig({ a: [1, 2] }, { a: [2, 1] });
  assert.equal(d.changed.length, 2);
});

test('diffConfig handles nested and null', () => {
  const d = diffConfig({ a: { b: null } }, { a: { b: 1 } });
  assert.deepEqual(d.changed, [{ path: 'a.b', from: null, to: 1 }]);
});

test('diffConfig of equal docs is empty', () => {
  const d = diffConfig({ a: { b: [1, { c: 2 }] } }, { a: { b: [1, { c: 2 }] } });
  assert.deepEqual(d, { added: [], removed: [], changed: [] });
});

test('lint flags numeric strings', () => {
  const f = lintConfig({ port: '8080' });
  assert.ok(f.some((x) => x.rule === 'numeric-string' && x.path === 'port'));
});

test('lint does not flag real strings as numeric', () => {
  const f = lintConfig({ host: 'localhost', path: '/a/b' });
  assert.equal(f.filter((x) => x.rule === 'numeric-string').length, 0);
});

test('lint flags inline secrets as error', () => {
  const f = lintConfig({ api: { api_key: 'sk-abcdefghijklmnopqrstuvwx' } });
  const hit = f.find((x) => x.rule === 'secret-inline');
  assert.ok(hit);
  assert.equal(hit.severity, 'error');
});

test('lint flags long plaintext secrets as warning', () => {
  const f = lintConfig({ db: { password: 'hunter2hunter2hunter2' } });
  const hit = f.find((x) => x.rule === 'secret-inline');
  assert.ok(hit);
  assert.equal(hit.severity, 'warning');
});

test('lint does not flag a placeholder secret as error', () => {
  const f = lintConfig({ api_key: 'changeme' });
  const hit = f.find((x) => x.rule === 'secret-inline');
  assert.equal(hit, undefined);
});

test('lint flags credentials embedded in URLs', () => {
  const f = lintConfig({ db: { url: 'postgres://user:pass@host/db' } });
  assert.ok(f.some((x) => x.rule === 'url-credentials'));
});

test('lint flags non-finite numbers', () => {
  const f = lintConfig({ ratio: Infinity });
  assert.ok(f.some((x) => x.rule === 'non-finite'));
});

test('summarize counts by severity', () => {
  const s = summarize([{ severity: 'error' }, { severity: 'warning' }, { severity: 'warning' }]);
  assert.deepEqual(s, { error: 1, warning: 2, info: 0 });
});

test('clean config produces no findings', () => {
  const f = lintConfig({ server: { host: 'localhost', port: 8080 }, debug: false });
  assert.deepEqual(f, []);
});

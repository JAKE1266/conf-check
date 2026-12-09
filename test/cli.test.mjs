/** CLI end-to-end tests: real files, real process, real exit codes. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conf-check-cli-'));

let n = 0;
const test = (name, fn) => {
  try { fn(); console.log(`ok   ${name}`); n++; }
  catch (e) { console.error(`FAIL ${name}\n     ${e.stack}`); process.exitCode = 1; }
};

const write = (name, content) => {
  const p = path.join(dir, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf8');
  return p;
};

// run() must NOT use spawnSync with a piped stdout under DSH's sandbox...
// but this suite runs standalone; keep stdio piped so we can assert on output.
const run = (...args) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
};

const yamlFile = write('config.yaml', [
  'server:',
  '  host: localhost',
  '  port: 8080',
  '  tls:',
  '    - cert: /a.pem',
  'tags: [a, b]',
  'debug: false',
].join('\n'));

const tomlFile = write('config.toml', [
  '[server]',
  'host = "example.com"',
  'port = 9000',
  '',
  '[server.tls]',
  'cert = "/b.pem"',
].join('\n'));

const jsonFile = write('config.json', '{"a": 1, "b": [1, 2]}');
const badFile = write('bad.yaml', 'a: 1\n\tb: 2\n');
const badJson = write('bad.json', '{\n  "a": 1,\n  "b":\n}\n');
const envFile = write('.env', 'PORT=8080\nAPI_KEY=sk-abcdefghijklmnopqrstuvwx\nDB_URL=postgres://u:p@h/db\n');
const cleanFile = write('clean.env', 'HOST=localhost\nPORT=8080\n');

test('check passes on valid YAML', () => {
  const r = run('check', yamlFile);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /server/);
  assert.match(r.out, /\[yaml\]/);
});

test('check passes on valid TOML and JSON', () => {
  assert.equal(run('check', tomlFile).code, 0);
  assert.equal(run('check', jsonFile).code, 0);
});

test('check reports a YAML syntax error with location', () => {
  const r = run('check', badFile);
  assert.equal(r.code, 1, 'must fail');
  assert.match(r.err, /制表符/);
});

test('check reports a JSON syntax error with a line number', () => {
  const r = run('check', badJson);
  assert.equal(r.code, 1);
  assert.match(r.err, /line \d+/);
});

test('check --json emits parseable object', () => {
  const r = run('check', jsonFile, '--json');
  assert.equal(r.code, 0);
  const parsed = JSON.parse(r.out);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.files[0].format, 'json');
});

test('check fails cleanly on a missing file', () => {
  const r = run('check', path.join(dir, 'nope.yaml'));
  assert.equal(r.code, 1);
  assert.match(r.err, /文件不存在/);
});

test('get resolves a nested path', () => {
  const r = run('get', yamlFile, 'server.port');
  assert.equal(r.code, 0);
  assert.equal(r.out.trim(), '8080');
});

test('get resolves an indexed path across formats', () => {
  assert.equal(run('get', yamlFile, 'server.tls[0].cert').out.trim(), '/a.pem');
  assert.equal(run('get', tomlFile, 'server.tls.cert').out.trim(), '/b.pem');
});

test('get prints objects as JSON', () => {
  const r = run('get', yamlFile, 'server');
  assert.deepEqual(JSON.parse(r.out), { host: 'localhost', port: 8080, tls: [{ cert: '/a.pem' }] });
});

test('get fails on a missing path', () => {
  const r = run('get', yamlFile, 'server.nope');
  assert.equal(r.code, 1);
  assert.match(r.err, /路径不存在/);
});

test('keys lists leaf paths sorted', () => {
  const r = run('keys', yamlFile);
  assert.equal(r.code, 0);
  const paths = r.out.trim().split('\n');
  assert.ok(paths.includes('server.port'));
  assert.ok(paths.includes('server.tls.0.cert'));
  assert.deepEqual(paths, [...paths].sort());
});

test('diff detects a change across formats', () => {
  const r = run('diff', yamlFile, tomlFile);
  assert.equal(r.code, 0, 'diff differences are not a failure');
  assert.match(r.out, /~ server\.host/);
  assert.match(r.out, /~ server\.port/);
});

test('diff of identical documents says no difference', () => {
  const same = write('same.yaml', 'server:\n  host: localhost\n  port: 8080\n  tls:\n    - cert: /a.pem\ntags: [a, b]\ndebug: false\n');
  const r = run('diff', yamlFile, same);
  assert.equal(r.code, 0);
  assert.match(r.out, /无差异/);
});

test('diff --json is machine readable', () => {
  const r = run('diff', yamlFile, tomlFile, '--json');
  const d = JSON.parse(r.out);
  assert.ok(d.changed.length > 0);
  assert.ok(d.changed.every((c) => 'path' in c && 'from' in c && 'to' in c));
});

test('lint flags secrets and inline credentials', () => {
  const r = run('lint', envFile);
  assert.equal(r.code, 1, 'errors present -> exit 1');
  assert.match(r.out, /secret-inline/);
  assert.match(r.out, /url-credentials/);
});

test('lint passes on a clean file', () => {
  const r = run('lint', cleanFile);
  assert.equal(r.code, 0, r.out + r.err);
});

test('lint --strict fails on warnings only', () => {
  const warnOnly = write('warn.env', 'PORT=8080\n');
  assert.equal(run('lint', warnOnly).code, 0, 'warning alone is not a failure by default');
  assert.equal(run('lint', warnOnly, '--strict').code, 1, '--strict promotes warnings');
});

test('lint reports an unparseable file as an error finding', () => {
  const r = run('lint', badFile);
  assert.equal(r.code, 1);
  assert.match(r.out + r.err, /parse|制表符/);
});

test('unknown command exits 2', () => {
  const r = run('frobnicate');
  assert.equal(r.code, 2);
  assert.match(r.err, /未知命令/);
});

test('missing arguments exit 2', () => {
  assert.equal(run('get', yamlFile).code, 2);
  assert.equal(run('diff', yamlFile).code, 2);
});

test('unknown option exits 2', () => {
  assert.equal(run('check', yamlFile, '--nope').code, 2);
});

test('--version prints the package version', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const r = run('--version');
  assert.equal(r.code, 0);
  assert.equal(r.out.trim(), pkg.version);
});

test('--help exits 0 and lists commands', () => {
  const r = run('--help');
  assert.equal(r.code, 0);
  for (const c of ['check', 'get', 'keys', 'diff', 'lint']) assert.match(r.out, new RegExp(c));
});

test('--format overrides extension detection', () => {
  const misleading = write('actually-toml.yaml', 'a = 1\n');
  assert.equal(run('get', misleading, 'a').code, 0, 'sniffed as TOML by content');
  assert.equal(run('get', misleading, 'a', '--format', 'toml').out.trim(), '1');
});

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${n} passed${process.exitCode ? ', some FAILED' : ', 0 failed'}`);

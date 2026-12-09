/** JSON / JSONC / TOML / .env / INI reader tests. */
import assert from 'node:assert/strict';
import { parseConfig, parseToml, parseEnv, parseIni, detectFormat, ConfigError } from '../lib/formats.js';

let n = 0;
const test = (name, fn) => {
  try { fn(); console.log(`ok   ${name}`); n++; }
  catch (e) { console.error(`FAIL ${name}\n     ${e.stack}`); process.exitCode = 1; }
};

test('JSON basic', () => {
  assert.deepEqual(parseConfig('{"a":1,"b":[1,2]}', { format: 'json' }), { a: 1, b: [1, 2] });
});

test('JSON error reports line and column', () => {
  try {
    parseConfig('{\n  "a": 1,\n  "b": \n}', { format: 'json' });
    assert.fail('should throw');
  } catch (e) {
    assert.ok(e instanceof ConfigError);
    assert.ok(e.line >= 2, `line=${e.line}`);
  }
});

test('JSONC strips line and block comments', () => {
  const src = '{\n  // line comment\n  "a": 1, /* block */ "b": 2\n}';
  assert.deepEqual(parseConfig(src, { format: 'jsonc' }), { a: 1, b: 2 });
});

test('JSONC does not strip // inside strings', () => {
  assert.deepEqual(parseConfig('{"url":"https://x//y"}', { format: 'jsonc' }), { url: 'https://x//y' });
});

test('TOML basic tables', () => {
  const v = parseToml('[server]\nhost = "localhost"\nport = 8080\n[tools]\nenabled = true');
  assert.deepEqual(v, { server: { host: 'localhost', port: 8080 }, tools: { enabled: true } });
});

test('TOML dotted keys and nested tables', () => {
  assert.deepEqual(parseToml('[a.b]\nc = 1'), { a: { b: { c: 1 } } });
  assert.deepEqual(parseToml('a.b = 1'), { a: { b: 1 } });
});

test('TOML arrays and array of tables', () => {
  assert.deepEqual(parseToml('a = [1, 2, 3]'), { a: [1, 2, 3] });
  assert.deepEqual(parseToml('[[s]]\nn = 1\n[[s]]\nn = 2'), { s: [{ n: 1 }, { n: 2 }] });
});

test('TOML inline tables', () => {
  assert.deepEqual(parseToml('p = {x = 1, y = "two"}'), { p: { x: 1, y: 'two' } });
});

test('TOML numeric forms', () => {
  const v = parseToml('a = 1_000\nb = 0xff\nc = 0o755\nd = 0b1010\ne = 1.5\nf = -2e3\ng = inf');
  assert.equal(v.a, 1000);
  assert.equal(v.b, 255);
  assert.equal(v.c, 493);
  assert.equal(v.d, 10);
  assert.equal(v.e, 1.5);
  assert.equal(v.f, -2000);
  assert.equal(v.g, Infinity);
});

test('TOML strings: basic, literal, multi-line', () => {
  assert.equal(parseToml('a = "x\\ty"').a, 'x\ty');
  assert.equal(parseToml("a = 'no \\t escape'").a, 'no \\t escape');
  assert.equal(parseToml('a = """\nline1\nline2"""').a, 'line1\nline2');
});

test('TOML comments and blank lines', () => {
  assert.deepEqual(parseToml('# hi\n\na = 1 # trailing\n'), { a: 1 });
});

test('TOML date-times stay ISO strings', () => {
  assert.equal(parseToml('d = 2024-01-02T03:04:05Z').d, '2024-01-02T03:04:05Z');
  assert.equal(parseToml('d = 2024-01-02').d, '2024-01-02');
});

test('TOML rejects duplicate keys', () => {
  assert.throws(() => parseToml('a = 1\na = 2'), /重复的键/);
});

test('TOML multi-line array', () => {
  assert.deepEqual(parseToml('a = [\n  1,\n  2,\n]'), { a: [1, 2] });
});

test('.env parsing', () => {
  const v = parseEnv('# comment\nA=1\nB="two words"\nC=no comment # here\nexport D=4');
  assert.deepEqual(v, { A: '1', B: 'two words', C: 'no comment', D: '4' });
});

test('.env rejects malformed line', () => {
  assert.throws(() => parseEnv('not a pair'), ConfigError);
});

test('INI parsing', () => {
  const v = parseIni('[db]\nhost=localhost\nport=5432\n[ui]\ntheme = dark');
  assert.deepEqual(v, { db: { host: 'localhost', port: '5432' }, ui: { theme: 'dark' } });
});

test('format detection by extension', () => {
  assert.equal(detectFormat('a.json'), 'json');
  assert.equal(detectFormat('a.yaml'), 'yaml');
  assert.equal(detectFormat('a.yml'), 'yaml');
  assert.equal(detectFormat('a.toml'), 'toml');
  assert.equal(detectFormat('a.env'), 'env');
  assert.equal(detectFormat('a.ini'), 'ini');
});

test('format detection falls back to content', () => {
  assert.equal(detectFormat('a', '{"a":1}'), 'json');
  assert.equal(detectFormat('a', 'x: 1'), 'yaml');
});

test('same document in three formats parses to the same value', () => {
  const json = parseConfig('{"name":"app","port":8080,"tags":["a","b"]}', { format: 'json' });
  const yaml = parseConfig('name: app\nport: 8080\ntags: [a, b]', { format: 'yaml' });
  const toml = parseConfig('name = "app"\nport = 8080\ntags = ["a", "b"]', { format: 'toml' });
  assert.deepEqual(json, yaml);
  assert.deepEqual(json, toml);
});

test('prototype pollution via TOML/env/INI is blocked', () => {
  parseToml('__proto__ = 1');
  parseEnv('__proto__=1');
  parseIni('[__proto__]\nx=1');
  assert.equal({}.x, undefined);
  assert.equal({}.polluted, undefined);
});

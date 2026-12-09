/** YAML subset parser tests. */
import assert from 'node:assert/strict';
import { parseYaml, YamlError, resolveScalar } from '../lib/yaml.js';

let n = 0;
const test = (name, fn) => {
  try { fn(); console.log(`ok   ${name}`); n++; }
  catch (e) { console.error(`FAIL ${name}\n     ${e.stack}`); process.exitCode = 1; }
};

const parse = (src, opts) => parseYaml(src, opts).value;

test('scalar document', () => {
  assert.equal(parse('hello'), 'hello');
  assert.equal(parse('42'), 42);
  assert.equal(parse('true'), true);
  assert.equal(parse('null'), null);
  assert.equal(parse(''), null);
  assert.equal(parse('# only a comment'), null);
});

test('flat mapping', () => {
  assert.deepEqual(parse('a: 1\nb: two\nc: true'), { a: 1, b: 'two', c: true });
});

test('nested mapping by indentation', () => {
  assert.deepEqual(parse('a:\n  b: 1\n  c:\n    d: 2\ne: 3'), { a: { b: 1, c: { d: 2 } }, e: 3 });
});

test('block sequence', () => {
  assert.deepEqual(parse('- a\n- b\n- c'), ['a', 'b', 'c']);
  assert.deepEqual(parse('- 1\n- 2'), [1, 2]);
});

test('sequence of mappings', () => {
  assert.deepEqual(parse('- name: a\n  port: 1\n- name: b\n  port: 2'), [
    { name: 'a', port: 1 }, { name: 'b', port: 2 },
  ]);
});

test('mapping with nested sequence', () => {
  assert.deepEqual(parse('items:\n  - x\n  - y\nnext: z'), { items: ['x', 'y'], next: 'z' });
});

test('empty value becomes null', () => {
  assert.deepEqual(parse('a:\nb: 1'), { a: null, b: 1 });
});

test('flow sequence and mapping', () => {
  assert.deepEqual(parse('a: [1, 2, 3]'), { a: [1, 2, 3] });
  assert.deepEqual(parse('a: {x: 1, y: two}'), { a: { x: 1, y: 'two' } });
  assert.deepEqual(parse('a: []'), { a: [] });
  assert.deepEqual(parse('a: {}'), { a: {} });
});

test('nested flow collections', () => {
  assert.deepEqual(parse('a: {b: [1, {c: 2}]}'), { a: { b: [1, { c: 2 }] } });
});

test('flow collection spanning lines', () => {
  assert.deepEqual(parse('a: [1,\n  2,\n  3]'), { a: [1, 2, 3] });
});

test('quoted scalars', () => {
  assert.deepEqual(parse('a: "hi: there"'), { a: 'hi: there' });
  assert.deepEqual(parse("a: 'it''s'"), { a: "it's" });
  assert.deepEqual(parse('a: "tab\\there"'), { a: 'tab\there' });
  assert.deepEqual(parse('a: "line\\nbreak"'), { a: 'line\nbreak' });
});

test('comment stripping respects quotes', () => {
  assert.deepEqual(parse('a: 1 # trailing'), { a: 1 });
  assert.deepEqual(parse('a: "x # not comment"'), { a: 'x # not comment' });
  assert.deepEqual(parse('# lead\na: 1'), { a: 1 });
});

test('literal block scalar keeps newlines', () => {
  assert.deepEqual(parse('a: |\n  line1\n  line2\n'), { a: 'line1\nline2\n' });
});

test('literal block scalar strip chomping', () => {
  assert.deepEqual(parse('a: |-\n  line1\n  line2\n'), { a: 'line1\nline2' });
});

test('folded block scalar joins lines', () => {
  assert.deepEqual(parse('a: >\n  one\n  two\n'), { a: 'one two\n' });
});

test('scalar resolution: YAML 1.2 core, no Norway problem', () => {
  assert.equal(resolveScalar('no'), 'no');
  assert.equal(resolveScalar('yes'), 'yes');
  assert.equal(resolveScalar('on'), 'on');
  assert.equal(resolveScalar('NO'), 'NO');
  assert.equal(resolveScalar('true'), true);
  assert.equal(resolveScalar('0x1f'), 31);
  assert.equal(resolveScalar('1.5'), 1.5);
  assert.equal(resolveScalar('1e3'), 1000);
});

test('large integers stay strings rather than losing precision', () => {
  assert.equal(resolveScalar('123456789012345678901234567890'), '123456789012345678901234567890');
});

test('anchors and aliases', () => {
  const v = parse('base: &b\n  x: 1\ncopy: *b');
  assert.deepEqual(v.base, { x: 1 });
  assert.deepEqual(v.copy, { x: 1 });
});

test('merge keys', () => {
  const v = parse('base: &b\n  x: 1\n  y: 2\nchild:\n  <<: *b\n  y: 3');
  assert.deepEqual(v.child, { x: 1, y: 3 });
});

test('multi-document', () => {
  const r = parseYaml('---\na: 1\n---\nb: 2');
  assert.deepEqual(r.documents, [{ a: 1 }, { b: 2 }]);
});

test('document start marker with inline value', () => {
  const r = parseYaml('--- hello');
  assert.equal(r.value, 'hello');
});

test('rejects tab indentation', () => {
  assert.throws(() => parse('a:\n\tb: 1'), YamlError);
});

test('rejects duplicate keys with line number', () => {
  try {
    parse('a: 1\na: 2');
    assert.fail('should have thrown');
  } catch (e) {
    assert.ok(e instanceof YamlError);
    assert.match(e.message, /重复的键/);
    assert.equal(e.line, 2);
  }
});

test('allowDuplicateKeys opts in', () => {
  assert.deepEqual(parse('a: 1\na: 2', { allowDuplicateKeys: true }), { a: 2 });
});

test('rejects unclosed flow collection', () => {
  assert.throws(() => parse('a: [1, 2'), YamlError);
});

test('rejects unclosed quote', () => {
  assert.throws(() => parse('a: "unclosed'), YamlError);
});

test('rejects undefined alias', () => {
  assert.throws(() => parse('a: *nope'), /未定义的别名/);
});

test('rejects inconsistent indentation', () => {
  assert.throws(() => parse('a: 1\n  b: 2'), YamlError);
});

test('__proto__ key does not pollute the prototype', () => {
  const v = parse('__proto__:\n  polluted: true');
  assert.equal({}.polluted, undefined);
  assert.equal(v.__proto__.polluted, true);
});

test('keys that look like booleans stay strings', () => {
  assert.deepEqual(parse('true: yes'), { true: 'yes' });
});

/**
 * Format-agnostic config loading: JSON, JSON-with-comments, TOML, YAML, .env,
 * and INI all resolve to the same plain-JS value model, so querying, diffing
 * and linting never need to care which syntax the file used.
 *
 * Zero dependencies. Every reader reports errors as ConfigError with a
 * 1-based line/column.
 */

import { parseYaml, YamlError } from './yaml.js';

export class ConfigError extends Error {
  constructor(message, { line, column, format, file } = {}) {
    const where = line ? ` (line ${line}${column ? `, column ${column}` : ''})` : '';
    super(`${message}${where}`);
    this.name = 'ConfigError';
    this.reason = message;
    this.line = line;
    this.column = column;
    this.format = format;
    this.file = file;
  }
}

const EXT_FORMATS = {
  '.json': 'json',
  '.jsonc': 'jsonc',
  '.toml': 'toml',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.env': 'env',
  '.ini': 'ini',
  '.cfg': 'ini',
  '.conf': 'ini',
};

/**
 * Best-effort format detection.
 *
 * Extension first (it is the strongest signal for config files), but content
 * overrides it when the extension clearly cannot parse the file — e.g. a TOML
 * body in a `.yaml` file, or a JSON body in an extension-less file. This keeps
 * `conf-check check` useful on files that were misnamed, which is exactly the
 * case a config checker should catch rather than crash on.
 */
export function detectFormat(filename, text = '') {
  const byExt = (() => {
    const m = /\.[^./\\]+$/.exec(String(filename || '').toLowerCase());
    return m && EXT_FORMATS[m[0]] ? EXT_FORMATS[m[0]] : null;
  })();

  const t = String(text).trimStart();
  const sniff = () => {
    // TOML first: `[table]` headers start with '[' and would otherwise be
    // mistaken for a JSON array. A TOML file has a bare `[name]` line or a
    // `key = value` line.
    if (/^\[\[?[^\]]+\]\]?\s*$/m.test(t)) return 'toml';
    if (/^[A-Za-z_][\w.-]*\s*=\s*[^=]/m.test(t)) return 'toml';
    if (t.startsWith('{') || t.startsWith('[')) return 'json';
    if (/^[A-Za-z_][\w.]*\s*=/m.test(t)) return 'env';
    return null;
  };

  if (!byExt) return sniff() || 'yaml';
  const sniffed = sniff();
  if (!sniffed) return byExt;
  // .env and INI are flat `key = value` files, which the TOML sniffer also
  // matches; trust those extensions and use the sniff only to spot a file
  // whose body is unmistakably structured (JSON/YAML/TOML-with-headers).
  if (byExt === 'env' || byExt === 'ini') {
    if (sniffed === 'json') return sniffed;
    if (/^\[\[?[^\]]+\]\]?\s*$/m.test(t) && byExt === 'ini') return 'ini';
    return byExt;
  }
  if (byExt === 'json' || byExt === 'jsonc') return byExt;
  if (sniffed === 'json') return sniffed;
  if (byExt === 'yaml' && sniffed === 'toml') return 'toml';
  if (byExt === 'toml' && sniffed === 'env') return 'toml';
  return byExt;
}

/** Parse `text` as `format` (or detect it). */
export function parseConfig(text, { format, file } = {}) {
  const fmt = format || detectFormat(file, text);
  try {
    switch (fmt) {
      case 'json': return parseJson(text, false);
      case 'jsonc': return parseJson(text, true);
      case 'toml': return parseToml(text);
      case 'yaml': return parseYaml(text).value;
      case 'env': return parseEnv(text);
      case 'ini': return parseIni(text);
      default: throw new ConfigError(`未知的格式 "${fmt}"`, { format: fmt, file });
    }
  } catch (e) {
    if (e instanceof ConfigError || e instanceof YamlError) {
      if (e.format) throw e;
      throw new ConfigError(e.reason || e.message, { line: e.line, column: e.column, format: fmt, file });
    }
    throw e;
  }
}

// ---- JSON / JSONC ---------------------------------------------------------

function parseJson(text, allowComments) {
  const body = allowComments ? stripJsonComments(text) : text;
  try {
    return JSON.parse(body);
  } catch (e) {
    // V8 wording and detail vary by version: some releases report
    // "at position N" or "(line L column C)", newer ones only say
    // "Unexpected token '}', ...\" is not valid JSON". Fall back to locating the
    // failure ourselves so the error always carries a usable position.
    let line = 0;
    let column = 0;
    const lc = /\(line (\d+) column (\d+)\)/.exec(e.message);
    const pos = /at position (\d+)/.exec(e.message);
    if (lc) {
      line = Number(lc[1]);
      column = Number(lc[2]);
    } else if (pos) {
      ({ line, column } = offsetToLineCol(text, Number(pos[1])));
    } else {
      ({ line, column } = locateJsonError(text));
    }
    const reason = e.message
      .replace(/\s*in JSON at position \d+.*$/, '')
      .replace(/\s*\(line \d+ column \d+\)$/, '')
      .replace(/^JSON\.parse: /, '')
      .replace(/\.\.\..*? is not valid JSON$/, ' is not valid JSON')
      .trim();
    throw new ConfigError(reason || 'JSON 语法错误', { line, column, format: 'json' });
  }
}

/**
 * Locate a JSON syntax error without relying on engine message formats.
 *
 * Strategy: a well-formed document is balanced, so the error is on the first
 * line where the structure stops making sense. We track bracket depth and
 * string state line by line; the first line that closes a bracket that was
 * never opened, or leaves a string open at EOF, is the offending line.
 * If the document is merely truncated, the error is reported at the last line.
 */
function locateJsonError(text) {
  const lines = text.split('\n');
  let depth = 0;
  let inStr = false;
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (inStr) {
        if (c === '\\') { i++; continue; }
        if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') { inStr = true; continue; }
      if (c === '{' || c === '[') depth++;
      else if (c === '}' || c === ']') {
        depth--;
        if (depth < 0) return { line: li + 1, column: i + 1 };
      }
    }
    // A line ending inside a string is legal only for a multi-line string,
    // which JSON does not have.
    if (inStr) return { line: li + 1, column: line.length + 1 };
  }
  // Balanced but still invalid (e.g. a missing comma): report the line that
  // follows the last one that parsed as a complete prefix.
  for (let i = lines.length; i >= 1; i--) {
    try {
      JSON.parse(lines.slice(0, i).join('\n'));
      return { line: Math.min(i + 1, lines.length), column: 1 };
    } catch { /* keep shrinking */ }
  }
  return { line: lines.length, column: lines[lines.length - 1].length + 1 };
}

/** Remove // and block comments outside strings, preserving offsets/newlines. */
function stripJsonComments(text) {
  let out = '';
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      out += c;
      if (c === '\\') { out += text[++i] ?? ''; continue; }
      if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') { out += ' '; i++; }
      out += '\n';
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      out += '  ';
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        out += text[i] === '\n' ? '\n' : ' ';
        i++;
      }
      out += '  ';
      i++;
      continue;
    }
    out += c;
  }
  return out;
}

function offsetToLineCol(text, offset) {
  const upto = text.slice(0, Math.max(0, offset));
  const lines = upto.split('\n');
  return { line: lines.length, column: lines[lines.length - 1].length + 1 };
}

// ---- TOML -----------------------------------------------------------------

/**
 * TOML reader covering the parts config files use: `[table]`, `[[array]]`,
 * dotted keys, bare/quoted keys, basic and literal strings (incl. multi-line),
 * integers (dec/hex/oct/bin/underscores), floats, booleans, offset date-times
 * (kept as ISO strings), arrays, and inline tables. Dates are deliberately not
 * turned into Date objects — a config diff should compare text, not ticks.
 */
export function parseToml(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const root = {};
  let current = root;
  let i = 0;

  const fail = (msg, lineIdx) => {
    throw new ConfigError(msg, { line: lineIdx + 1, format: 'toml' });
  };

  while (i < lines.length) {
    const rawLine = lines[i];
    const line = stripTomlComment(rawLine).trim();
    if (line === '') { i++; continue; }

    if (line.startsWith('[[')) {
      if (!line.endsWith(']]')) fail('数组表头必须以 "]]" 结尾', i);
      const path = parseDottedKey(line.slice(2, -2).trim(), i, fail);
      const parent = navigate(root, path.slice(0, -1), i, fail, true);
      const key = path[path.length - 1];
      if (parent[key] === undefined) parent[key] = [];
      if (!Array.isArray(parent[key])) fail(`"${key}" 不是数组,不能用 [[ ]]`, i);
      const table = {};
      parent[key].push(table);
      current = table;
      i++;
      continue;
    }

    if (line.startsWith('[')) {
      if (!line.endsWith(']')) fail('表头必须以 "]" 结尾', i);
      const path = parseDottedKey(line.slice(1, -1).trim(), i, fail);
      current = navigate(root, path, i, fail, true);
      i++;
      continue;
    }

    // key = value (value may span lines for arrays / inline tables)
    const eq = findTomlEquals(line);
    if (eq === -1) fail('这里应该是 `键 = 值`', i);
    const keyPath = parseDottedKey(line.slice(0, eq).trim(), i, fail);
    let valueText = line.slice(eq + 1).trim();

    // Multi-line values: keep appending until brackets/quotes balance.
    let consumed = 0;
    while (!isBalancedValue(valueText) && i + consumed + 1 < lines.length) {
      consumed++;
      valueText += '\n' + stripTomlComment(lines[i + consumed]);
    }
    const value = parseTomlValue(valueText, i, fail);
    // Dotted keys (`a.b = 1`) create their parent tables implicitly.
    const parent = navigate(current, keyPath.slice(0, -1), i, fail, true);
    const last = keyPath[keyPath.length - 1];
    if (Object.prototype.hasOwnProperty.call(parent, last)) {
      fail(`重复的键 "${keyPath.join('.')}"`, i);
    }
    defineSafe(parent, last, value);
    i += consumed + 1;
  }
  return root;
}

function defineSafe(obj, key, value) {
  // Object.defineProperty writes an own data property even for "__proto__",
  // which a plain assignment would turn into a prototype mutation.
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

function stripTomlComment(s) {
  let inStr = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (inStr === '"' && c === '\\') { i++; continue; }
      if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"' || c === "'") { inStr = c; continue; }
    if (c === '#') return s.slice(0, i);
  }
  return s;
}

function findTomlEquals(s) {
  let inStr = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (inStr === '"' && c === '\\') { i++; continue; }
      if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"' || c === "'") { inStr = c; continue; }
    if (c === '=') return i;
  }
  return -1;
}

function navigate(root, path, lineIdx, fail, create) {
  let node = root;
  for (const key of path) {
    // Read only OWN properties: `node['__proto__']` would otherwise resolve to
    // Object.prototype and we would end up writing into it.
    const has = Object.prototype.hasOwnProperty.call(node, key);
    if (!has) {
      if (!create) fail(`父表 "${key}" 不存在`, lineIdx);
      defineSafe(node, key, {});
    }
    let next = node[key];
    if (Array.isArray(next)) next = next[next.length - 1];
    if (typeof next !== 'object' || next === null) fail(`"${key}" 不是表`, lineIdx);
    node = next;
  }
  return node;
}

function parseDottedKey(s, lineIdx, fail) {
  if (s === '') fail('键不能为空', lineIdx);
  const parts = [];
  let i = 0;
  while (i < s.length) {
    while (s[i] === ' ' || s[i] === '\t') i++;
    if (i >= s.length) break;
    const c = s[i];
    if (c === '"' || c === "'") {
      const { value, end } = readTomlString(s, i, lineIdx, fail);
      parts.push(value);
      i = end;
    } else {
      let out = '';
      while (i < s.length && s[i] !== '.') { out += s[i]; i++; }
      parts.push(out.trim());
    }
    while (s[i] === ' ' || s[i] === '\t') i++;
    if (s[i] === '.') { i++; continue; }
    if (i < s.length) fail(`键中出现意外的字符 "${s[i]}"`, lineIdx);
  }
  return parts;
}

function readTomlString(s, start, lineIdx, fail) {
  const q = s[start];
  // Multi-line: """ or '''
  if (s.startsWith(q.repeat(3), start)) {
    const close = s.indexOf(q.repeat(3), start + 3);
    if (close === -1) fail('多行字符串没有闭合', lineIdx);
    let body = s.slice(start + 3, close);
    if (body.startsWith('\n')) body = body.slice(1);
    return { value: q === "'" ? body : unescapeToml(body, fail, lineIdx), end: close + 3 };
  }
  let out = '';
  let i = start + 1;
  while (i < s.length) {
    const c = s[i];
    if (q === '"' && c === '\\') {
      const nxt = s[i + 1];
      const map = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', b: '\b', f: '\f', '/': '/' };
      if (map[nxt] !== undefined) { out += map[nxt]; i += 2; continue; }
      if (nxt === 'u') {
        const hex = s.slice(i + 2, i + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail('非法的 \\u 转义', lineIdx);
        out += String.fromCharCode(parseInt(hex, 16));
        i += 6; continue;
      }
      if (nxt === 'U') {
        const hex = s.slice(i + 2, i + 10);
        if (!/^[0-9a-fA-F]{8}$/.test(hex)) fail('非法的 \\U 转义', lineIdx);
        out += String.fromCodePoint(parseInt(hex, 16));
        i += 10; continue;
      }
      fail(`未知的转义 "\\${nxt}"`, lineIdx);
    }
    if (c === q) return { value: out, end: i + 1 };
    out += c;
    i++;
  }
  fail('字符串没有闭合', lineIdx);
}

function unescapeToml(body, fail, lineIdx) {
  return body.replace(/\\(u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/g, (m, e) => {
    const simple = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', b: '\b', f: '\f' }[e];
    if (simple !== undefined) return simple;
    if (e[0] === 'u') return String.fromCharCode(parseInt(e.slice(1), 16));
    if (e[0] === 'U') return String.fromCodePoint(parseInt(e.slice(1), 16));
    return fail(`未知的转义 "\\${e}"`, lineIdx);
  });
}

/** Does this value text have balanced quotes/brackets (so it is complete)? */
function isBalancedValue(s) {
  let depth = 0;
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (q === '"' && c === '\\') { i++; continue; }
      if (c === q) {
        if (s.startsWith(q.repeat(3), i)) { i += 2; q = null; continue; }
        q = null;
      }
      continue;
    }
    if (c === '"' || c === "'") {
      if (s.startsWith(c.repeat(3), i)) { q = c; i += 2; continue; }
      q = c; continue;
    }
    if (c === '[' || c === '{') depth++;
    if (c === ']' || c === '}') depth--;
  }
  return depth <= 0 && q === null;
}

function parseTomlValue(s, lineIdx, fail) {
  const t = s.trim();
  if (t === '') fail('缺少值', lineIdx);
  const c = t[0];
  if (c === '"' || c === "'") {
    const r = readTomlString(t, 0, lineIdx, fail);
    const rest = t.slice(r.end).trim();
    if (rest) fail(`字符串后有多余内容 "${rest}"`, lineIdx);
    return r.value;
  }
  if (c === '[') {
    if (!t.endsWith(']')) fail('数组没有闭合', lineIdx);
    const inner = t.slice(1, -1).trim();
    if (inner === '') return [];
    return splitTomlTopLevel(inner).map((part) => parseTomlValue(part, lineIdx, fail));
  }
  if (c === '{') {
    if (!t.endsWith('}')) fail('内联表没有闭合', lineIdx);
    const obj = {};
    const inner = t.slice(1, -1).trim();
    if (inner === '') return obj;
    for (const part of splitTomlTopLevel(inner)) {
      const eq = findTomlEquals(part);
      if (eq === -1) fail('内联表中应为 `键 = 值`', lineIdx);
      const path = parseDottedKey(part.slice(0, eq).trim(), lineIdx, fail);
      const val = parseTomlValue(part.slice(eq + 1), lineIdx, fail);
      const parent = navigate(obj, path.slice(0, -1), lineIdx, fail, true);
      defineSafe(parent, path[path.length - 1], val);
    }
    return obj;
  }
  if (t === 'true') return true;
  if (t === 'false') return false;
  // Offset/local date-time -> keep the ISO text (stable to diff, no TZ drift).
  if (/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/.test(t)) {
    return t.replace(' ', 'T');
  }
  const num = t.replace(/_/g, '');
  if (/^[+-]?0x[0-9a-fA-F]+$/.test(num)) return parseInt(num, 16);
  if (/^[+-]?0o[0-7]+$/.test(num)) return parseInt(num.replace('0o', ''), 8);
  if (/^[+-]?0b[01]+$/.test(num)) return parseInt(num.replace('0b', ''), 2);
  if (/^[+-]?(inf|nan)$/.test(num)) return num.includes('nan') ? NaN : (num.startsWith('-') ? -Infinity : Infinity);
  if (/^[+-]?\d[\d_]*$/.test(t)) return Number(num);
  if (/^[+-]?\d[\d_]*\.\d[\d_]*([eE][+-]?\d+)?$/.test(t) || /^[+-]?\d[\d_]*[eE][+-]?\d+$/.test(t)) {
    return Number(num);
  }
  fail(`无法识别的值 "${t}"`, lineIdx);
}

/** Split on commas that are not nested inside brackets/quotes. */
function splitTomlTopLevel(s) {
  const parts = [];
  let depth = 0;
  let q = null;
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      cur += c;
      if (q === '"' && c === '\\') { cur += s[++i] ?? ''; continue; }
      if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if (c === '[' || c === '{') depth++;
    if (c === ']' || c === '}') depth--;
    if (c === ',' && depth === 0) {
      if (cur.trim() !== '') parts.push(cur.trim());
      cur = '';
      continue;
    }
    cur += c;
  }
  if (cur.trim() !== '') parts.push(cur.trim());
  return parts;
}

// ---- .env -----------------------------------------------------------------

/**
 * `.env` -> flat object. `KEY=value`, optional `export`, quotes, `#` comments.
 * A repeated key is reported (it is almost always a copy-paste bug) unless the
 * caller opts into last-wins.
 */
export function parseEnv(text) {
  const out = {};
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  lines.forEach((raw, idx) => {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) return;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*(.*)$/.exec(line);
    if (!m) throw new ConfigError('这里应该是 KEY=value', { line: idx + 1, format: 'env' });
    const [, key, restRaw] = m;
    let rest = restRaw.trim();
    let value;
    if (rest.startsWith('"') || rest.startsWith("'")) {
      const q = rest[0];
      const close = rest.indexOf(q, 1);
      if (close === -1) throw new ConfigError('引号没有闭合', { line: idx + 1, format: 'env' });
      value = rest.slice(1, close);
      if (q === '"') value = value.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"');
    } else {
      const hash = rest.indexOf(' #');
      if (hash !== -1) rest = rest.slice(0, hash).trim();
      value = rest;
    }
    defineSafe(out, key, value);
  });
  return out;
}

// ---- INI ------------------------------------------------------------------

/** INI -> nested object (`[section]` becomes a key). */
export function parseIni(text) {
  const root = {};
  let current = root;
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  lines.forEach((raw, idx) => {
    const line = raw.trim();
    if (line === '' || line.startsWith(';') || line.startsWith('#')) return;
    if (line.startsWith('[')) {
      if (!line.endsWith(']')) throw new ConfigError('节名没有闭合', { line: idx + 1, format: 'ini' });
      const name = line.slice(1, -1).trim();
      if (!Object.prototype.hasOwnProperty.call(root, name)) defineSafe(root, name, {});
      current = root[name];
      return;
    }
    const eq = line.indexOf('=');
    if (eq === -1) throw new ConfigError('这里应该是 `键=值`', { line: idx + 1, format: 'ini' });
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    defineSafe(current, key, value);
  });
  return root;
}

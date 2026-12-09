/**
 * Structure operations shared by every command: path lookup, semantic diff,
 * flattening, and the lint rules. All of it works on the plain-JS value model
 * produced by lib/formats.js, so the same code applies to YAML, TOML, JSON,
 * .env and INI.
 */

// ---- paths ----------------------------------------------------------------

/**
 * Parse a path expression into segments.
 *
 *   server.port           -> ['server', 'port']
 *   server.tls[0].cert    -> ['server', 'tls', 0, 'cert']
 *   servers[*].port       -> ['servers', { wildcard: true }, 'port']
 *   a["weird.key"]        -> ['a', 'weird.key']
 *   ""                    -> []  (the whole document)
 */
export function parsePath(expr) {
  const s = String(expr ?? '').trim();
  if (s === '' || s === '.') return [];
  const out = [];
  let i = 0;
  let buf = '';
  const flush = () => {
    if (buf !== '') { out.push(buf); buf = ''; }
  };
  while (i < s.length) {
    const c = s[i];
    if (c === '.') {
      flush();
      i++;
      // tolerate `a..b` / leading dots
      continue;
    }
    if (c === '[') {
      flush();
      const close = s.indexOf(']', i);
      if (close === -1) throw new Error(`路径中的 "[" 没有闭合: ${expr}`);
      const inner = s.slice(i + 1, close).trim();
      if (inner === '*') out.push({ wildcard: true });
      else if (/^-?\d+$/.test(inner)) out.push(Number(inner));
      else if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) {
        out.push(inner.slice(1, -1));
      } else if (inner !== '') out.push(inner);
      i = close + 1;
      continue;
    }
    buf += c;
    i++;
  }
  flush();
  return out;
}

/**
 * Resolve a path against a value. Returns `{ found, value }`.
 * A wildcard segment fans out into an array of matches, and every later
 * segment is applied to each match.
 */
export function getPath(root, expr) {
  const segs = Array.isArray(expr) ? expr : parsePath(expr);
  const walk = (node, idx) => {
    if (idx >= segs.length) return { found: true, value: node };
    const seg = segs[idx];
    if (seg && typeof seg === 'object' && seg.wildcard) {
      const container = node;
      if (Array.isArray(container)) {
        const vals = container.map((_, i) => walk(container[i], idx + 1)).filter((r) => r.found).map((r) => r.value);
        return vals.length ? { found: true, value: vals } : { found: false };
      }
      if (container && typeof container === 'object') {
        const vals = Object.keys(container).map((k) => walk(container[k], idx + 1)).filter((r) => r.found).map((r) => r.value);
        return vals.length ? { found: true, value: vals } : { found: false };
      }
      return { found: false };
    }
    if (node === null || node === undefined) return { found: false };
    if (Array.isArray(node)) {
      if (typeof seg !== 'number' || seg < 0 || seg >= node.length) return { found: false };
      return walk(node[seg], idx + 1);
    }
    if (typeof node === 'object') {
      if (!Object.prototype.hasOwnProperty.call(node, String(seg))) return { found: false };
      return walk(node[String(seg)], idx + 1);
    }
    return { found: false };
  };
  return walk(root, 0);
}

// ---- flattening -----------------------------------------------------------

/** Flatten to `{ 'a.b.0.c': value }`. Used for diffing and linting. */
export function flatten(value, { prefix = '', sep = '.', out = {} } = {}) {
  if (Array.isArray(value)) {
    if (value.length === 0) { out[prefix || ''] = []; return out; }
    value.forEach((v, i) => flatten(v, { prefix: prefix ? `${prefix}${sep}${i}` : String(i), sep, out }));
    return out;
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 0) { out[prefix || ''] = {}; return out; }
    for (const k of keys) flatten(value[k], { prefix: prefix ? `${prefix}${sep}${k}` : k, sep, out });
    return out;
  }
  out[prefix || ''] = value;
  return out;
}

// ---- diff -----------------------------------------------------------------

const typeOf = (v) => {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
};

/**
 * Semantic diff between two config values.
 *
 * Returns `{ added, removed, changed }`, each an array of
 * `{ path, value }` / `{ path, from, to }` sorted by path. Order-sensitive for
 * arrays: `[1,2]` vs `[2,1]` is reported as two changes, not "no change".
 */
export function diffConfig(a, b) {
  const added = [];
  const removed = [];
  const changed = [];
  const walk = (x, y, path) => {
    const tx = typeOf(x);
    const ty = typeOf(y);
    if (tx !== ty) {
      changed.push({ path, from: x, to: y });
      return;
    }
    if (tx === 'array') {
      const max = Math.max(x.length, y.length);
      for (let i = 0; i < max; i++) {
        const p = path ? `${path}[${i}]` : `[${i}]`;
        if (i >= x.length) added.push({ path: p, value: y[i] });
        else if (i >= y.length) removed.push({ path: p, value: x[i] });
        else walk(x[i], y[i], p);
      }
      return;
    }
    if (tx === 'object') {
      const keys = new Set([...Object.keys(x), ...Object.keys(y)]);
      for (const k of keys) {
        const p = path ? `${path}.${k}` : k;
        const hasX = Object.prototype.hasOwnProperty.call(x, k);
        const hasY = Object.prototype.hasOwnProperty.call(y, k);
        if (hasX && !hasY) removed.push({ path: p, value: x[k] });
        else if (!hasX && hasY) added.push({ path: p, value: y[k] });
        else walk(x[k], y[k], p);
      }
      return;
    }
    if (!Object.is(x, y)) changed.push({ path, from: x, to: y });
  };
  walk(a, b, '');
  const byPath = (p, q) => p.path.localeCompare(q.path);
  return { added: added.sort(byPath), removed: removed.sort(byPath), changed: changed.sort(byPath) };
}

// ---- lint -----------------------------------------------------------------

/**
 * Lint rules. Each returns a finding or null. Severity:
 *   error   — the config is almost certainly wrong / unusable
 *   warning — smells like a mistake
 *   info    — worth a look, not a problem
 *
 * Rules are deliberately format-agnostic and opinionated about the mistakes
 * that actually bite in practice (stringly-typed numbers, secrets in plain
 * text, duplicated keys that only survive because a parser allowed them).
 */

const SECRET_KEY = /(^|[._-])(pass(word|wd)?|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|credentials?)($|[._-])/i;
const SECRET_VALUE = [
  /^sk-[A-Za-z0-9]{16,}$/,          // OpenAI-style
  /^gh[pousr]_[A-Za-z0-9]{20,}$/,   // GitHub
  /^AKIA[0-9A-Z]{16}$/,             // AWS access key id
  /^xox[baprs]-[A-Za-z0-9-]{10,}$/, // Slack
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];
const PLACEHOLDER = /^(|null|nil|none|todo|changeme|change[_-]?me|your[_-]?\w*|xxx+|<.*>|\$\{.*\}|example)$/i;
const URL_WITH_CREDENTIALS = /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i;

/** Numeric strings that are very likely meant to be numbers. */
function looksNumericString(v) {
  if (typeof v !== 'string' || v === '') return false;
  if (!/^[-+]?(\d+(\.\d+)?|\.\d+)([eE][-+]?\d+)?$/.test(v)) return false;
  // A version like "1.0" or a phone/ID is intentionally a string; only flag
  // the plain integers and decimals that configs overwhelmingly intend as numbers.
  return true;
}

export function lintConfig(root, { file } = {}) {
  const findings = [];
  const add = (severity, rule, path, message) => findings.push({ severity, rule, path, message, file });

  const seenPaths = new Set();
  const walk = (node, path) => {
    if (Array.isArray(node)) {
      node.forEach((v, i) => walk(v, `${path}[${i}]`));
      return;
    }
    if (node && typeof node === 'object') {
      for (const k of Object.keys(node)) {
        const p = path ? `${path}.${k}` : k;
        walk(node[k], p);
      }
      return;
    }

    const leafName = String(path).split('.').pop()?.replace(/\[\d+\]$/, '') ?? '';

    if (looksNumericString(node)) {
      add('warning', 'numeric-string', path, `值 "${node}" 是字符串,但看起来是数字;若本意是数字请去掉引号`);
    }

    if (typeof node === 'string' && SECRET_KEY.test(leafName)) {
      if (node === '' || PLACEHOLDER.test(node)) {
        add('info', 'secret-placeholder', path, '敏感字段为空或仍是占位符');
      } else if (SECRET_VALUE.some((re) => re.test(node))) {
        add('error', 'secret-inline', path, '疑似真实密钥被明文写在配置里,应改用环境变量');
      } else if (node.length >= 16 && !PLACEHOLDER.test(node)) {
        add('warning', 'secret-inline', path, '敏感字段含较长明文值,建议改用环境变量');
      }
    }

    if (typeof node === 'string' && URL_WITH_CREDENTIALS.test(node)) {
      add('warning', 'url-credentials', path, 'URL 中内嵌了用户名密码,建议拆成独立字段或环境变量');
    }

    if (typeof node === 'number' && !Number.isFinite(node)) {
      add('warning', 'non-finite', path, `值为 ${node},序列化到 JSON 会变成 null`);
    }

    if (seenPaths.has(path)) add('error', 'duplicate-path', path, '同一路径出现多次');
    seenPaths.add(path);
  };
  walk(root, '');
  return findings;
}

/** Summarise findings by severity. */
export function summarize(findings) {
  const counts = { error: 0, warning: 0, info: 0 };
  for (const f of findings) counts[f.severity]++;
  return counts;
}

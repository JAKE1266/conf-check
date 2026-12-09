/**
 * YAML subset parser — zero dependencies.
 *
 * Deliberately NOT a full YAML 1.2 implementation. It covers what config files
 * actually use, and rejects what it cannot represent instead of guessing:
 *
 *   supported   block maps / block sequences, nesting by indentation,
 *               flow collections (`[a, b]`, `{k: v}`), quoted scalars
 *               (single/double, with escapes), plain scalars, comments,
 *               literal & folded block scalars (`|`, `>`, with `-`/`+`
 *               chomping), anchors (`&a`) and aliases (`*a`), merge keys
 *               (`<<`), multi-document (`---`), and YAML 1.2 core scalar
 *               resolution (null/bool/int/float/string).
 *
 *   rejected    tabs used for indentation, duplicate keys (unless the caller
 *               opts in), complex keys (`? key`), and anything malformed —
 *               always with a 1-based line/column so editors can jump to it.
 *
 * Node model: plain JS values, plus `Map` only when a mapping has a key that
 * would collide with an object prototype (e.g. `__proto__`), which keeps
 * `{"__proto__": 1}` from silently polluting objects.
 */

export class YamlError extends Error {
  constructor(message, line, column) {
    super(`${message} (line ${line}, column ${column})`)
    this.name = 'YamlError'
    this.line = line
    this.column = column
    this.reason = message
  }
}

/** Result container so callers can inspect warnings without catching. */
export function parseYaml(text, opts = {}) {
  const parser = new Parser(text, opts)
  return parser.parseDocument()
}

class Parser {
  constructor(text, { allowDuplicateKeys = false, allowMerge = true } = {}) {
    // Normalise newlines but keep line count stable for error reporting.
    this.src = String(text ?? '').replace(/\r\n?/g, '\n');
    this.lines = this.src.split('\n');
    this.allowDuplicateKeys = allowDuplicateKeys;
    this.allowMerge = allowMerge;
    this.anchors = new Map();
    this.pos = 0;
  }

  // ---- line helpers -------------------------------------------------------

  fail(message, lineIdx, col) {
    throw new YamlError(message, (lineIdx ?? this.pos) + 1, (col ?? 0) + 1);
  }

  /** Current raw line, or '' past EOF. */
  line(i = this.pos) {
    return this.lines[i] ?? '';
  }

  atEnd() {
    return this.pos >= this.lines.length;
  }

  /** Is this line blank or only a comment? */
  isSkippable(i = this.pos) {
    const l = this.line(i);
    const t = l.trim();
    return t === '' || t.startsWith('#');
  }

  /** Indentation width of a line (spaces only; a tab in the indent is an error). */
  indentOf(i = this.pos) {
    const l = this.line(i);
    let n = 0;
    for (const ch of l) {
      if (ch === ' ') n++;
      else if (ch === '\t') this.fail('缩进不能使用制表符(Tab),请改用空格', i, n);
      else break;
    }
    return n;
  }

  /** Skip blank/comment lines; stops before a document marker. */
  skipBlank() {
    while (!this.atEnd()) {
      const t = this.line().trim();
      if (t === '' || t.startsWith('#')) { this.pos++; continue; }
      // `---` starts a new document; `...` ends one. Collection parsers must
      // stop here rather than treat the marker as content.
      if (t === '---' || t === '...' || t.startsWith('--- ') || t.startsWith('... ')) return false;
      return false;
    }
    return true;
  }

  /** True when the current line is a document marker. */
  atDocumentMarker() {
    if (this.atEnd()) return false;
    const t = this.line().trim();
    return t === '---' || t === '...' || t.startsWith('--- ') || t.startsWith('... ');
  }

  // ---- documents ----------------------------------------------------------

  parseDocument() {
    // Skip leading directives/comments, then consume a leading `---`.
    while (!this.atEnd() && this.isSkippable()) this.pos++;
    const docs = [];
    while (!this.atEnd()) {
      const t = this.line().trim();
      if (t.startsWith('%')) { this.pos++; continue; }
      if (t === '---' || t.startsWith('--- ')) {
        const rest = t.slice(3).trim();
        if (rest) {
          // `--- value` inline document
          this.lines[this.pos] = rest;
          docs.push(this.parseBlockNode(-1));
        } else {
          this.pos++;
          docs.push(this.parseBlockNode(-1));
        }
      } else if (t === '...') {
        this.pos++;
        continue;
      } else {
        docs.push(this.parseBlockNode(-1));
      }
      // Skip trailing blanks then look for another document.
      while (!this.atEnd() && this.isSkippable()) this.pos++;
      if (!this.atEnd()) {
        const nt = this.line().trim();
        if (nt === '...') { this.pos++; continue; }
        if (!(nt === '---' || nt.startsWith('--- ') || nt.startsWith('%'))) {
          this.fail('一个文档结束后出现无法解析的内容', this.pos, 0);
        }
      }
    }
    if (docs.length === 0) return { value: null, documents: [] };
    return { value: docs[0], documents: docs };
  }

  // ---- block structure ----------------------------------------------------

  /**
   * Parse the node that begins at the current line. `parentIndent` is the
   * indentation of the enclosing collection; the node must be indented deeper.
   */
  parseBlockNode(parentIndent) {
    if (this.skipBlank() || this.atEnd()) return null;
    const t = this.line().trim();
    if (t === '---' || t === '...') return null;

    const indent = this.indentOf();
    if (indent <= parentIndent) return null;

    // Block sequence?
    if (t === '-' || t.startsWith('- ')) return this.parseBlockSequence(indent);
    // Block mapping?
    if (this.looksLikeMapping(indent)) return this.parseBlockMapping(indent);
    // Otherwise a scalar (possibly multi-line plain or a block scalar).
    return this.parseScalarNode(indent, parentIndent);
  }

  looksLikeMapping(indent) {
    const line = this.line();
    const rest = line.slice(indent);
    if (rest.startsWith('? ')) this.fail('不支持复杂键(? 语法)', this.pos, indent);
    return findKeySeparator(rest) !== -1;
  }

  parseBlockSequence(indent) {
    const out = [];
    while (!this.atEnd()) {
      if (this.skipBlank()) break;
      if (this.atDocumentMarker()) break;
      const ind = this.indentOf();
      const t = this.line().slice(ind);
      if (ind !== indent || !(t === '-' || t.startsWith('- '))) break;
      // `- item` or `-` followed by a nested block on following lines.
      const after = t.slice(1);
      const valueText = after.trim();
      const valueCol = ind + 1 + (after.length - after.trimStart().length);

      if (valueText === '' || valueText.startsWith('#')) {
        this.pos++;
        out.push(this.parseBlockNode(indent));
        continue;
      }
      // A `- key: value` entry starts a mapping whose indent is valueCol.
      if (findKeySeparator(valueText) !== -1 && !/^["'[{]/.test(valueText)) {
        // Rewrite the line so the mapping parser sees it at valueCol.
        this.lines[this.pos] = ' '.repeat(valueCol) + valueText;
        out.push(this.parseBlockMapping(valueCol));
        continue;
      }
      out.push(this.parseInlineItem(indent, valueCol));
    }
    return out;
  }

  /** Parse `- <inline value>` where the value starts at valueCol on this line. */
  parseInlineItem(seqIndent, valueCol) {
    const raw = this.line().slice(valueCol);
    const node = this.parseFlowOrScalarAt(raw, this.pos, valueCol);
    this.pos++;
    // Continuation lines that are more indented than the dash belong to this
    // scalar (multi-line plain scalar).
    return node;
  }

  parseBlockMapping(indent) {
    const obj = createMapping();
    const seen = new Map();
    const pendingMerges = [];
    while (!this.atEnd()) {
      if (this.skipBlank()) break;
      if (this.atDocumentMarker()) break;
      const ind = this.indentOf();
      if (ind !== indent) {
        if (ind < indent) break;
        this.fail('缩进不匹配:这一行比同级键缩进更深', this.pos, ind);
      }
      const rest = this.line().slice(ind);
      if (rest === '-' || rest.startsWith('- ')) break;

      const sep = findKeySeparator(rest);
      if (sep === -1) this.fail('这里应该是 `键: 值`', this.pos, ind);

      const rawKey = rest.slice(0, sep).trim();
      const key = this.parseKey(rawKey, this.pos, ind);
      const afterColon = rest.slice(sep + 1);
      const valueText = afterColon.trim();
      const valueCol = ind + sep + 1 + (afterColon.length - afterColon.trimStart().length);

      if (key === '<<' && this.allowMerge) {
        const mergeLine = this.pos;
        this.pos++;
        const mergeVal = valueText === '' ? this.parseBlockNode(indent) : this.parseFlowOrScalarAt(valueText, this.pos, valueCol);
        if (valueText !== '' && this.pos === mergeLine) this.pos++;
        // Merge keys are applied only after every explicit key has been read,
        // so explicit keys override merged ones regardless of source order.
        pendingMerges.push(mergeVal);
        continue;
      }

      if (Object.prototype.hasOwnProperty.call(obj, key) || seen.has(key)) {
        if (!this.allowDuplicateKeys) {
          const prev = seen.get(key);
          this.fail(`重复的键 "${key}"(首次出现在第 ${prev} 行)`, this.pos, ind);
        }
      }
      seen.set(key, this.pos + 1);

      if (valueText === '' || valueText.startsWith('#')) {
        this.pos++;
        setKey(obj, key, this.parseBlockNode(indent));
        continue;
      }
      // A bare anchor (`base: &b`) anchors the nested block on following lines.
      if (/^&[^\s]+\s*(#.*)?$/.test(valueText)) {
        const name = /^&([^\s]+)/.exec(valueText)[1];
        this.pos++;
        const nested = this.parseBlockNode(indent);
        this.anchors.set(name, nested);
        setKey(obj, key, nested);
        continue;
      }

      // Anchor/alias/tag or flow/scalar value on the same line.
      // Some forms (a bare anchor, a block scalar, a multi-line flow
      // collection) consume following lines themselves, so only advance past
      // the current line when the parser left the cursor on it.
      const lineBefore = this.pos;
      const node = this.parseFlowOrScalarAt(valueText, this.pos, valueCol);
      if (this.pos === lineBefore) this.pos++;
      setKey(obj, key, node);
    }
    for (const m of pendingMerges) mergeInto(obj, m, (msg) => this.fail(msg, this.pos, indent));
    return obj;
  }

  parseKey(raw, lineIdx, col) {
    if (raw === '') this.fail('键不能为空', lineIdx, col);
    if (raw.startsWith('&') || raw.startsWith('*')) this.fail('锚点/别名不能作为键', lineIdx, col);
    return unquoteKey(raw, (m) => this.fail(m, lineIdx, col));
  }

  // ---- scalars ------------------------------------------------------------

  /** A top-level scalar node possibly spanning several lines. */
  parseScalarNode(indent, parentIndent) {
    const lineIdx = this.pos;
    const raw = this.line().slice(indent);
    const node = this.parseFlowOrScalarAt(raw, lineIdx, indent);
    this.pos++;
    return node;
  }

  /**
   * Parse a value that starts at `col` on line `lineIdx`: block scalars,
   * anchors, aliases, flow collections, or plain/quoted scalars.
   */
  parseFlowOrScalarAt(text, lineIdx, col) {
    let t = text;
    let anchorName = null;

    // Leading anchor.
    if (t.startsWith('&')) {
      const m = /^&([^\s]+)\s*(.*)$/s.exec(t);
      if (!m) this.fail('锚点缺少名称', lineIdx, col);
      anchorName = m[1];
      t = m[2];
      // A bare anchor (`base: &b`) anchors the nested block that follows.
      if (t.trim() === '' || t.trim().startsWith('#')) {
        this.pos++;
        const nested = this.parseBlockNode(col - 1);
        return this.bind(anchorName, nested);
      }
    }

    // Block scalar.
    if (/^[|>][+-]?\d*\s*(#.*)?$/.test(t.trim())) {
      const header = t.trim();
      this.pos++; // move past the header line
      const value = this.parseBlockScalar(header, col);
      return this.bind(anchorName, value);
    }

    // Alias.
    if (t.startsWith('*')) {
      const m = /^\*([^\s,\]}]+)\s*$/.exec(t);
      if (!m) this.fail('别名格式错误', lineIdx, col);
      if (!this.anchors.has(m[1])) this.fail(`未定义的别名 "*${m[1]}"`, lineIdx, col);
      return this.anchors.get(m[1]);
    }

    // Flow collection.
    if (t.startsWith('[') || t.startsWith('{')) {
      const { value } = this.parseFlow(t, lineIdx, col);
      // parseFlow returns only the value; derive how many lines it consumed by
      // re-scanning the bracket balance (cheap and independent of its internals).
      const consumed = countFlowLines(this.lines, lineIdx, t);
      this.pos = lineIdx + consumed;
      return this.bind(anchorName, value);
    }

    // Quoted scalar.
    if (t.startsWith('"') || t.startsWith("'")) {
      const { value, endLine, endCol, closed } = this.readQuoted(t, lineIdx, col);
      this.pos = endLine;
      if (!closed) this.fail('引号没有闭合', endLine, endCol);
      return this.bind(anchorName, value);
    }

    // Plain scalar, possibly continuing on more-indented following lines.
    const startIndent = col;
    let value = stripComment(t).trim();
    let next = lineIdx + 1;
    while (next < this.lines.length) {
      const l = this.lines[next];
      if (l.trim() === '') {
        // A blank line inside a multi-line plain scalar only continues if a
        // deeper line follows; keep it simple and stop at the first blank.
        break;
      }
      const ind = this.indentOf(next);
      if (ind <= startIndent) break;
      const cont = stripComment(l).trim();
      if (cont === '' ) break;
      if (cont === '-' || cont.startsWith('- ')) break;
      if (findKeySeparator(cont) !== -1) break;
      value += ' ' + cont;
      next++;
    }
    this.pos = next - 1;
    return this.bind(anchorName, resolveScalar(value));
  }

  bind(anchorName, value) {
    if (anchorName) this.anchors.set(anchorName, value);
    return value;
  }

  /** Literal `|` / folded `>` block scalar starting after the header line. */
  parseBlockScalar(header, col) {
    const style = header[0];
    const chomp = header.includes('-') ? 'strip' : header.includes('+') ? 'keep' : 'clip';
    const explicitIndent = /[1-9]/.exec(header);
    const baseIndent = this.indentOfBlockBody(col);
    const bodyIndent = explicitIndent ? col + Number(explicitIndent[0]) : baseIndent;

    const collected = [];
    let lastContent = -1;
    while (!this.atEnd()) {
      const l = this.line();
      if (l.trim() === '') { collected.push(''); this.pos++; continue; }
      const ind = this.indentOf();
      if (ind < bodyIndent) break;
      collected.push(l.slice(bodyIndent));
      lastContent = collected.length - 1;
      this.pos++;
    }
    // Drop trailing blanks beyond the last content line, remembering them.
    const trailingBlanks = collected.length - 1 - lastContent;
    const body = collected.slice(0, lastContent + 1);

    let text;
    if (style === '|') {
      text = body.join('\n');
    } else {
      // Folded: single newlines become spaces; blank lines become newlines.
      text = body.reduce((acc, line, i) => {
        if (i === 0) return line;
        const prev = body[i - 1];
        if (prev === '' || line === '') return acc + '\n' + line;
        return acc + ' ' + line;
      }, '');
    }
    if (lastContent === -1) text = '';
    if (chomp === 'clip' && text !== '') text += '\n';
    if (chomp === 'keep') text += '\n'.repeat(Math.max(0, trailingBlanks + 1));
    return text;
  }

  /** Indent of the first non-blank line after the current position. */
  indentOfBlockBody(col) {
    for (let i = this.pos; i < this.lines.length; i++) {
      if (this.lines[i].trim() === '') continue;
      return this.indentOf(i);
    }
    return col + 1;
  }

  // ---- flow collections ---------------------------------------------------

  /**
   * Parse a flow collection starting at `text[0]`.
   *
   * Implemented as a single character scanner with an explicit state stack, so
   * nesting (`{a: [1, {b: 2}]}`), multi-line collections, and quoted strings
   * containing brackets all work without recursive cursor juggling.
   */
  parseFlow(text, lineIdx, col) {
    const self = this;

    // Load a private copy of the remaining source so the scanner can run past
    // the end of the current line.
    const segments = [text, ...this.lines.slice(lineIdx + 1)];
    // Absolute start offsets per segment so we can report line/column.
    let seg = 0;
    let off = 0;

    const ch = () => (off < segments[seg].length ? segments[seg][off] : '\n');
    const eof = () => seg >= segments.length;
    const next = () => {
      if (off < segments[seg].length) { off++; return; }
      seg++;
      off = 0;
      // Skip the indentation of a continuation line.
      while (seg < segments.length && segments[seg].trim() === '') seg++;
      if (seg < segments.length) off = segments[seg].search(/\S/);
    };
    const pos = () => ({ line: lineIdx + seg, col: off });
    const err = (msg) => { const p = pos(); self.fail(msg, p.line, p.col); };

    const skipWs = () => {
      for (;;) {
        if (eof()) return;
        const c = ch();
        if (c === ' ' || c === '\t' || c === '\n') { next(); continue; }
        if (c === '#') { // comment to end of line
          off = segments[seg].length;
          next();
          continue;
        }
        return;
      }
    };

    /** Read a quoted string at the cursor (the opening quote is at cursor). */
    const readString = () => {
      const q = ch();
      next();
      let out = '';
      for (;;) {
        if (eof()) err('引号没有闭合');
        const c = ch();
        if (c === '\n') { next(); out += ' '; continue; }
        if (q === "'") {
          if (c === "'") {
            if (segments[seg][off + 1] === "'") { out += "'"; next(); next(); continue; }
            next();
            return out;
          }
          out += c;
          next();
          continue;
        }
        // double quotes: handle escapes
        if (c === '\\') {
          next();
          const e = ch();
          if (e === '\n') { next(); continue; }
          const map = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', '/': '/', '0': '\0', b: '\b', f: '\f', ' ': ' ' };
          if (map[e] !== undefined) { out += map[e]; next(); continue; }
          if (e === 'u') {
            const hex = segments[seg].slice(off + 1, off + 5);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) err('非法的 \\u 转义');
            out += String.fromCharCode(parseInt(hex, 16));
            next(); next(); next(); next(); next();
            continue;
          }
          if (e === 'x') {
            const hex = segments[seg].slice(off + 1, off + 3);
            if (!/^[0-9a-fA-F]{2}$/.test(hex)) err('非法的 \\x 转义');
            out += String.fromCharCode(parseInt(hex, 16));
            next(); next(); next();
            continue;
          }
          err(`未知的转义 "\\${e}"`);
        }
        if (c === '"') { next(); return out; }
        out += c;
        next();
      }
    };

    /** Parse one flow node (scalar, nested seq, or nested map). */
    const readNode = () => {
      skipWs();
      if (eof()) err('流式集合没有闭合');
      const c = ch();
      if (c === '[') return readSeq();
      if (c === '{') return readMap();
      if (c === '"' || c === "'") return readString();
      // plain scalar up to a structural character
      let out = '';
      for (;;) {
        if (eof()) break;
        const cc = ch();
        if (cc === ',' || cc === ']' || cc === '}' || cc === '\n') break;
        if (cc === ':' && c !== ':') {
          // `key: value` — the colon ends a plain key
          const after = segments[seg][off + 1];
          if (after === ' ' || after === '\t' || after === undefined) break;
        }
        if (cc === '#') break;
        out += cc;
        next();
      }
      return resolveScalar(out.trim());
    };

    function readSeq() {
      next(); // consume '['
      const arr = [];
      for (;;) {
        skipWs();
        if (eof()) err('流式序列没有闭合(缺少 "]")');
        if (ch() === ']') { next(); return arr; }
        arr.push(readNode());
        skipWs();
        if (eof()) err('流式序列没有闭合(缺少 "]")');
        const c = ch();
        if (c === ',') { next(); continue; }
        if (c === ']') { next(); return arr; }
        err(`流式序列中出现意外的字符 "${c}"`);
      }
    }

    function readMap() {
      next(); // consume '{'
      const obj = createMapping();
      const seen = new Set();
      for (;;) {
        skipWs();
        if (eof()) err('流式映射没有闭合(缺少 "}")');
        if (ch() === '}') { next(); return obj; }

        // key: quoted, or a plain run up to ':'
        let key;
        if (ch() === '"' || ch() === "'") {
          key = readString();
        } else {
          let out = '';
          for (;;) {
            if (eof()) err('流式映射没有闭合(缺少 "}")');
            const c = ch();
            if (c === ':' || c === ',' || c === '}' || c === '\n') break;
            out += c;
            next();
          }
          key = String(resolveScalar(out.trim()));
        }
        skipWs();
        let value = null;
        if (!eof() && ch() === ':') {
          next();
          skipWs();
          if (!eof() && ch() !== ',' && ch() !== '}') value = readNode();
        }
        if (seen.has(key) && !self.allowDuplicateKeys) err(`重复的键 "${key}"`);
        seen.add(key);
        setKey(obj, key, value);

        skipWs();
        if (eof()) err('流式映射没有闭合(缺少 "}")');
        const c = ch();
        if (c === ',') { next(); continue; }
        if (c === '}') { next(); return obj; }
        err(`流式映射中出现意外的字符 "${c}"`);
      }
    }

    const value = readNode();
    // Anything left on the closing line must be blank or a comment.
    const tailLine = lineIdx + seg;
    const tail = (segments[seg] ?? '').slice(off).trim();
    if (tail && !tail.startsWith('#')) self.fail('流式集合后有多余内容', tailLine, off);
    return { value, endLine: tailLine, endCol: off };
  }
  /** Read a quoted scalar starting at `text[0]`; may span lines. */
  readQuoted(text, lineIdx, col) {
    const q = text[0];
    let out = '';
    let line = lineIdx;
    let i = 0;
    let cur = text;
    while (true) {
      i = cur === text ? 0 : 0;
      // Walk the current segment.
      let j = cur === text ? 1 : 0;
      for (; j < cur.length; j++) {
        const ch = cur[j];
        if (q === "'") {
          if (ch === "'") {
            if (cur[j + 1] === "'") { out += "'"; j++; continue; }
            return { value: out, endLine: line, endCol: j + 1, closed: true };
          }
          out += ch;
        } else {
          if (ch === '\\') {
            const nxt = cur[j + 1];
            if (nxt === undefined) { // escaped newline = line continuation
              j++;
              break;
            }
            const esc = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', '0': '\0', b: '\b', f: '\f', '/': '/', ' ': ' ' }[nxt];
            if (esc !== undefined) { out += esc; j++; continue; }
            if (nxt === 'u') {
              const hex = cur.slice(j + 2, j + 6);
              if (!/^[0-9a-fA-F]{4}$/.test(hex)) this.fail('非法的 \\u 转义', line, j);
              out += String.fromCharCode(parseInt(hex, 16));
              j += 5; continue;
            }
            if (nxt === 'x') {
              const hex = cur.slice(j + 2, j + 4);
              if (!/^[0-9a-fA-F]{2}$/.test(hex)) this.fail('非法的 \\x 转义', line, j);
              out += String.fromCharCode(parseInt(hex, 16));
              j += 3; continue;
            }
            this.fail(`未知的转义 "\\${nxt}"`, line, j);
          }
          if (ch === '"') return { value: out, endLine: line, endCol: j + 1, closed: true };
          out += ch;
        }
      }
      // Unterminated on this line: continue on the next.
      line++;
      if (line >= this.lines.length) return { value: out, endLine: line - 1, endCol: 0, closed: false };
      cur = this.lines[line];
      // YAML folds a plain line break inside a quoted scalar into a space.
      if (q === '"' && cur.length > 0) out += ' ';
      else if (q === "'" && cur.length > 0) out += ' ';
    }
  }
}

// ---- helpers --------------------------------------------------------------

/** Find the `:` that separates a mapping key from its value, or -1. */
function findKeySeparator(rest) {
  // Quoted key.
  if (rest.startsWith('"') || rest.startsWith("'")) {
    const q = rest[0];
    let i = 1;
    while (i < rest.length) {
      if (q === '"' && rest[i] === '\\') { i += 2; continue; }
      if (rest[i] === q) {
        if (q === "'" && rest[i + 1] === "'") { i += 2; continue; }
        const after = rest.slice(i + 1);
        const m = /^\s*:(\s|$)/.exec(after);
        return m ? i + 1 + m[0].indexOf(':') : -1;
      }
      i++;
    }
    return -1;
  }
  if (rest.startsWith('[') || rest.startsWith('{')) return -1;
  // Unquoted: first `: ` or `:` at end of line, not inside a comment.
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (ch === '#' && (i === 0 || rest[i - 1] === ' ')) return -1;
    if (ch === ':' && (i + 1 === rest.length || rest[i + 1] === ' ' || rest[i + 1] === '\t')) {
      return i;
    }
  }
  return -1;
}

function stripComment(s) {
  // A `#` starts a comment only when preceded by whitespace (or at line start).
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '#' && (i === 0 || /\s/.test(s[i - 1]))) return s.slice(0, i);
  }
  return s;
}

function unquoteKey(raw, fail) {
  if (raw.startsWith('"') || raw.startsWith("'")) {
    const q = raw[0];
    if (raw.length < 2 || !raw.endsWith(q)) fail('键的引号没有闭合', 0, 0);
    const inner = raw.slice(1, -1);
    if (q === "'") return inner.replace(/''/g, "'");
    return inner.replace(/\\(["\\/ntr])/g, (_, c) => ({ n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', '/': '/' }[c]));
  }
  return raw;
}

/**
 * YAML 1.2 core schema resolution. Note this deliberately does NOT implement
 * the YAML 1.1 "Norway problem" (`no` -> false): only true/false are booleans,
 * so country codes and `on`/`off` words stay strings.
 */
export function resolveScalar(s) {
  if (s === '' || s === '~' || s === 'null' || s === 'Null' || s === 'NULL') return null;
  if (s === 'true' || s === 'True' || s === 'TRUE') return true;
  if (s === 'false' || s === 'False' || s === 'FALSE') return false;
  if (/^[-+]?[0-9]+$/.test(s)) {
    const n = Number(s);
    return Number.isSafeInteger(n) ? n : s;
  }
  if (/^0o[0-7]+$/.test(s)) return parseInt(s.slice(2), 8);
  if (/^0x[0-9a-fA-F]+$/.test(s)) return parseInt(s.slice(2), 16);
  if (/^[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return n;
  }
  if (s === '.inf' || s === '.Inf' || s === '.INF' || s === '+.inf') return Infinity;
  if (s === '-.inf' || s === '-.Inf' || s === '-.INF') return -Infinity;
  if (s === '.nan' || s === '.NaN' || s === '.NAN') return NaN;
  return s;
}

/**
 * Number of source lines a flow collection occupies, starting at `startLine`.
 * Scans bracket depth while ignoring brackets inside quoted strings and
 * comments, so `{a: "]", b: 1}` and `[1, # ]\n 2]` are counted correctly.
 */
function countFlowLines(lines, startLine, firstText) {
  let depth = 0;
  let quote = null;
  let started = false;
  for (let li = startLine; li < lines.length; li++) {
    const text = li === startLine ? firstText : lines[li];
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quote) {
        if (quote === '"' && c === '\\') { i++; continue; }
        if (c === quote) quote = null;
        continue;
      }
      if (c === '"' || c === "'") { quote = c; continue; }
      if (c === '#' && (i === 0 || /\s/.test(text[i - 1]))) break;
      if (c === '[' || c === '{') { depth++; started = true; continue; }
      if (c === ']' || c === '}') {
        depth--;
        if (started && depth <= 0) return li - startLine + 1;
      }
    }
  }
  return 1;
}

/**
 * Mappings are plain objects so consumers can use them interchangeably with
 * JSON.parse output and deepEqual. `__proto__` is written with defineProperty
 * (see setKey) so it becomes an ordinary own key instead of a prototype
 * setter, which keeps prototype pollution impossible.
 */
function createMapping() {
  return {};
}

/** Mapping that refuses to treat `__proto__` as a prototype setter. */

function setKey(obj, key, value) {
  // defineProperty keeps "__proto__" a plain own key instead of a setter.
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

function mergeInto(target, value, fail) {
  const sources = Array.isArray(value) ? value : [value];
  for (const src of sources) {
    if (src === null || typeof src !== 'object' || Array.isArray(src)) {
      fail('合并键 `<<` 的值必须是映射或映射列表');
      continue;
    }
    for (const k of Object.keys(src)) {
      if (!Object.prototype.hasOwnProperty.call(target, k)) setKey(target, k, src[k]);
    }
  }
}

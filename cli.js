#!/usr/bin/env node
/**
 * conf-check — 零依赖的多格式配置检查器。
 *
 * Reads JSON / JSONC / TOML / YAML / .env / INI through one value model, so a
 * single command can validate, query, compare and lint configs written in
 * different syntaxes.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseConfig, detectFormat, ConfigError } from './lib/formats.js';
import { getPath, flatten, diffConfig, lintConfig, summarize } from './lib/structure.js';

const VERSION = '0.1.0';

const HELP = `conf-check ${VERSION} — 零依赖的多格式配置检查器

用法:
  conf-check <命令> [选项] <文件...>

命令:
  check <文件...>             校验语法,输出格式/键数量/顶层键
  get <文件> <路径>           按路径取值(server.port、a[0].b、x[*].y)
  keys <文件>                 列出全部叶子路径
  diff <文件A> <文件B>        语义对比(跨格式也行)
  lint <文件...>              检查常见配置问题(字符串数字、明文密钥、内嵌密码)

选项:
  -f, --format <fmt>          强制格式:json | jsonc | toml | yaml | env | ini
      --json                  以 JSON 输出(便于脚本消费)
      --strict                有 warning 也视为失败(lint/check)
      --quiet                 只在失败时输出
  -h, --help                  显示帮助
  -v, --version               显示版本

退出码:
  0 成功 / 1 发现问题 / 2 用法错误或读取失败

示例:
  conf-check check config.yaml app.toml
  conf-check get config.yaml server.tls[0].cert
  conf-check diff base.yaml prod.toml
  conf-check lint .env --strict
`;

function parseArgs(argv) {
  const opts = { format: null, json: false, strict: false, quiet: false, help: false, version: false };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '-v' || a === '--version') opts.version = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--strict') opts.strict = true;
    else if (a === '--quiet') opts.quiet = true;
    else if (a === '-f' || a === '--format') {
      opts.format = argv[++i];
      if (!opts.format) throw new UsageError('--format 需要一个值');
    } else if (a.startsWith('--format=')) opts.format = a.slice('--format='.length);
    else if (a.startsWith('-') && a !== '-') throw new UsageError(`未知选项: ${a}`);
    else positional.push(a);
  }
  return { opts, positional };
}

class UsageError extends Error {}

function readConfig(file, opts) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new ConfigError(`无法读取文件: ${e.code === 'ENOENT' ? '文件不存在' : e.message}`, { file });
  }
  const format = opts.format || detectFormat(file, text);
  return { value: parseConfig(text, { format, file }), format, text };
}

function countLeaves(v) {
  return Object.keys(flatten(v)).length;
}

// ---- commands -------------------------------------------------------------

function cmdCheck(files, opts) {
  let bad = 0;
  const results = [];
  for (const file of files) {
    try {
      const { value, format } = readConfig(file, opts);
      const topKeys = value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value) : [];
      results.push({
        file, ok: true, format,
        leaves: countLeaves(value),
        topLevel: Array.isArray(value) ? `(数组,${value.length} 项)` : (topKeys.join(', ') || '(空)'),
      });
    } catch (e) {
      bad++;
      results.push({ file, ok: false, error: e.message, line: e.line ?? null });
    }
  }
  if (opts.json) {
    process.stdout.write(JSON.stringify({ ok: bad === 0, files: results }, null, 2) + '\n');
  } else if (!opts.quiet || bad) {
    for (const r of results) {
      if (r.ok) {
        console.log(`✓ ${r.file}  [${r.format}]  ${r.leaves} 个叶子键`);
        console.log(`  顶层: ${r.topLevel}`);
      } else {
        console.error(`✗ ${r.file}`);
        console.error(`  ${r.error}`);
      }
    }
    if (files.length > 1) {
      console.log(`\n${files.length - bad}/${files.length} 通过`);
    }
  }
  return bad === 0 ? 0 : 1;
}

function cmdGet(file, expr, opts) {
  const { value } = readConfig(file, opts);
  const { found, value: result } = getPath(value, expr);
  if (!found) {
    if (opts.json) process.stdout.write(JSON.stringify({ ok: false, path: expr, error: '路径不存在' }) + '\n');
    else console.error(`✗ 路径不存在: ${expr}`);
    return 1;
  }
  if (opts.json) process.stdout.write(JSON.stringify({ ok: true, path: expr, value: result }, null, 2) + '\n');
  else if (typeof result === 'object' && result !== null) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  else process.stdout.write(String(result) + '\n');
  return 0;
}

function cmdKeys(file, opts) {
  const { value } = readConfig(file, opts);
  const paths = Object.keys(flatten(value)).sort();
  if (opts.json) process.stdout.write(JSON.stringify(paths, null, 2) + '\n');
  else for (const p of paths) console.log(p);
  return 0;
}

function cmdDiff(fileA, fileB, opts) {
  const a = readConfig(fileA, opts);
  const b = readConfig(fileB, opts);
  const d = diffConfig(a.value, b.value);
  const total = d.added.length + d.removed.length + d.changed.length;
  if (opts.json) {
    process.stdout.write(JSON.stringify({ ok: total === 0, ...d }, null, 2) + '\n');
  } else if (total === 0) {
    if (!opts.quiet) console.log(`= 无差异 (${a.format} vs ${b.format})`);
  } else {
    for (const c of d.changed) console.log(`~ ${c.path}: ${fmtVal(c.from)} -> ${fmtVal(c.to)}`);
    for (const c of d.added) console.log(`+ ${c.path}: ${fmtVal(c.value)}`);
    for (const c of d.removed) console.log(`- ${c.path}: ${fmtVal(c.value)}`);
    if (!opts.quiet) {
      console.log(`\n${d.changed.length} 处修改, ${d.added.length} 处新增, ${d.removed.length} 处删除`);
    }
  }
  // `diff` is a query, not a check: differences are the expected result.
  return 0;
}

function fmtVal(v) {
  if (typeof v === 'string') return JSON.stringify(v);
  if (v === undefined) return 'undefined';
  return JSON.stringify(v);
}

function cmdLint(files, opts) {
  const all = [];
  for (const file of files) {
    let cfg;
    try {
      cfg = readConfig(file, opts);
    } catch (e) {
      all.push({ severity: 'error', rule: 'parse', path: '', message: e.message, file });
      continue;
    }
    all.push(...lintConfig(cfg.value, { file }));
  }
  const order = { error: 0, warning: 1, info: 2 };
  all.sort((x, y) => (order[x.severity] - order[y.severity]) || String(x.file).localeCompare(String(y.file)) || x.path.localeCompare(y.path));

  const counts = summarize(all);
  if (opts.json) {
    process.stdout.write(JSON.stringify({ ok: counts.error === 0, counts, findings: all }, null, 2) + '\n');
  } else {
    const mark = { error: '✗', warning: '!', info: 'i' };
    for (const f of all) {
      const where = f.path ? `${f.file}:${f.path}` : f.file;
      console.log(`${mark[f.severity]} [${f.rule}] ${where}`);
      console.log(`   ${f.message}`);
    }
    if (all.length && !opts.quiet) {
      console.log(`\n${counts.error} 个错误, ${counts.warning} 个警告, ${counts.info} 条提示`);
    } else if (!all.length && !opts.quiet) {
      console.log(`✓ ${files.length} 个文件未发现问题`);
    }
  }
  if (counts.error > 0) return 1;
  if (opts.strict && counts.warning > 0) return 1;
  return 0;
}

// ---- main -----------------------------------------------------------------

function main(argv) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (e) {
    if (e instanceof UsageError) { console.error(`错误: ${e.message}\n\n${HELP}`); return 2; }
    throw e;
  }
  const { opts, positional } = parsed;

  if (opts.version) { console.log(VERSION); return 0; }
  if (opts.help || positional.length === 0) { process.stdout.write(HELP); return opts.help ? 0 : 2; }

  const [cmd, ...rest] = positional;
  const need = (k, usage) => {
    if (rest.length < k) throw new UsageError(`\`${cmd}\` 需要${usage}`);
  };

  try {
    switch (cmd) {
      case 'check': need(1, '至少一个文件'); return cmdCheck(rest, opts);
      case 'get': need(2, '一个文件和一个路径'); return cmdGet(rest[0], rest[1], opts);
      case 'keys': need(1, '一个文件'); return cmdKeys(rest[0], opts);
      case 'diff': need(2, '两个文件'); return cmdDiff(rest[0], rest[1], opts);
      case 'lint': need(1, '至少一个文件'); return cmdLint(rest, opts);
      default:
        console.error(`错误: 未知命令 "${cmd}"\n\n${HELP}`);
        return 2;
    }
  } catch (e) {
    if (e instanceof UsageError) { console.error(`错误: ${e.message}`); return 2; }
    if (e instanceof ConfigError) { console.error(`✗ ${e.file ? e.file + ': ' : ''}${e.message}`); return 1; }
    throw e;
  }
}

process.exitCode = main(process.argv.slice(2));

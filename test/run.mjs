/**
 * test/run.mjs — run every test/*.test.mjs in sequence and summarise.
 * Each file is self-contained and sets its own exit code; this only spawns
 * them (so state cannot leak between suites) and aggregates the result.
 */
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const files = readdirSync(HERE).filter((f) => f.endsWith('.test.mjs')).sort();

let failed = 0;
for (const f of files) {
  process.stdout.write(`\n===== ${f} =====\n`);
  const r = spawnSync(process.execPath, [join(HERE, f)], { stdio: 'inherit', env: process.env });
  if (r.status !== 0) {
    failed++;
    process.stderr.write(`>>>>> ${f} FAILED (exit ${r.status})\n`);
  }
}

process.stdout.write(`\n===== 汇总: ${files.length - failed}/${files.length} 测试文件通过 =====\n`);
if (failed > 0) process.exitCode = 1;

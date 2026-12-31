// Runs every browser spec, each file against a FRESH harness database.
// The specs share one seeded class, bike and accounts, and several of them
// change that state (reservations, profile names, login rate-limit buckets).
// One harness per file makes the result independent of file order.
// full-*.spec.ts also get local stand-ins for e-mail, Asaas and push (HARNESS_PROVIDERS);
// full-mercadopago*.spec.ts, boleto and card on a local Mercado Pago too.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const cli = require.resolve('@playwright/test/cli');
const only = process.argv.slice(2);
const files = readdirSync('tests/browser').filter(name => name.endsWith('.spec.ts') && (!only.length || only.some(part => name.includes(part)))).sort();
const results = [];
for (const file of files) {
  console.log(`\n=== ${file}`);
  const started = Date.now();
  const run = spawnSync(process.execPath, [cli, 'test', '-c', 'tests/browser/all.config.ts', file], { stdio: 'inherit', env: { ...process.env, ...(file.startsWith('full-') ? { HARNESS_PROVIDERS: file.includes('mercadopago') ? 'mercadopago' : 'on' } : {}) } });
  results.push({ file, ok: run.status === 0, seconds: Math.round((Date.now() - started) / 1000) });
}
console.log('\n=== Resumo');
for (const { file, ok, seconds } of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${file}  (${seconds}s)`);
const failed = results.filter(result => !result.ok).length;
console.log(`\n${results.length - failed} de ${results.length} arquivos passaram.`);
process.exit(failed ? 1 : 0);

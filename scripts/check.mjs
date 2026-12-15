import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseJsonc } from './dev-local.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function fail(message) {
  console.error(`[check] FAIL: ${message}`);
  process.exit(1);
}

function runNodeCheck(relPath) {
  const absPath = path.join(ROOT_DIR, relPath);
  const res = spawnSync(process.execPath, ['--check', absPath], {
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    fail(`node --check failed for ${relPath}:\n${res.stderr || res.stdout}`);
  }
  console.log(`[check] OK syntax: ${relPath}`);
}

function validateJsonFile(relPath) {
  const absPath = path.join(ROOT_DIR, relPath);
  const raw = fs.readFileSync(absPath, 'utf8');
  try {
    JSON.parse(raw);
  } catch (err) {
    fail(`Invalid JSON in ${relPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  console.log(`[check] OK JSON: ${relPath}`);
}

function validateWranglerJsonc() {
  const relPath = 'worker/wrangler.jsonc';
  const absPath = path.join(ROOT_DIR, relPath);
  const raw = fs.readFileSync(absPath, 'utf8');

  let cfg;
  try {
    cfg = parseJsonc(raw);
  } catch (err) {
    fail(`Invalid JSONC in ${relPath}: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (cfg?.observability?.enabled !== true) {
    fail(`${relPath}: observability.enabled must be true`);
  }
  if (cfg?.observability?.logs?.enabled !== true) {
    fail(`${relPath}: observability.logs.enabled must be true`);
  }
  if (cfg?.observability?.traces?.enabled !== true) {
    fail(`${relPath}: observability.traces.enabled must be true`);
  }
  if (typeof cfg?.compatibility_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(cfg.compatibility_date)) {
    fail(`${relPath}: compatibility_date must be a YYYY-MM-DD string`);
  }
  if (typeof cfg?.vars?.ALLOWED_ORIGINS !== 'string' || cfg.vars.ALLOWED_ORIGINS.trim().length === 0) {
    fail(`${relPath}: vars.ALLOWED_ORIGINS must be a non-empty string`);
  }

  console.log(`[check] OK JSONC & observability: ${relPath}`);
}

async function validateWorkerModule() {
  const workerEntry = path.join(ROOT_DIR, 'worker', 'src', 'index.ts');
  const mod = await import(pathToFileURL(workerEntry).href);
  if (typeof mod.createProxyHandler !== 'function') {
    fail('worker/src/index.ts must export createProxyHandler()');
  }
  if (typeof mod.default?.fetch !== 'function') {
    fail('worker/src/index.ts default export must provide fetch()');
  }
  console.log('[check] OK Worker TS import & exports: worker/src/index.ts');
}

function runTests() {
  const testsDir = path.join(ROOT_DIR, 'tests');
  if (!fs.existsSync(testsDir)) {
    fail('tests/ directory does not exist');
  }
  const testFiles = fs
    .readdirSync(testsDir)
    .filter((name) => name.endsWith('.test.mjs'))
    .sort()
    .map((name) => path.join(testsDir, name));

  if (testFiles.length === 0) {
    fail('No *.test.mjs files found under tests/');
  }

  console.log(`[check] Running ${testFiles.length} test suite(s)...`);
  const res = spawnSync(process.execPath, ['--test', ...testFiles], {
    cwd: ROOT_DIR,
    stdio: 'inherit',
  });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const syntaxOnly = args.has('--syntax-only');

  for (const file of ['app.js', 'sw.js', 'scripts/dev-local.mjs', 'scripts/check.mjs']) {
    runNodeCheck(file);
  }

  for (const file of [
    'manifest.webmanifest',
    'package.json',
    'worker/package.json',
    'worker/tsconfig.json',
  ]) {
    validateJsonFile(file);
  }

  validateWranglerJsonc();
  await validateWorkerModule();

  if (!syntaxOnly) {
    runTests();
  }
}

main().catch((err) => {
  fail(err instanceof Error ? err.stack || err.message : String(err));
});

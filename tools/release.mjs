#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const home = os.homedir();
const installedDir = path.resolve(process.env.AGY_PLUGIN_DIR || path.join(home, '.gemini/config/plugins/astra-architect'));
const files = ['plugin.json', 'README.md'];
const dirs = ['assets', 'rules', 'scripts', 'sidecars', 'skills', 'tests'];
const placeholderDocs = [
  'rules/AGENTS.md',
  'skills/astra-architect/SKILL.md',
  'skills/astra-architect/references/command-cookbook.md',
];

const argv = process.argv.slice(2);
const flag = name => argv.includes(name);
const valueOf = name => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : '';
};

const run = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { cwd: repoRoot, stdio: 'inherit', ...opts });

function syncFromInstalled() {
  if (!fs.existsSync(path.join(installedDir, 'plugin.json'))) {
    throw new Error('Installed plugin not found at ' + installedDir);
  }
  for (const name of files) {
    fs.copyFileSync(path.join(installedDir, name), path.join(repoRoot, name));
  }
  for (const name of dirs) {
    const dest = path.join(repoRoot, name);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.cpSync(path.join(installedDir, name), dest, {
      recursive: true,
      filter: p => !['.git', 'state', '.DS_Store'].includes(path.basename(p)),
    });
  }
  const normalizedHome = home.split(path.sep).join('/');
  const normalizedInstalled = installedDir.split(path.sep).join('/');
  const prefix = '<USER_HOME>/.gemini/config/plugins/astra-architect';
  for (const rel of placeholderDocs) {
    const file = path.join(repoRoot, rel);
    let content = fs.readFileSync(file, 'utf8');
    content = content.replaceAll(normalizedInstalled, prefix).replaceAll(normalizedHome, '<USER_HOME>');
    fs.writeFileSync(file, content, 'utf8');
  }
  console.log('[release] Synced from', installedDir, 'with <USER_HOME> placeholders restored.');
}

function scanPrivacy() {
  const user = path.basename(home);
  const forbidden = [home, home.split(path.sep).join('/')];
  if (user && user.length >= 4 && !['root', 'user', 'admin'].includes(user.toLowerCase())) {
    forbidden.push('/Users/' + user, '/home/' + user, 'C:\\Users\\' + user);
  }
  const leaks = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'state') {
          leaks.push(path.relative(repoRoot, full) + ' (forbidden state dir)');
          continue;
        }
        walk(full);
      } else if (entry.isFile()) {
        const text = fs.readFileSync(full, 'utf8');
        for (const token of forbidden) {
          if (text.includes(token)) {
            leaks.push(`${path.relative(repoRoot, full)} contains ${token}`);
            break;
          }
        }
      }
    }
  }
  walk(repoRoot);
  if (leaks.length) {
    throw new Error('Privacy/state check failed:\n  - ' + leaks.join('\n  - '));
  }
  console.log('[release] Privacy & state check: OK');
}

function runChecks() {
  scanPrivacy();
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'plugin.json'), 'utf8'));
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(manifest.version || '')) {
    throw new Error('Invalid plugin.json version: ' + manifest.version);
  }
  console.log('[release] Manifest version:', manifest.version);
  run(process.execPath, ['--test', 'tests/run-astra.test.mjs', 'tests/server.test.mjs']);
  if (process.platform !== 'win32') {
    const smoke = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-working-smoke-'));
    try {
      const state = path.join(smoke, 'state');
      fs.mkdirSync(state, { recursive: true });
      fs.writeFileSync(path.join(state, 'workbench-state.json'), '{"keep":true}\n');
      run('bash', ['./install.sh'], { env: { ...process.env, AGY_PLUGIN_DIR: smoke } });
      if (!fs.readFileSync(path.join(state, 'workbench-state.json'), 'utf8').includes('"keep":true')) {
        throw new Error('Installer failed to preserve state/');
      }
      for (const rel of placeholderDocs) {
        if (fs.readFileSync(path.join(smoke, rel), 'utf8').includes('<USER_HOME>')) {
          throw new Error('Unexpanded <USER_HOME> in ' + rel);
        }
      }
      console.log('[release] Installer smoke test: OK');
    } finally {
      fs.rmSync(smoke, { recursive: true, force: true });
    }
  }
  return manifest;
}

if (flag('--help') || flag('-h')) {
  console.log(`Usage: node tools/release.mjs [options]
  --sync-from-installed   Copy plugin files from ~/.gemini/config/plugins/astra-architect and restore <USER_HOME>
  --check                 Run privacy scan, unit tests, and installer smoke test (default if no action given)
  --install               Install this repository into ~/.gemini/config/plugins/astra-architect via install.sh
  --push                  Run checks, commit all changes, and push to origin main
  --message "<msg>"       Commit message used with --push`);
  process.exit(0);
}

if (flag('--sync-from-installed')) syncFromInstalled();
const doCheck = flag('--check') || flag('--push') || (!flag('--sync-from-installed') && !flag('--install'));
const manifest = doCheck ? runChecks() : JSON.parse(fs.readFileSync(path.join(repoRoot, 'plugin.json'), 'utf8'));

if (flag('--install')) {
  if (process.platform === 'win32') throw new Error('Use install.ps1 on Windows');
  run('bash', ['./install.sh'], { env: { ...process.env, AGY_PLUGIN_DIR: installedDir } });
}

if (flag('--push')) {
  const status = execFileSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  if (!status) {
    console.log('[release] Working tree clean; nothing to commit.');
    process.exit(0);
  }
  const msg = valueOf('--message') || `feat: release Codex 工作台 v${manifest.version}`;
  run('git', ['add', '-A']);
  run('git', ['commit', '-m', msg]);
  run('git', ['push', 'origin', 'main']);
  console.log('[release] Pushed v' + manifest.version + ' to origin main.');
}

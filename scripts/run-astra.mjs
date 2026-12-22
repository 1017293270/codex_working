#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';

const home = os.homedir();
const codexHome = process.env.CODEX_HOME || path.join(home, '.codex');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stateDir = path.resolve(process.env.ASTRA_STATE_DIR || path.join(root, 'state'));
const stateFile = path.join(stateDir, 'workbench-state.json');
const lockFile = stateFile + '.lock';
const bin = process.env.ASTRA_CODEX_BIN || 'codex';
const codex = bin.includes('/') ? path.resolve(bin) : bin;
process.env.PATH = [process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin',
  ...['.local/bin', '.npm-global/bin', '.codex/packages/standalone/current/bin'].map(p => path.join(home, p))
].filter(Boolean).join(path.delimiter);

const now = () => Math.floor(Date.now() / 1000);
const hex = () => randomBytes(6).toString('hex');
const modes = ['execute', 'review', 'resume', 'fork'];
const roles = ['plan', 'plan-minimal', 'plan-defensive', 'execute', 'lane', 'integrator',
  'review-redteam', 'review-contract', 'bug-forensics', 'resume'];
const EFFORT_CATEGORIES = ['execute', 'review', 'plan', 'resume', 'debug'];
const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const DEFAULT_EFFORTS = Object.fromEntries(EFFORT_CATEGORIES.map(key => [key, 'high']));
const DEFAULT_MODEL = 'gpt-6.3-astra';
const validModel = model => typeof model === 'string' && /^[a-zA-Z0-9._-]{1,80}$/.test(model);
const enums = {
  role: roles, tier: ['T1', 'T2', 'T3'], phase: ['plan', 'visual', 'execute', 'validate', 'arbitrate'],
  category: EFFORT_CATEGORIES, effort: EFFORT_LEVELS, 'service-tier': ['default', 'priority'],
  status: ['accepted', 'rejected', 'note'],
};
const switches = new Set(['worktree', 'no-isolate', 'verbose', 'adversarial', 'delete-branch', 'force', 'reset']);

function check(ok, message) {
  if (!ok) throw Object.assign(new Error(message), { exitCode: 2 });
}

function parse([mode, ...args]) {
  const run = modes.includes(mode);
  const flags = {
    execute: 'worktree', review: 'adversarial base', resume: 'session', fork: 'session',
    'set-model': 'model category reset', 'set-effort': 'category effort reset', 'set-service-tier': 'service-tier',
    'set-phase': 'workspace title tier phase', 'add-image': 'workspace path label',
    'add-note': 'workspace status summary', 'cleanup-worktree': 'delete-branch force', doctor: '', 'show-config': '',
  };
  check(Object.hasOwn(flags, mode), 'Usage: run-astra.mjs <' + Object.keys(flags).join('|') + '> ...');
  const allowed = flags[mode].split(' ');
  if (run) allowed.push(...'prompt output role label phase tier model effort service-tier image no-isolate verbose'.split(' '));
  const setting = ['set-model', 'set-effort', 'set-service-tier'].includes(mode);
  if (!setting && !['doctor', 'show-config', 'cleanup-worktree'].includes(mode)) allowed.push('conv-id');
  const opts = { mode, files: [], image: [] };
  while (args.length) {
    const arg = args.shift();
    if (!arg.startsWith('--')) {
      opts.files.push(arg);
      continue;
    }
    const key = arg.slice(2);
    check(key && allowed.includes(key), 'Unsupported option for ' + mode + ': ' + arg);
    if (setting && key !== 'model') check(!Object.hasOwn(opts, key), 'Duplicate option: ' + arg);
    const value = switches.has(key) || args.shift();
    check(value === true || (value?.trim() && !value.startsWith('--')), 'Missing value for ' + arg);
    if (Object.hasOwn(enums, key)) check(enums[key].includes(value), 'Invalid ' + arg + ': ' + value);
    if (key === 'image') {
      opts.image.push(value);
      while (opts.files.length && args.length && !args[0].startsWith('--')) opts.image.push(args.shift());
    } else opts[key] = value;
  }
  if (allowed.includes('conv-id')) check(/^conv-[\w.-]+$/.test(opts['conv-id']), 'Expected --conv-id conv-...');
  if (allowed.includes('session')) check(opts.session && !opts.session.startsWith('-'), 'Expected --session <id>');
  if (mode === 'set-model') {
    if (opts.reset) check(opts.category && !opts.model, '--reset requires --category without --model');
    else check(validModel(opts.model), 'Invalid or missing --model slug');
  }
  if (mode === 'set-service-tier') check(opts['service-tier'], 'Expected --service-tier <default|priority>');
  if (mode === 'set-effort') check(opts.reset ? !opts.category && !opts.effort : opts.category && opts.effort,
    'Expected --category <category> --effort <level> or --reset');
  if (mode === 'add-image') check(opts.path, 'Expected --path');
  if (mode === 'add-note') check(opts.status && opts.summary, 'Expected --status and --summary');
  const count = opts.files.length;
  check(run ? count === 1 || count === 2 : count === Number(mode === 'cleanup-worktree'),
    'Invalid arguments for ' + mode + (run ? ' (expected workspace [spec_file])' : ''));
  return opts;
}

function directory(file) {
  check(fs.statSync(file, { throwIfNoEntry: false })?.isDirectory(), 'Invalid directory: ' + file);
  return fs.realpathSync(file);
}

function imagePath(file) {
  check(fs.statSync(file, { throwIfNoEntry: false })?.isFile(), 'Invalid image: ' + file);
  return fs.realpathSync(file);
}

function lockOwner(file = lockFile) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (err) {
    // Older writers use an empty lock. Never treat it as our own on release.
    if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
    return null;
  }
}

function reclaimLock(lock) {
  // Only one contender can claim this inode. A delayed contender must recheck
  // the current lock after claiming, since another writer may have replaced it.
  const claim = lockFile + '.stale.' + lock.dev + '.' + lock.ino;
  try { fs.linkSync(lockFile, claim); }
  catch (err) {
    if (err.code === 'EEXIST' || err.code === 'ENOENT') return false;
    throw err;
  }
  try {
    const pid = lockOwner(claim)?.pid;
    if (Number.isSafeInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); return false; }
      catch (err) { if (err.code !== 'ESRCH') return false; }
    }
    const current = fs.statSync(lockFile, { throwIfNoEntry: false });
    if (!current || current.dev !== lock.dev || current.ino !== lock.ino ||
        current.mtimeMs !== lock.mtimeMs) return false;
    fs.unlinkSync(lockFile);
    return true;
  } finally {
    fs.unlinkSync(claim);
  }
}

function acquireLock() {
  const token = hex();
  const deadline = Date.now() + 3000;
  const sleep = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token, acquired_at: now() }),
        { flag: 'wx', mode: 0o600 });
      return token;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    const lock = fs.statSync(lockFile, { throwIfNoEntry: false });
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('Timed out locking ' + stateFile);
    if (lock && Date.now() - lock.mtimeMs > 15_000 && reclaimLock(lock)) continue;
    Atomics.wait(sleep, 0, 0, Math.min(remaining, 20));
  }
}

function prune(state) {
  const runs = Object.values(state.runs).sort((a, b) => a.started_at - b.started_at);
  const keep = new Set([state.active_conv_id]);
  let excess = runs.length - 200;
  for (const r of runs) {
    if (r.status === 'running') keep.add(r.conv_id);
    else if (excess > 0) {
      delete state.runs[r.run_id];
      excess--;
    }
  }
  // Prefer idle conversations. Even if all 40 slots are busy, retain every running run.
  const rank = c => c.conv_id === state.active_conv_id ? 2 : Number(keep.has(c.conv_id));
  const convs = Object.values(state.conversations).sort((a, b) => rank(a) - rank(b) || a.updated_at - b.updated_at);
  for (const c of convs.slice(0, Math.max(0, convs.length - 40))) {
    delete state.conversations[c.conv_id];
    for (const r of runs) {
      if (r.conv_id === c.conv_id && r.status !== 'running') delete state.runs[r.run_id];
    }
  }
}

function update(change) {
  fs.mkdirSync(stateDir, { recursive: true });
  const temp = stateFile + '.' + process.pid + '.' + hex();
  const token = acquireLock();
  try {
    const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8'))
      : { version: 1, revision: 0, updated_at: 0, active_conv_id: '', conversations: {}, runs: {} };
    check(state.version === 1, 'Unsupported state version');
    const result = change(state);
    prune(state);
    state.revision++;
    state.updated_at = now();
    fs.writeFileSync(temp, JSON.stringify(state, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, stateFile);
    return result;
  } finally {
    fs.rmSync(temp, { force: true });
    if (lockOwner()?.token === token) fs.unlinkSync(lockFile);
  }
}

function conversation(state, opts, workspace, phase) {
  const id = opts['conv-id'];
  const c = state.conversations[id] ??= { conv_id: id, images: [], arbitration: [] };
  c.workspace = workspace || c.workspace || process.cwd();
  c.project_name = path.basename(c.workspace);
  c.task_tier = opts.tier || c.task_tier || 'T2';
  c.phase = opts.phase || phase || c.phase || 'plan';
  c.title = opts.title || c.title || c.project_name;
  c.updated_at = now();
  state.active_conv_id = id;
  return c;
}

function registerImage(c, file, label = path.basename(file)) {
  const existing = c.images.find(img => img.path === file);
  if (existing) return existing;
  const image = { id: 'img-' + hex(), path: file, label, added_at: now() };
  c.images.push(image);
  return image;
}

function categoryModels(settings) {
  const models = {};
  for (const key of EFFORT_CATEGORIES) {
    const value = validCategoryModel(settings, key);
    if (value) models[key] = value;
  }
  return models;
}

function configuredEfforts(settings) {
  const efforts = { ...DEFAULT_EFFORTS };
  for (const key of EFFORT_CATEGORIES) {
    const value = settings?.efforts?.[key];
    if (EFFORT_LEVELS.includes(value)) efforts[key] = value;
  }
  return efforts;
}

function serviceTier(settings) {
  return enums['service-tier'].includes(settings?.service_tier) ? settings.service_tier : 'default';
}

function liveMobileUrl() {
  let bridge;
  try { bridge = JSON.parse(fs.readFileSync(path.join(stateDir, 'mobile-bridge.json'), 'utf8')); }
  catch { return ''; }
  const { pid, url, port } = bridge ?? {};
  if (!Number.isSafeInteger(pid) || pid <= 1 || typeof url !== 'string') return '';
  const match = /^http:\/\/localhost:([1-9]\d{0,4})$/.exec(url);
  if (!match || Number(match[1]) > 65535 || (port !== undefined && port !== Number(match[1]))) return '';
  try { process.kill(pid, 0); }
  catch (err) { if (err.code !== 'EPERM') return ''; }
  return url;
}

function showConfig() {
  let settings;
  try {
    const raw = fs.readFileSync(stateFile, 'utf8').trim();
    if (raw) settings = JSON.parse(raw)?.settings;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const mobile_url = liveMobileUrl();
  console.log(JSON.stringify({
    ok: true, model: validModel(settings?.model) ? settings.model : DEFAULT_MODEL,
    service_tier: serviceTier(settings), efforts: configuredEfforts(settings), models_by_category: categoryModels(settings),
    mobile_url, mobile_bridge_alive: Boolean(mobile_url),
  }));
}

function metadata(opts) {
  const workspace = opts.workspace && directory(opts.workspace);
  const file = opts.path && imagePath(opts.path);
  const result = update(state => {
    if (opts.mode === 'set-service-tier') {
      const settings = state.settings ??= {};
      settings.service_tier = opts['service-tier'];
      return { ok: true, service_tier: settings.service_tier };
    }
    if (opts.mode === 'set-model') {
      const { model, category, reset } = opts;
      const settings = state.settings ??= {};
      if (!category) {
        settings.model = model;
        return { ok: true, model };
      }
      const models_by_category = categoryModels(settings);
      if (reset) delete models_by_category[category];
      else models_by_category[category] = model;
      if (Object.keys(models_by_category).length) settings.models_by_category = models_by_category;
      else delete settings.models_by_category;
      return { ok: true, category, ...(reset ? { reset } : { model }), models_by_category };
    }
    if (opts.mode === 'set-effort') {
      const { category, effort, reset } = opts;
      const settings = state.settings ??= {};
      if (reset) {
        delete settings.efforts;
        return { ok: true, reset, efforts: DEFAULT_EFFORTS };
      }
      settings.efforts = { ...settings.efforts, [category]: effort };
      return { ok: true, category, effort, efforts: configuredEfforts(settings) };
    }
    const c = conversation(state, opts, workspace);
    if (file) return registerImage(c, file, opts.label);
    if (opts.mode !== 'add-note') return c;
    const note = { id: 'arb-' + hex(), at: now(), status: opts.status, summary: opts.summary };
    c.arbitration.push(note);
    return note;
  });
  console.log(JSON.stringify(result));
}

function probe(command, args, cwd) {
  const res = spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 10_000, maxBuffer: 4 * 1024 * 1024 });
  const error = res.error?.message || (res.status !== 0 && (res.stderr || res.stdout || command + ' failed'));
  const output = res.stdout || (command === 'git' ? '' : res.stderr);
  return { ok: !error, text: (error || output || '').trimEnd() };
}

function git(cwd, ...args) {
  const res = probe('git', args, cwd);
  check(res.ok, res.text);
  return res.text;
}

function cleanup(opts) {
  const dir = directory(opts.files[0]);
  const entries = git(dir, 'worktree', 'list', '--porcelain', '-z').split('\0\0');
  const main = entries.shift().split('\0')[0].slice('worktree '.length);
  const entry = entries.find(item => item.split('\0')[0] === 'worktree ' + dir);
  check(entry, 'Expected a linked Git worktree root');
  const branch = entry.match(/\0branch refs\/heads\/([^\0]+)/)?.[1];
  check(opts.force || !git(dir, 'status', '--short'), 'Dirty worktree, use --force to discard changes');
  git(main, 'worktree', 'remove', ...(opts.force ? ['--force'] : []), '--', dir);
  if (opts['delete-branch'] && branch) git(main, 'branch', opts.force ? '-D' : '-d', '--', branch);
  console.log('Removed worktree: ' + dir);
}

function capabilities() {
  const help = probe(codex, ['exec', '--help']);
  const flags = new Set(help.text.match(/--[\w-]+/g));
  return { help, json: flags.has('--json'), worktree: flags.has('--worktree'),
    ignore: flags.has('--ignore-user-config'), approve: flags.has('--approve-for-me') };
}

function doctor() {
  let ok = true;
  function report(label, success, detail) {
    const lines = detail.split('\n');
    console.log((success ? '[OK] ' : '[FAIL] ') + label + ': ' + (lines.find(s => !/^WARNING:/i.test(s)) || lines[0]));
    if (!success) ok = false;
  }
  report('node', true, process.version);
  for (const [cmd, args] of [[codex, ['--version']], [codex, ['login', 'status']], ['git', ['--version']]]) {
    const result = probe(cmd, args);
    report([cmd, ...args].join(' '), result.ok, result.text);
  }
  const f = capabilities();
  report('codex exec', f.help.ok, f.help.ok
    ? `--json=${f.json} --worktree=${f.worktree} --ignore-user-config=${f.ignore} --approve-for-me=${f.approve}`
    : f.help.text);
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.accessSync(stateDir, fs.constants.W_OK | fs.constants.X_OK);
    report('state', true, stateDir);
  } catch (err) { report('state', false, err.message); }
  return ok ? 0 : 1;
}

function isolation() {
  const file = path.join(codexHome, 'config.toml');
  const config = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  // Keep custom providers intact. Only carry over the system proxy preference.
  if ([...config.matchAll(/^\s*model_provider\s*=\s*["']([^"']+)["']/gm)].some(m => m[1] !== 'openai')) return [];
  const args = ['--ignore-user-config'];
  if (/^\s*(?:features\.)?respect_system_proxy\s*=\s*true\b/m.test(config)) {
    args.push('-c', 'features.respect_system_proxy=true');
  }
  return args;
}

function codexArgs(opts, flags, run, images, repo) {
  const args = ['exec', '-m', run.model, '-c', 'model_reasoning_effort=' + run.effort];
  if (run.service_tier === 'priority') args.push('-c', 'service_tier=priority');
  if (flags.ignore && !opts['no-isolate']) args.push(...isolation());
  if (!repo) args.push('--skip-git-repo-check');
  if (run.mode === 'review') args.push('-s', 'read-only');
  else args.push(flags.approve ? '--approve-for-me' : '--full-auto');
  if (run.worktree) args.push('--worktree');
  if (flags.json) args.push('--json');
  for (const file of images) args.push('--image', file);
  // Terminate the variadic --image option before a resume/fork subcommand.
  args.push('-o', run.output_file);
  if (opts.session) args.push(run.mode, opts.session);
  return [...args, '-'];
}

function specification(opts, workspace, repo) {
  const parts = [];
  if (opts.mode === 'review') {
    parts.push(opts.adversarial
      ? 'Perform a read-only review as an independent principal reliability & correctness auditor. ' +
        'Do not praise the code. Rigorously hunt for functional bugs, edge-case failures, ' +
        'concurrency/locking defects, boundary validation gaps, and silent failure modes.'
      : 'Perform a read-only code review.');
    if (opts.base) {
      check(repo, '--base requires a Git repository');
      const hash = git(workspace, 'rev-parse', '--verify', '--end-of-options', opts.base + '^{commit}');
      parts.push('Diff stat against ' + opts.base + ':\n' + (git(workspace, 'diff', '--stat', hash, '--') || '(empty)'));
    }
  }
  if (opts.files[1]) parts.push(fs.readFileSync(opts.files[1], 'utf8'));
  if (opts.prompt) parts.push(opts.prompt);
  const spec = parts.join('\n\n');
  check(spec.trim(), 'Expected a non-empty spec file or --prompt');
  return spec;
}

function processStart(pid) {
  if (!pid) return '';
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1000,
    }).trim();
  } catch { return ''; }
}

function effortCategory(role, mode) {
  if (['execute', 'lane', 'integrator'].includes(role)) return 'execute';
  if (['review-redteam', 'review-contract'].includes(role)) return 'review';
  if (role.startsWith('plan')) return 'plan';
  if (role === 'resume') return 'resume';
  if (role === 'bug-forensics') return 'debug';
  if (mode === 'review') return 'review';
  return mode === 'resume' || mode === 'fork' ? 'resume' : 'execute';
}

function validCategoryModel(settings, category) {
  const model = settings?.models_by_category?.[category];
  return validModel(model) ? model : undefined;
}

function inheritedEffort(settings, category, model) {
  const effort = settings?.efforts?.[category];
  if (!EFFORT_LEVELS.includes(effort)) return DEFAULT_EFFORTS[category];
  let levels;
  try {
    const cache = JSON.parse(fs.readFileSync(path.join(codexHome, 'models_cache.json'), 'utf8'));
    levels = cache.models.find(m => m?.slug === model)?.supported_reasoning_levels;
  } catch { return effort; }
  if (!Array.isArray(levels) || !levels.length) return effort;
  const supported = EFFORT_LEVELS.filter(key => levels.some(level => (level?.effort ?? level) === key));
  if (!supported.length || supported.includes(effort)) return effort;
  const lower = supported.filter(key => EFFORT_LEVELS.indexOf(key) < EFFORT_LEVELS.indexOf(effort));
  const adjusted = lower.at(-1) || supported[0];
  console.error('Astra: ' + model + ' does not support ' + effort + ' effort, using ' + adjusted);
  return adjusted;
}

function startRun(opts, workspace, images, spec) {
  const runnerStart = processStart(process.pid);
  const id = 'run-' + Date.now() + '-' + hex();
  const dir = path.join(stateDir, 'runs', id);
  const role = opts.role || (opts.mode === 'review' ? (opts.adversarial ? 'review-redteam' : 'review-contract')
    : opts.mode === 'execute' ? 'execute' : 'resume');
  const phase = role.startsWith('plan') ? 'plan' : opts.mode === 'review' ? 'validate' : 'execute';
  const file = name => path.join(dir, name);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of ['spec.md', 'output.md', 'events.jsonl', 'process.log', 'session_id']) {
    fs.writeFileSync(file(name), name === 'spec.md' ? spec : '', { flag: 'wx', mode: 0o600 });
  }
  return update(state => {
    const c = conversation(state, opts, workspace, phase);
    const category = effortCategory(role, opts.mode);
    const model = opts.model || validCategoryModel(state.settings, category) || state.settings?.model || DEFAULT_MODEL;
    const service_tier = opts['service-tier'] || serviceTier(state.settings);
    const run = {
      run_id: id, conv_id: c.conv_id, workspace, project_name: c.project_name, role,
      label: opts.label || role, mode: opts.mode, phase: c.phase, task_tier: c.task_tier,
      model, effort: opts.effort ?? inheritedEffort(state.settings, category, model),
      service_tier, adversarial: !!opts.adversarial,
      worktree: !!opts.worktree, worktree_path: null, status: 'running', started_at: now(),
      finished_at: null, duration_s: null, exit_code: null, runner_pid: process.pid, child_pid: null,
      runner_lstart: runnerStart, child_lstart: '',
      session_id: opts.mode === 'resume' ? opts.session : '', usage: '',
      tokens: { input: 0, cached: 0, output: 0, total: 0 }, verdict: '',
      findings_summary: { p0: 0, p1: 0, p2: 0 }, spec_file: file('spec.md'),
      output_file: file('output.md'), events_file: file('events.jsonl'), log_file: file('process.log'),
      images: images.map(image => registerImage(c, image).id), git_status: '', git_diff_stat: '',
      summary_preview: '', error_message: '', updated_at: now(),
    };
    state.runs[id] = run;
    return run;
  });
}

function saveRun(run) {
  update(state => {
    run.updated_at = now();
    const persisted = state.runs[run.run_id];
    // Cleanup may have removed a cancelled run while the child was exiting.
    if (!persisted) return;
    if (persisted.status === 'cancelled' || persisted.cancel_requested === true) {
      run.status = 'cancelled';
      run.finished_at = persisted.finished_at ?? run.updated_at;
      run.duration_s = run.finished_at - run.started_at;
    }
    state.runs[run.run_id] = { ...persisted, ...run };
    const c = state.conversations[run.conv_id];
    if (c) c.updated_at = run.updated_at;
  });
}

function registeredWorktree(workspace, candidate) {
  if (typeof candidate !== 'string' || !path.isAbsolute(candidate)) return null;
  const dir = candidate.trim();
  const list = probe('git', ['-C', workspace, 'worktree', 'list', '--porcelain', '-z']);
  return list.ok && list.text.split('\0\0').some(entry => entry.split('\0')[0] === 'worktree ' + dir)
    ? dir : null;
}

function telemetry(run) {
  const sessionFile = path.join(path.dirname(run.output_file), 'session_id');
  if (run.session_id) fs.writeFileSync(sessionFile, run.session_id);
  const record = { lastMessage: '', error: '' };
  record.line = (line, json) => {
    let event;
    if (json) {
      try { event = JSON.parse(line); } catch { /* Preserve non-JSON diagnostics in the raw stream. */ }
    }
    if (event?.type === 'thread.started' && event.thread_id) {
      run.session_id = event.thread_id;
      fs.writeFileSync(sessionFile, run.session_id);
      saveRun(run);
    }
    if (event?.type === 'turn.completed' && event.usage) {
      const t = run.tokens;
      t.input += event.usage.input_tokens || 0;
      t.cached += event.usage.cached_input_tokens || 0;
      t.output += event.usage.output_tokens || 0;
      t.total = t.input + t.output;
      run.usage = t.total + ' tokens (input ' + t.input + ', cached ' + t.cached + ', output ' + t.output + ')';
      saveRun(run);
    }
    if (event?.type === 'item.completed' && event.item?.type === 'agent_message') record.lastMessage = event.item.text;
    if (event?.type === 'turn.failed' || event?.type === 'error') record.error = event.error?.message || event.message;
    if (!run.worktree || run.worktree_path) return;
    const diagnostic = event ? event.message || event.item?.text : line;
    const candidate = event?.worktree_path || event?.worktree?.path || event?.item?.worktree_path
      || (typeof event?.worktree === 'string' && event.worktree)
      || (event?.type?.includes('worktree') && (event.path || event.cwd))
      || (typeof diagnostic === 'string' && diagnostic.match(
        /\bworktree(?:[ _]path)?(?:\s+created)?(?:\s+at|\s+in|\s*[:=])\s*["'\x60]?(\/[^"'\x60\r\n]+)/i
      )?.[1]);
    const worktree = registeredWorktree(run.workspace, candidate);
    if (worktree) {
      run.worktree_path = worktree;
      saveRun(run);
    }
  };
  return record;
}

// Write each chunk before parsing complete lines. A single event can span multiple reads.
function stream(child, run, opts, json, record, fail) {
  for (const channel of ['stdout', 'stderr']) {
    const stdout = channel === 'stdout';
    const source = child[channel].setEncoding('utf8');
    const target = stdout && json ? run.events_file : run.log_file;
    let pending = '';
    source.on('error', fail);
    source.on('data', chunk => {
      try {
        fs.appendFileSync(target, chunk);
        if (opts.verbose) process.stderr.write(chunk);
        if (stdout && !json) record.lastMessage += chunk;
        if (!stdout) record.tail = ((record.tail || '') + chunk).slice(-1500);
        const lines = (pending + chunk).split('\n');
        pending = lines.pop();
        for (const line of lines) record.line(line, stdout && json);
      } catch (err) { fail(err); }
    });
    source.on('end', () => {
      try { if (pending) record.line(pending, stdout && json); } catch (err) { fail(err); }
    });
  }
}

async function invoke(run, opts, flags, args, spec, record) {
  const child = spawn(codex, args, { cwd: run.workspace, stdio: 'pipe' });
  run.child_pid = child.pid ?? null;
  run.child_lstart = processStart(run.child_pid);
  let timer, failure;
  const terminate = () => {
    if (!child.pid || child.exitCode !== null || timer) return;
    child.kill('SIGTERM');
    timer = setTimeout(() => child.kill('SIGKILL'), 2000);
    timer.unref();
  };
  const cancel = () => {
    record.cancelled = true;
    terminate();
  };
  const fail = err => {
    failure ??= err;
    terminate();
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, cancel);
  child.on('error', fail);
  child.stdin.on('error', err => { if (err.code !== 'EPIPE') fail(err); });
  stream(child, run, opts, flags.json, record, fail);
  const closed = new Promise(resolve => child.once('close', resolve));
  try {
    try { saveRun(run); } catch (err) { fail(err); }
    child.stdin.end(spec);
    const code = await closed;
    if (failure) throw failure;
    return code ?? 1;
  } finally {
    clearTimeout(timer);
    for (const signal of signals) process.off(signal, cancel);
  }
}

function gitPreview(run) {
  if (run.mode === 'review') return '';
  const cwd = run.worktree_path || run.workspace;
  const read = (...args) => {
    const result = probe('git', args, cwd);
    return result.ok ? result.text : '';
  };
  run.git_status = read('status', '--short');
  run.git_diff_stat = read('diff', '--stat');
  if (!run.git_diff_stat) return '';
  return read('diff', '--no-color').split('\n').slice(0, 120).join('\n');
}

function report(run, opts, record) {
  let output = fs.readFileSync(run.output_file, 'utf8');
  if (!output && record.lastMessage) {
    output = record.lastMessage;
    fs.writeFileSync(run.output_file, output);
  }
  run.summary_preview = output.trim().slice(0, 500);
  const verdicts = /\b(APPROVE_WITH_NOTES|APPROVE|CHANGES_REQUESTED|ALIGNED|GAPS_FOUND|OVERENGINEERED_OR_DRIFTED)\b/i;
  for (const line of output.split(/\r?\n/)) {
    const clean = line.replace(/[*\x60]/g, '').trim();
    const header = clean.match(/^(?:#+\s*|[-+]\s*)?(?:CONTRACT_)?VERDICT\s*[:：]\s*([A-Z_]+)/i);
    if (!run.verdict && header) run.verdict = header[1].match(verdicts)?.[1].toUpperCase() || '';
    const finding = clean.match(/^(?:#+\s*|[-+]\s*|\d+[.)]\s*)?\[?(P[012])\b/i);
    if (finding) run.findings_summary[finding[1].toLowerCase()]++;
  }
  if (!run.verdict) run.verdict = output.match(verdicts)?.[1].toUpperCase() || '';
  if (!output.trim() && run.exit_code === 0) throw new Error('Codex returned no final report');
  if (opts.output && output) {
    fs.mkdirSync(path.dirname(opts.output), { recursive: true });
    fs.copyFileSync(run.output_file, opts.output, opts.mode === 'review' ? fs.constants.COPYFILE_EXCL : 0);
  }
  return output;
}

async function runCodex(opts) {
  if (opts.mode === 'review' && opts.output) {
    check(!fs.lstatSync(opts.output, { throwIfNoEntry: false }), 'Review output already exists: ' + opts.output);
  }
  const workspace = directory(opts.files[0]);
  const images = [...new Set(opts.image.map(imagePath))];
  const repo = probe('git', ['rev-parse', '--is-inside-work-tree'], workspace).text === 'true';
  check(!opts.worktree || repo, '--worktree requires a Git repository');
  const spec = specification(opts, workspace, repo);
  const flags = capabilities();
  check(flags.help.ok, flags.help.text);
  check(!opts.worktree || flags.worktree, 'Codex does not support --worktree');
  const run = startRun(opts, workspace, images, spec);
  console.log('Run ID: ' + run.run_id);
  let output = '', preview = '', record = {};
  try {
    const args = codexArgs(opts, flags, run, images, repo);
    record = telemetry(run);
    run.exit_code = await invoke(run, opts, flags, args, spec, record);
    if (run.exit_code) run.error_message = record.error || record.tail?.trim() || 'Codex exited with code ' + run.exit_code;
    output = report(run, opts, record);
  } catch (err) {
    run.exit_code = err.code === 'EEXIST' ? 2 : 1;
    run.error_message = err.message;
  }
  if (repo) preview = gitPreview(run);
  if (record.cancelled) {
    run.exit_code = 130;
    run.error_message = 'Cancelled by signal';
  }
  run.status = record.cancelled ? 'cancelled' : run.exit_code ? 'error' : 'done';
  run.finished_at = now();
  run.duration_s = run.finished_at - run.started_at;
  saveRun(run);
  console.log('Session ID: ' + (run.session_id || '-'));
  console.log('Telemetry: ' + run.status + ' | ' + run.duration_s + 's | ' + (run.usage || 'usage unavailable'));
  console.log('=== Astra Final Summary ===\n' + output.trim());
  if (run.git_status || run.git_diff_stat) {
    console.log(['=== Git Preview ===', run.git_status, run.git_diff_stat, preview].filter(Boolean).join('\n'));
  }
  if (run.error_message) console.error(run.error_message);
  return run.exit_code;
}

try {
  const opts = parse(process.argv.slice(2));
  if (modes.includes(opts.mode)) process.exitCode = await runCodex(opts);
  else if (opts.mode === 'doctor') process.exitCode = doctor();
  else if (opts.mode === 'show-config') showConfig();
  else if (opts.mode === 'cleanup-worktree') cleanup(opts);
  else metadata(opts);
} catch (err) {
  console.error('Astra: ' + err.message);
  process.exitCode = err.exitCode || 1;
}

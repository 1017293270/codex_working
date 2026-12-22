import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const runner = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/run-astra.mjs');
const conv = ['--conv-id', 'conv-example'];
const read = file => fs.readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const mock = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const a = process.argv.slice(2);
const env = process.env;
if (a[0] === '--version') { console.log('codex-cli test'); process.exit(0); }
if (a[0] === 'login') {
  console.error('WARNING: PATH aliases unavailable\nLogged in using mock');
  process.exit(Number(env.LOGIN_ERROR || 0));
}
if (a[0] !== 'exec') process.exit(99);
if (a[1] === '--help') {
  console.log(env.FLAGS ?? '--json --worktree --ignore-user-config --approve-for-me');
  process.exit(0);
}
const spec = fs.readFileSync(0, 'utf8');
const output = a[a.indexOf('-o') + 1];
fs.writeFileSync(env.TRACE, JSON.stringify({ args: a, spec, cwd: process.cwd() }));
process.on('SIGTERM', () => {
  fs.writeFileSync(env.TRACE + '.signal', 'SIGTERM');
  process.exit(0);
});
process.stderr.write('progress\n');
const message = env.REPORT || 'APPROVE_WITH_NOTES\n[P0] first\n[P1] a\n[P1] b\n[P2] c';
if (!a.includes('--json')) { console.log(message); process.exit(0); }
const event = obj => process.stdout.write(JSON.stringify(obj) + '\n');
if (env.WT_LOG) process.stderr.write('Created worktree at "' + env.WT_LOG + '"\n');
if (env.WT_EVENT) event({ type: 'worktree.created', worktree_path: env.WT_EVENT });
if (env.WT_MESSAGE) event({ type: 'notice', message: 'Worktree path: ' + env.WT_MESSAGE });
process.stdout.write('{"type":"thread.star');
setTimeout(function start() {
  if (env.START_GATE && !fs.existsSync(env.START_GATE)) return setTimeout(start, 15);
  process.stdout.write('ted","thread_id":"thread-123"}\n');
  if (env.LIVE_USAGE) event({ type: 'turn.completed', usage: { input_tokens: 8, cached_input_tokens: 3, output_tokens: 2 } });
  const finish = () => {
    if (env.GATE && !fs.existsSync(env.GATE)) return setTimeout(finish, 15);
    if (env.FAIL) {
      event({ type: 'turn.failed', error: { message: 'mock failure' } });
      process.exitCode = 7;
      return;
    }
    event({ type: 'turn.completed', usage: { input_tokens: 15, cached_input_tokens: 4, output_tokens: 3 } });
    event({ type: 'item.completed', item: { type: 'agent_message', text: message } });
    if (!env.NO_FILE) fs.writeFileSync(output, message);
    process.exitCode = Number(env.REPORT_EXIT || 0);
    process.stdout.write(JSON.stringify({ type: 'turn.completed',
      usage: { input_tokens: 9, cached_input_tokens: 2, output_tokens: 2 } }));
  };
  finish();
}, 20);
`;

function fixture(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'astra-test-')));
  const workspace = path.join(tmp, 'my project');
  const state = path.join(tmp, 'state');
  const stateFile = path.join(state, 'workbench-state.json');
  const binary = path.join(tmp, 'mock-codex.cjs');
  const env = {
    PATH: process.env.PATH, HOME: tmp, CODEX_HOME: path.join(tmp, '.codex'),
    ASTRA_CODEX_BIN: binary, ASTRA_STATE_DIR: state, TRACE: path.join(tmp, 'trace'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  };
  for (const dir of [workspace, state, env.CODEX_HOME]) fs.mkdirSync(dir);
  fs.writeFileSync(binary, mock, { mode: 0o755 });
  const children = new Set();
  t.after(async () => {
    for (const child of children) child.kill('SIGTERM');
    await Promise.all([...children].map(c => c.done));
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const options = { env, cwd: tmp, encoding: 'utf8', timeout: 12_000 };
  function cli(args, code = 0) {
    const res = spawnSync(process.execPath, [runner, ...args], options);
    assert.ifError(res.error);
    assert.equal(res.status, code, res.stderr + res.stdout);
    return res;
  }
  function launch(args) {
    const child = spawn(process.execPath, [runner, ...args], options);
    children.add(child);
    let stderr = '', stdout = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.done = new Promise(resolve => child.on('close', code => {
      children.delete(child);
      resolve({ code, stderr, stdout });
    }));
    return child;
  }
  const gitOptions = { ...options, cwd: workspace, stdio: 'pipe' };
  const git = (...args) => execFileSync('git', args, gitOptions).trim();
  function repo() {
    git('init', '-q', '-b', 'main');
    // Load a fixed one-file history in the disposable repository.
    execFileSync('git', ['fast-import', '--quiet'], { ...gitOptions,
      input: 'commit refs/heads/main\ncommitter Test <test@example.org> 1700000000 +0000\ndata 4\ninit\nM 100644 inline file.txt\ndata 4\nold\n\ndone\n' });
    git('restore', '--source=HEAD', '--staged', '--worktree', '.');
  }
  const data = () => json(stateFile);
  const runs = () => Object.values(data().runs);
  const last = () => runs().at(-1);
  const conversation = () => data().conversations['conv-example'];
  const trace = () => json(env.TRACE);
  const run = ['execute', workspace, '--prompt', 'hello', ...conv];
  return { tmp, workspace, env, stateFile, cli, launch, git, repo, data, runs, last, conversation, trace, run };
}

async function until(predicate) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(20);
  }
  assert.fail('Timed out waiting for live runner state');
}

test('turn.completed persists token usage while the child is still running', async t => {
  const f = fixture(t);
  f.env.LIVE_USAGE = '1';
  f.env.GATE = path.join(f.tmp, 'release');
  const child = f.launch(f.run);
  await until(() => fs.existsSync(f.stateFile) && f.last()?.tokens.total === 10);
  const live = f.last();
  assert.equal(live.status, 'running');
  assert.equal(live.finished_at, null);
  assert.deepEqual(live.tokens, { input: 8, cached: 3, output: 2, total: 10 });
  assert.match(live.usage, /^10 tokens/);
  fs.writeFileSync(f.env.GATE, '');
  const result = await child.done;
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.last().tokens.total, 39);
});

test('streams events, session and stderr before completion, then publishes report and telemetry', async t => {
  const f = fixture(t);
  const spec = path.join(f.tmp, 'spec.md');
  fs.writeFileSync(spec, '实现需求');
  const output = path.join(f.tmp, 'reports', 'result.md');
  f.env.GATE = path.join(f.tmp, 'release');
  const child = f.launch(['execute', f.workspace, spec, ...conv, '--role', 'lane', '--label', '第一路',
    '--tier', 'T3', '--prompt', 'extra', '--output', output, '--verbose']);
  await until(() => fs.existsSync(f.stateFile) && f.last()?.session_id === 'thread-123');
  const live = f.last();
  assert.equal(live.status, 'running');
  assert.equal(live.runner_pid, child.pid);
  assert.ok(live.child_pid > 0);
  for (const role of ['runner', 'child']) {
    const ps = spawnSync('ps', ['-p', String(live[role + '_pid']), '-o', 'lstart='],
      { env: f.env, encoding: 'utf8' });
    assert.equal(live[role + '_lstart'], ps.status === 0 ? ps.stdout.trim() : '');
  }
  assert.equal(live.finished_at, null);
  assert.equal(live.exit_code, null);
  assert.equal(live.duration_s, null);
  assert.match(live.run_id, /^run-\d+-[a-f0-9]+$/);
  const dir = path.join(f.env.ASTRA_STATE_DIR, 'runs', live.run_id);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['events.jsonl', 'output.md', 'process.log', 'session_id', 'spec.md']);
  assert.equal(read(path.join(dir, 'session_id')), live.session_id);
  assert.match(read(live.log_file), /progress/);
  assert.equal(json(live.events_file).thread_id, live.session_id);
  assert.equal(read(live.spec_file), '实现需求\n\nextra');
  const { args, spec: stdin, cwd } = f.trace();
  assert.equal(stdin, read(live.spec_file));
  assert.equal(cwd, f.workspace);
  for (const flag of ['--ignore-user-config', '--approve-for-me', '--json', '--skip-git-repo-check',
    'gpt-6.3-astra', 'model_reasoning_effort=high', live.output_file]) assert.ok(args.includes(flag), flag);
  assert.equal(args.at(-1), '-');
  fs.writeFileSync(f.env.GATE, '');
  const result = await child.done;
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /thread.started/);
  for (const text of ['Run ID:', 'Session ID: thread-123', 'Telemetry:', '=== Astra Final Summary ===']) {
    assert.ok(result.stdout.includes(text));
  }
  const r = f.last();
  assert.deepEqual(r.tokens, { input: 24, cached: 6, output: 5, total: 29 });
  assert.match(r.usage, /29/);
  assert.deepEqual(r.findings_summary, { p0: 1, p1: 2, p2: 1 });
  assert.equal(r.verdict, 'APPROVE_WITH_NOTES');
  assert.equal(r.status, 'done');
  assert.equal(r.exit_code, 0);
  assert.equal(r.label, '第一路');
  assert.equal(r.task_tier, 'T3');
  assert.equal(r.project_name, 'my project');
  assert.ok(r.finished_at >= r.started_at && r.duration_s >= 0);
  assert.equal(read(output), read(r.output_file));
  assert.equal(read(output), r.summary_preview);
  assert.equal(f.data().version, 1);
  assert.equal(f.data().active_conv_id, 'conv-example');
  assert.ok(f.data().revision >= 4);
});

test('runner and child identities use trimmed ps lstart output for their respective PIDs', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.tmp, 'ps'), `#!/bin/sh
[ "$1" = "-p" ] && [ "$3" = "-o" ] && [ "$4" = "lstart=" ] || exit 1
echo "  start for $2  "
`, { mode: 0o755 });
  f.env.PATH = f.tmp + path.delimiter + f.env.PATH;
  f.cli(f.run);
  const r = f.last();
  assert.equal(r.runner_lstart, 'start for ' + r.runner_pid);
  assert.equal(r.child_lstart, 'start for ' + r.child_pid);
});

test('phase, notes and realpath-deduplicated attachments persist across all modes', t => {
  const f = fixture(t);
  f.cli(['set-phase', ...conv, '--phase', 'visual', '--workspace', f.workspace, '--tier', 'T1', '--title', 'UI']);
  assert.equal(f.conversation().phase, 'visual');
  const first = path.join(f.tmp, 'one.png'), second = path.join(f.tmp, 'two.png');
  const alias = first + '.link';
  fs.writeFileSync(first, 'one');
  fs.writeFileSync(second, 'two');
  fs.symlinkSync(first, alias);
  const added = JSON.parse(f.cli(['add-image', ...conv, '--path', first, '--label', '参考']).stdout);
  assert.match(added.id, /^img-[0-9a-f]+$/);
  f.cli(['add-image', ...conv, '--path', alias]);
  f.cli(['add-note', ...conv, '--status', 'accepted', '--summary', 'ok']);
  for (const mode of ['execute', 'review', 'resume', 'fork']) {
    const session = ['resume', 'fork'].includes(mode) ? ['--session', 'original'] : [];
    f.cli([mode, f.workspace, ...conv, ...session, '--prompt', 'test', '--image', alias, first, '--image', second]);
    const r = f.last(), c = f.conversation(), { args } = f.trace();
    assert.equal(c.images.length, 2);
    assert.equal(c.images[0].label, '参考');
    assert.deepEqual(r.images, c.images.map(img => img.id));
    assert.equal(args.filter(s => s === '--image').length, 2);
    assert.ok(args.includes(first) && args.includes(second));
    assert.equal(r.session_id, 'thread-123');
    if (session.length) assert.deepEqual(args.slice(-3), [mode, 'original', '-']);
    assert.equal(r.task_tier, 'T1');
    assert.equal(r.mode, mode);
  }
  assert.equal(f.conversation().title, 'UI');
  assert.equal(f.conversation().arbitration[0].summary, 'ok');
  assert.match(f.conversation().arbitration[0].id, /^arb-[0-9a-f]+$/);
  assert.equal(f.runs().length, 4);
});

test('review validates the base and keeps the sandbox read-only even with automatic approvals available', t => {
  const f = fixture(t);
  f.repo();
  fs.writeFileSync(path.join(f.workspace, 'file.txt'), 'change\n');
  const output = path.join(f.tmp, 'review.md');
  const review = ['review', f.workspace, ...conv, '--adversarial', '--output', output, '--prompt', 'inspect'];
  f.cli([...review, '--base', 'missing'], 2);
  assert.ok(!fs.existsSync(f.env.TRACE));
  f.env.REPORT = 'CHANGES_REQUESTED\n[P1] fix';
  f.cli([...review, '--base', 'main']);
  const { args, spec } = f.trace();
  assert.equal(args[args.indexOf('-s') + 1], 'read-only');
  assert.ok(!args.includes('--full-auto') && !args.includes('--approve-for-me'));
  assert.match(spec, /independent principal reliability & correctness auditor[\s\S]+main[\s\S]+file.txt[\s\S]+inspect/);
  assert.match(spec, /concurrency\/locking defects, boundary validation gaps, and silent failure modes/);
  assert.equal(f.last().adversarial, true);
  assert.equal(f.last().verdict, 'CHANGES_REQUESTED');
  assert.equal(f.last().git_diff_stat, '');
  assert.equal(f.last().git_status, '');
  assert.equal(read(output), f.env.REPORT);
  fs.writeFileSync(output, 'keep');
  f.env.ASTRA_CODEX_BIN = '/no/binary';
  assert.match(f.cli(review, 2).stderr, /already exists/);
  assert.equal(read(output), 'keep');
  assert.equal(f.runs().length, 1);
});

test('explicit verdict headers override prose and only finding headings or bullets count', t => {
  const f = fixture(t);
  f.env.REPORT = [
    'Earlier APPROVE was superseded. References to [P0] and [P2] are context.',
    '## **CONTRACT_VERDICT:** `gaps_found`',
    '# [P0] issue mentioning [P0] again',
    '- **[P1]** validation',
    '2) P1: retry',
    '* [P2] UX',
    '+ `[p2]` docs',
    'See also [P1] above.',
    '[P10] out of range',
  ].join('\r\n');
  f.cli(['review', f.workspace, ...conv]);
  assert.equal(f.last().verdict, 'GAPS_FOUND');
  assert.deepEqual(f.last().findings_summary, { p0: 1, p1: 2, p2: 2 });
  f.env.REPORT = 'The previous VERDICT: APPROVE is obsolete.\nVERDICT: CHANGES_REQUESTED\n[P1] fix';
  f.cli(f.run);
  assert.equal(f.last().verdict, 'CHANGES_REQUESTED');
  assert.deepEqual(f.last().findings_summary, { p0: 0, p1: 1, p2: 0 });
});

test('a competing review output created after launch is never overwritten', async t => {
  const f = fixture(t);
  f.env.GATE = path.join(f.tmp, 'release');
  const output = path.join(f.tmp, 'review.md');
  const worker = f.launch(['review', f.workspace, ...conv, '--output', output]);
  await until(() => fs.existsSync(f.env.TRACE));
  fs.writeFileSync(output, 'competing writer');
  fs.writeFileSync(f.env.GATE, '');
  assert.equal((await worker.done).code, 2);
  assert.equal(read(output), 'competing writer');
  assert.equal(f.last().status, 'error');
  assert.match(read(f.last().output_file), /APPROVE_WITH_NOTES/);
});

test('show-config needs no arguments and leaves a missing state directory untouched', t => {
  const f = fixture(t);
  f.env.ASTRA_STATE_DIR = path.join(f.tmp, 'missing');
  const defaults = {
    ok: true, model: 'gpt-6.3-astra', service_tier: 'default',
    efforts: { execute: 'high', review: 'high', plan: 'high', resume: 'high', debug: 'high' },
    models_by_category: {}, mobile_url: '', mobile_bridge_alive: false,
  };
  const { stdout, stderr } = f.cli(['show-config']);
  assert.equal(stdout, JSON.stringify(defaults) + '\n');
  assert.equal(stderr, '');
  for (const args of [conv, ['--model', 'x'], [f.workspace]]) f.cli(['show-config', ...args], 2);
  assert.equal(fs.existsSync(f.env.ASTRA_STATE_DIR), false);
  assert.equal(fs.existsSync(f.env.TRACE), false);
});

test('show-config reads saved settings without acquiring a lock or changing state', t => {
  const f = fixture(t);
  const settings = { model: 'global-v2', service_tier: 'priority',
    efforts: { plan: 'low', debug: 'ultra', review: 'unknown', extra: 'max' },
    models_by_category: { execute: 'worker', plan: 'planner', review: 'bad/model', other: 'ignored' } };
  const state = JSON.stringify({ version: 1, revision: 8, settings, runs: {}, conversations: {} });
  const owner = JSON.stringify({ pid: process.pid, token: 'writer' });
  fs.writeFileSync(f.stateFile, state);
  fs.writeFileSync(f.stateFile + '.lock', owner);
  assert.deepEqual(JSON.parse(f.cli(['show-config']).stdout), {
    ok: true, model: 'global-v2', service_tier: 'priority',
    efforts: { execute: 'high', review: 'high', plan: 'low', resume: 'high', debug: 'ultra' },
    models_by_category: { execute: 'worker', plan: 'planner' }, mobile_url: '', mobile_bridge_alive: false,
  });
  assert.equal(read(f.stateFile), state);
  assert.equal(read(f.stateFile + '.lock'), owner);
});

test('show-config reports only a valid localhost URL with a live bridge PID', t => {
  const f = fixture(t);
  const file = path.join(f.env.ASTRA_STATE_DIR, 'mobile-bridge.json');
  const bridge = { url: 'http://localhost:18790', port: 18790, pid: process.pid, updated_at: 123 };
  function checkBridge(record, alive) {
    const raw = typeof record === 'string' ? record : JSON.stringify(record);
    fs.writeFileSync(file, raw);
    const config = JSON.parse(f.cli(['show-config']).stdout);
    assert.equal(config.mobile_bridge_alive, alive);
    assert.equal(config.mobile_url, alive ? bridge.url : '');
    assert.equal(read(file), raw);
  }
  checkBridge(bridge, true);
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  assert.throws(() => process.kill(dead, 0), { code: 'ESRCH' });
  for (const pid of [dead, 1, -1, 1.5, String(process.pid)]) checkBridge({ ...bridge, pid }, false);
  checkBridge('{bad', false);
  checkBridge({ ...bridge, url: 'https://evil.example' }, false);
  checkBridge({ ...bridge, port: 18791 }, false);
  const hook = `process.kill = (pid, signal) => {
    if (pid !== ${process.pid} || signal !== 0) throw new Error('unexpected PID probe');
    throw Object.assign(new Error('denied'), { code: 'EPERM' });
  };`;
  f.env.NODE_OPTIONS = '--import=data:text/javascript,' + encodeURIComponent(hook);
  checkBridge(bridge, true);
  assert.deepEqual(fs.readdirSync(f.env.ASTRA_STATE_DIR), ['mobile-bridge.json']);
});

test('set-model supplies the default model to all four modes across state updates', t => {
  const f = fixture(t);
  const model = 'Astra_test-2.1';
  const result = f.cli(['set-model', '--model', model]);
  assert.deepEqual(JSON.parse(result.stdout), { ok: true, model });
  assert.deepEqual(f.data().conversations, {});
  f.cli(['set-phase', ...conv, '--phase', 'plan']);
  for (const mode of ['execute', 'review', 'resume', 'fork']) {
    const session = ['resume', 'fork'].includes(mode) ? ['--session', 'original'] : [];
    f.cli([mode, f.workspace, ...conv, ...session, '--prompt', 'test']);
    const { args } = f.trace();
    assert.equal(args[args.indexOf('-m') + 1], model);
    assert.equal(f.last().model, model);
    assert.deepEqual(f.data().settings, { model });
  }
});

test('explicit model overrides the saved selection once and invalid selections leave state unchanged', t => {
  const f = fixture(t);
  f.cli(['set-model', '--model', 'saved']);
  f.cli([...f.run, '--model', 'one-off']);
  const { args } = f.trace();
  assert.equal(args[args.indexOf('-m') + 1], 'one-off');
  assert.equal(f.last().model, 'one-off');
  assert.equal(f.data().settings.model, 'saved');
  const before = read(f.stateFile);
  for (const slug of ['bad/name', 'two words', 'a'.repeat(81), '']) {
    const result = f.cli(['set-model', '--model', slug], 2);
    assert.match(result.stderr, /--model/);
    assert.equal(read(f.stateFile), before);
  }
});

test('set-model edits and resets one category without changing other settings or the global response', t => {
  const f = fixture(t);
  const set = (...args) => JSON.parse(f.cli(['set-model', ...args]).stdout);
  const plan = ['--category', 'plan'];
  assert.deepEqual(set(...plan, '--model', 'planner'), { ok: true, category: 'plan', model: 'planner',
    models_by_category: { plan: 'planner' } });
  assert.deepEqual(set('--model', 'global'), { ok: true, model: 'global' });
  f.cli(['set-effort', ...plan, '--effort', 'max']);
  assert.deepEqual(set('--model', 'Debug_2.1', '--category', 'debug'), {
    ok: true, category: 'debug', model: 'Debug_2.1', models_by_category: { plan: 'planner', debug: 'Debug_2.1' },
  });
  const before = read(f.stateFile);
  for (const args of [
    ['--reset'], ['--reset', '--model', 'bad'], [...plan, '--model', 'bad', '--reset'], plan,
    [...plan, '--model', 'bad/model'], [...plan, '--model', 'a'.repeat(81)],
    ['--category', 'constructor', '--reset'], ['--category', 'unknown', '--model', 'x'],
    [...plan, '--category', 'resume', '--reset'],
  ]) f.cli(['set-model', ...args], 2);
  assert.equal(read(f.stateFile), before);
  assert.deepEqual(set(...plan, '--reset'), { ok: true, category: 'plan', reset: true,
    models_by_category: { debug: 'Debug_2.1' } });
  assert.deepEqual(f.data().settings.models_by_category, { debug: 'Debug_2.1' });
  assert.deepEqual(set('--reset', '--category', 'debug'), { ok: true, category: 'debug', reset: true,
    models_by_category: {} });
  assert.deepEqual(f.data().settings, { model: 'global', efforts: { plan: 'max' } });
  assert.deepEqual(f.data().conversations, {});
  assert.equal(f.data().version, 1);
});

test('runs prefer CLI, role category, global then default model and adapt effort to the winner', t => {
  const f = fixture(t);
  function checkModel(model, effort, ...flags) {
    const result = f.cli([...f.run, '--role', 'plan-defensive', ...flags]);
    const { args } = f.trace();
    assert.equal(args[args.indexOf('-m') + 1], model);
    assert.equal(f.last().model, model);
    assert.equal(f.last().effort, effort);
    assert.ok(args.includes('model_reasoning_effort=' + effort));
    return result;
  }
  checkModel('gpt-6.3-astra', 'high');
  f.cli(['set-model', '--model', 'global']);
  f.cli(['set-effort', '--category', 'plan', '--effort', 'ultra']);
  f.cli(['set-model', '--category', 'execute', '--model', 'executor']);
  fs.writeFileSync(path.join(f.env.CODEX_HOME, 'models_cache.json'), JSON.stringify({ models: [
    { slug: 'global', supported_reasoning_levels: ['max'] },
    { slug: 'planner', supported_reasoning_levels: ['low', 'xhigh'] },
    { slug: 'one-off', supported_reasoning_levels: ['ultra'] },
  ] }));
  checkModel('global', 'max');
  f.cli(['set-model', '--category', 'plan', '--model', 'planner']);
  const saved = f.data().settings;
  checkModel('one-off', 'ultra', '--model', 'one-off');
  assert.match(checkModel('planner', 'xhigh').stderr, /planner.*ultra.*xhigh/);
  checkModel('planner', 'ultra', '--effort', 'ultra');
  assert.deepEqual(f.data().settings, saved);
  f.cli(['set-model', '--category', 'plan', '--reset']);
  checkModel('global', 'max');
  const state = f.data();
  for (const invalid of ['bad/slug', ' padded ', ['planner'], 'x'.repeat(81)]) {
    state.settings.models_by_category.plan = invalid;
    fs.writeFileSync(f.stateFile, JSON.stringify(state));
    checkModel('global', 'max');
  }
});

test('set-service-tier persists a global default and run flags override it for one invocation', t => {
  const f = fixture(t);
  const set = tier => JSON.parse(f.cli(['set-service-tier', '--service-tier', tier]).stdout);
  for (const args of [[], ['--service-tier', 'fast'], ['--service-tier', 'priority', ...conv],
    ['--service-tier', 'default', '--service-tier', 'priority']]) f.cli(['set-service-tier', ...args], 2);
  assert.deepEqual(fs.readdirSync(f.env.ASTRA_STATE_DIR), []);
  assert.deepEqual(set('priority'), { ok: true, service_tier: 'priority' });
  assert.deepEqual(f.data().conversations, {});
  f.cli(['set-model', '--model', 'saved']);
  function checkTier(tier, ...flags) {
    f.cli([...f.run, ...flags]);
    assert.equal(f.last().service_tier, tier);
    assert.equal(f.trace().args.includes('service_tier=priority'), tier === 'priority');
  }
  checkTier('default', '--service-tier', 'default');
  checkTier('priority');
  assert.deepEqual(set('default'), { ok: true, service_tier: 'default' });
  checkTier('priority', '--service-tier', 'priority');
  checkTier('default');
  assert.deepEqual(f.data().settings, { model: 'saved', service_tier: 'default' });
  const state = f.data();
  state.settings.service_tier = 'unknown';
  fs.writeFileSync(f.stateFile, JSON.stringify(state));
  checkTier('default');
});

test('set-effort persists sparse overrides, updates one category and resets without losing settings', t => {
  const f = fixture(t);
  const defaults = { execute: 'high', review: 'high', plan: 'high', resume: 'high', debug: 'high' };
  const set = (category, effort) => JSON.parse(f.cli(['set-effort', '--category', category, '--effort', effort]).stdout);
  assert.deepEqual(set('plan', 'low'), { ok: true, category: 'plan', effort: 'low', efforts: { ...defaults, plan: 'low' } });
  assert.equal(f.data().version, 1);
  assert.deepEqual(f.data().conversations, {});
  f.cli(['set-model', '--model', 'saved']);
  const state = f.data();
  state.settings.extra = 'keep';
  fs.writeFileSync(f.stateFile, JSON.stringify(state));
  set('review', 'medium');
  assert.deepEqual(set('plan', 'ultra'), { ok: true, category: 'plan', effort: 'ultra',
    efforts: { ...defaults, plan: 'ultra', review: 'medium' } });
  assert.deepEqual(f.data().settings, { model: 'saved', extra: 'keep', efforts: { plan: 'ultra', review: 'medium' } });
  assert.deepEqual(JSON.parse(f.cli(['set-effort', '--reset']).stdout), { ok: true, reset: true, efforts: defaults });
  assert.deepEqual(f.data().settings, { model: 'saved', extra: 'keep' });
  assert.equal(f.data().revision, state.revision + 3);
});

test('set-effort rejects incomplete, conflicting and unknown options before writing', t => {
  const f = fixture(t);
  f.cli(['set-model', '--model', 'saved']);
  const before = read(f.stateFile);
  const pair = ['--category', 'execute', '--effort', 'high'];
  for (const args of [
    [], ['--category', 'plan'], ['--effort', 'low'], ['--reset', '--category', 'debug'],
    ['--reset', '--effort', 'medium'], ['--reset', ...pair], ['--reset', ...conv], [...pair, f.workspace],
    ['--category', '__proto__', '--effort', 'high'], ['--category', 'execute', '--effort', 'invalid'],
    [...pair, '--category', 'review'], ['--reset', '--model', 'x'],
  ]) f.cli(['set-effort', ...args], 2);
  assert.equal(read(f.stateFile), before);
  assert.deepEqual(fs.readdirSync(f.env.ASTRA_STATE_DIR), ['workbench-state.json']);
});

test('roles select the saved effort for every category and override mode defaults', t => {
  const f = fixture(t);
  const efforts = { execute: 'low', review: 'medium', plan: 'xhigh', resume: 'max', debug: 'ultra' };
  for (const [category, effort] of Object.entries(efforts)) {
    f.cli(['set-effort', '--category', category, '--effort', effort]);
  }
  for (const [mode, role, category] of [
    ['execute', 'execute', 'execute'], ['execute', 'lane', 'execute'], ['execute', 'integrator', 'execute'],
    ['execute', 'review-redteam', 'review'], ['execute', 'review-contract', 'review'], ['review', null, 'review'],
    ['execute', 'plan', 'plan'], ['execute', 'plan-minimal', 'plan'], ['execute', 'plan-defensive', 'plan'],
    ['resume', null, 'resume'], ['fork', null, 'resume'], ['execute', 'resume', 'resume'],
    ['execute', 'bug-forensics', 'debug'], ['review', 'lane', 'execute'], ['fork', 'plan', 'plan'],
  ]) {
    const session = ['resume', 'fork'].includes(mode) ? ['--session', 'original'] : [];
    f.cli([mode, f.workspace, ...conv, '--prompt', 'test', ...session, ...(role ? ['--role', role] : [])]);
    assert.equal(f.last().effort, efforts[category], role || mode);
    assert.ok(f.trace().args.includes('model_reasoning_effort=' + efforts[category]));
  }
  assert.deepEqual(f.data().settings, { efforts });
});

test('only inherited efforts adapt to the target model and explicit overrides are one-off', t => {
  const f = fixture(t);
  f.cli(['set-model', '--model', 'saved']);
  f.cli(['set-effort', '--category', 'execute', '--effort', 'ultra']);
  const settings = f.data().settings;
  const cache = path.join(f.env.CODEX_HOME, 'models_cache.json');
  fs.writeFileSync(cache, JSON.stringify({ models: [
    { slug: 'saved', supported_reasoning_levels: [{ effort: 'max' }, { effort: 'medium' }] },
    { slug: 'limited', supported_reasoning_levels: [{ effort: 'xhigh' }, { effort: 'low' }] },
    { slug: 'full', supported_reasoning_levels: [{ effort: 'ultra' }] },
  ] }));
  const adjusted = f.cli(f.run);
  assert.match(adjusted.stderr, /saved.*ultra.*max/);
  assert.equal(f.last().effort, 'max');
  assert.ok(f.trace().args.includes('model_reasoning_effort=max'));
  f.cli([...f.run, '--model', 'limited']);
  assert.equal(f.last().effort, 'xhigh');
  for (const effort of ['low', 'ultra']) {
    const result = f.cli([...f.run, '--effort', effort]);
    assert.doesNotMatch(result.stderr, /does not support/);
    assert.equal(f.last().effort, effort);
    assert.ok(f.trace().args.includes('model_reasoning_effort=' + effort));
  }
  for (const model of ['full', 'unknown']) {
    f.cli([...f.run, '--model', model]);
    assert.equal(f.last().effort, 'ultra');
  }
  assert.deepEqual(f.data().settings, settings);
  f.cli(['set-effort', '--category', 'execute', '--effort', 'low']);
  f.cli(f.run);
  assert.equal(f.last().effort, 'medium');
  assert.equal(f.data().settings.efforts.execute, 'low');
});

test('missing or malformed model data leaves inherited effort intact and invalid overrides default to high', t => {
  const f = fixture(t);
  const cache = path.join(f.env.CODEX_HOME, 'models_cache.json');
  f.cli(['set-effort', '--category', 'execute', '--effort', 'ultra']);
  for (const data of [null, '{', '{"models":{}}', '{"models":[{"slug":"gpt-6.3-astra","supported_reasoning_levels":[]}]}']) {
    if (data) fs.writeFileSync(cache, data);
    f.cli(f.run);
    assert.equal(f.last().effort, 'ultra');
  }
  fs.writeFileSync(cache, JSON.stringify({ models: [
    { slug: 'gpt-6.3-astra', supported_reasoning_levels: [{ effort: 'low' }] },
  ] }));
  const state = f.data();
  state.settings.efforts.execute = 'invalid';
  fs.writeFileSync(f.stateFile, JSON.stringify(state));
  f.cli(f.run);
  assert.equal(f.last().effort, 'high');
  assert.deepEqual(f.data().settings, state.settings);
  f.cli(['set-effort', '--reset']);
  f.cli(f.run);
  assert.equal(f.last().effort, 'high');
});

test('config isolation preserves custom providers and proxy preference, supports older CLIs', t => {
  const f = fixture(t);
  const config = path.join(f.env.CODEX_HOME, 'config.toml');
  fs.writeFileSync(config, "model_provider = 'openai'\nmodel_reasoning_effort = 'max'\n[features]\nrespect_system_proxy = true\n");
  f.cli([...f.run, '--effort', 'max', '--model', 'custom', '--service-tier', 'priority']);
  const { args } = f.trace();
  for (const flag of ['features.respect_system_proxy=true', '--ignore-user-config',
    'model_reasoning_effort=max', 'service_tier=priority', 'custom']) assert.ok(args.includes(flag), flag);
  f.cli([...f.run, '--no-isolate']);
  assert.ok(!f.trace().args.includes('--ignore-user-config'));
  fs.writeFileSync(config, 'model_provider = "other" # keep settings\n');
  f.env.NO_FILE = '1';
  f.env.REPORT = 'ALIGNED';
  f.cli(f.run);
  assert.ok(!f.trace().args.includes('--ignore-user-config'));
  assert.equal(f.last().effort, 'high');
  assert.equal(read(f.last().output_file), 'ALIGNED');
  f.env.FLAGS = '--legacy';
  f.env.REPORT = 'GAPS_FOUND';
  f.cli(f.run);
  assert.ok(f.trace().args.includes('--full-auto'));
  assert.ok(!f.trace().args.includes('--json'));
  assert.equal(f.last().verdict, 'GAPS_FOUND');
  assert.equal(read(f.last().events_file), '');
  f.cli(['review', f.workspace, ...conv]);
  assert.ok(f.trace().args.includes('read-only') && !f.trace().args.includes('--full-auto'));
});

test('worktrees require execute, a repository and CLI support, and capture paths from either stream', t => {
  const f = fixture(t);
  for (const mode of ['review', 'resume', 'fork']) {
    f.cli([mode, f.workspace, ...conv, '--worktree'], 2);
  }
  const args = [...f.run, '--worktree'];
  assert.match(f.cli(args, 2).stderr, /Git/);
  f.repo();
  f.env.FLAGS = '--json';
  assert.match(f.cli(args, 2).stderr, /support/);
  assert.ok(!fs.existsSync(f.env.TRACE));
  f.env.FLAGS += ' --worktree';
  f.env.WT_LOG = f.workspace;
  f.env.REPORT = 'OVERENGINEERED_OR_DRIFTED';
  fs.writeFileSync(path.join(f.workspace, 'file.txt'), 'added\n'.repeat(180));
  const result = f.cli(args);
  assert.ok(f.trace().args.includes('--worktree'));
  assert.equal(f.last().worktree_path, f.workspace);
  assert.equal(f.last().verdict, f.env.REPORT);
  assert.match(f.last().git_status, /file.txt/);
  assert.match(f.last().git_diff_stat, /file.txt/);
  assert.match(result.stdout, /diff --git/);
  assert.equal(result.stdout.trim().split('diff --git').at(-1).split('\n').length, 120);
  delete f.env.WT_LOG;
  f.env.WT_EVENT = path.join(f.tmp, 'other tree');
  f.git('worktree', 'add', '--quiet', '--detach', f.env.WT_EVENT, 'HEAD');
  f.cli(args);
  assert.equal(f.last().worktree_path, f.env.WT_EVENT);
  delete f.env.WT_EVENT;
  f.env.WT_MESSAGE = f.workspace;
  f.cli(args);
  assert.equal(f.last().worktree_path, f.workspace);
});

test('worktree paths from text, stderr and structured events must belong to this repository', t => {
  const f = fixture(t);
  f.repo();
  const other = path.join(f.tmp, 'unrelated');
  f.git('init', '-q', other);
  f.env.WT_LOG = other;
  f.env.WT_EVENT = path.join(f.workspace, 'subdirectory');
  fs.mkdirSync(f.env.WT_EVENT);
  f.env.WT_MESSAGE = other;
  f.env.REPORT = 'Worktree path: ' + other;
  f.cli([...f.run, '--worktree']);
  assert.equal(f.last().worktree_path, null);
  f.env.WT_MESSAGE = path.join(f.tmp, 'valid tree');
  f.git('worktree', 'add', '--quiet', '--detach', f.env.WT_MESSAGE, 'HEAD');
  f.cli([...f.run, '--worktree']);
  assert.equal(f.last().worktree_path, f.env.WT_MESSAGE);
});

test('cleanup protects the main checkout, dirty worktrees and branches unless explicitly requested', t => {
  const f = fixture(t);
  f.repo();
  const dir = path.join(f.tmp, 'linked tree');
  const cleanup = ['cleanup-worktree', dir];
  f.cli(['cleanup-worktree', f.workspace, '--force'], 2);
  f.git('worktree', 'add', '--quiet', '-b', 'test-lane', dir);
  fs.writeFileSync(path.join(dir, 'untracked'), 'changes');
  assert.match(f.cli(cleanup, 2).stderr, /Dirty/);
  assert.ok(fs.existsSync(dir));
  f.cli([...cleanup, '--force']);
  assert.ok(!fs.existsSync(dir));
  assert.match(f.git('branch', '--list'), /test-lane/);
  f.git('worktree', 'add', '--quiet', dir, 'test-lane');
  f.cli([...cleanup, '--delete-branch']);
  assert.doesNotMatch(f.git('branch', '--list'), /test-lane/);
});

test('rejects bad options and invalid attachments before invoking Codex or changing state', t => {
  const f = fixture(t);
  for (const args of [
    ['execute', f.workspace, '--prompt', 'hello'], ['resume', f.workspace, ...conv],
    ['fork', f.workspace, ...conv], [...f.run, '--tier', 'T4'], [...f.run, '--effort', 'invalid'],
    [...f.run, '--image', 'missing.png'], [...f.run, '--image', f.workspace],
    ['add-note', ...conv, '--status', 'other', '--summary', 'x'],
    ['set-phase', ...conv, '--phase', 'unknown'], ['set-phase', '--conv-id', '__proto__'],
  ]) f.cli(args, 2);
  assert.ok(!fs.existsSync(f.stateFile) && !fs.existsSync(f.env.TRACE));
});

test('parallel writes keep all notes and live lanes with monotonic revisions', async t => {
  const f = fixture(t);
  f.env.GATE = path.join(f.tmp, 'release');
  const lanes = Array.from({ length: 3 }, (_, i) => f.launch([...f.run, '--label', 'lane' + i]));
  await until(() => fs.existsSync(f.stateFile) && f.runs().filter(r => r.session_id).length === 3);
  const revision = f.data().revision;
  const notes = Array.from({ length: 10 }, (_, i) =>
    f.launch(['add-note', ...conv, '--status', 'note', '--summary', String(i)]));
  fs.writeFileSync(f.env.GATE, '');
  for (const child of [...lanes, ...notes]) {
    const r = await child.done;
    assert.equal(r.code, 0, r.stderr);
  }
  // Each lane saves two completed turns and its final status.
  assert.equal(f.data().revision, revision + notes.length + 3 * lanes.length);
  assert.equal(new Set(f.conversation().arbitration.map(n => n.summary)).size, 10);
  assert.deepEqual(f.runs().map(r => r.status), ['done', 'done', 'done']);
  assert.deepEqual(fs.readdirSync(f.env.ASTRA_STATE_DIR).sort(), ['runs', 'workbench-state.json']);
});

test('release leaves a replacement owner intact even when the PID is unchanged', t => {
  const f = fixture(t);
  // Replace the lock exactly between the state rename and the runner's finally block.
  const hook = `
    import fs from 'node:fs';
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (!to.endsWith('/workbench-state.json')) return;
      const lock = to + '.lock';
      const owner = JSON.parse(fs.readFileSync(lock, 'utf8'));
      fs.writeFileSync(process.env.TRACE, JSON.stringify(owner));
      fs.unlinkSync(lock);
      fs.writeFileSync(lock, JSON.stringify({ ...owner, token: 'abcdef0123456789' }), { flag: 'wx' });
    };
  `;
  f.env.NODE_OPTIONS = '--import=data:text/javascript,' + encodeURIComponent(hook);
  const result = f.cli(['set-phase', ...conv]);
  const owner = f.trace();
  assert.equal(owner.pid, result.pid);
  assert.match(owner.token, /^[0-9a-f]+$/);
  assert.ok(owner.acquired_at > 0);
  assert.deepEqual(json(f.stateFile + '.lock'), { ...owner, token: 'abcdef0123456789' });
});

test('concurrent writers reclaim a dead expired owner once and keep all updates', async t => {
  const f = fixture(t);
  const lock = f.stateFile + '.lock';
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  assert.throws(() => process.kill(dead, 0), { code: 'ESRCH' });
  const stale = new Date(Date.now() - 20_000);
  fs.writeFileSync(lock, JSON.stringify({ pid: dead, token: 'deadbeef', acquired_at: stale.getTime() / 1000 }));
  fs.utimesSync(lock, stale, stale);
  const workers = Array.from({ length: 8 }, (_, i) =>
    f.launch(['add-note', ...conv, '--status', 'note', '--summary', String(i)]));
  for (const worker of workers) {
    const result = await worker.done;
    assert.equal(result.code, 0, result.stderr);
  }
  assert.equal(f.data().revision, workers.length);
  assert.equal(f.conversation().arbitration.length, workers.length);
  assert.deepEqual(fs.readdirSync(f.env.ASTRA_STATE_DIR), ['workbench-state.json']);
});

test('legacy stale locks recover, expired live owners time out, malformed state is preserved', t => {
  const f = fixture(t);
  const lock = f.stateFile + '.lock';
  const args = ['set-phase', ...conv, '--phase', 'execute'];
  fs.writeFileSync(lock, '');
  const stale = new Date(Date.now() - 16_000);
  fs.utimesSync(lock, stale, stale);
  f.cli(args);
  assert.equal(f.data().revision, 1);
  const owner = { pid: process.pid, token: 'abcd', acquired_at: stale.getTime() / 1000 };
  fs.writeFileSync(lock, JSON.stringify(owner));
  fs.utimesSync(lock, stale, stale);
  assert.match(f.cli(args, 1).stderr, /Timed out/);
  assert.deepEqual(json(lock), owner);
  assert.equal(f.data().revision, 1);
  fs.unlinkSync(lock);
  fs.writeFileSync(f.stateFile, '{bad');
  f.cli(args, 1);
  assert.equal(read(f.stateFile), '{bad');
  assert.ok(!fs.existsSync(lock));
});

test('history caps evict completed runs first and preserve active lanes', t => {
  const f = fixture(t);
  f.cli(['set-phase', ...conv]);
  const state = f.data();
  for (let i = 0; i < 201; i++) {
    const id = 'run-' + i;
    state.runs[id] = { run_id: id, started_at: i, conv_id: 'conv-example', status: i ? 'done' : 'running' };
  }
  for (let i = 0; i < 39; i++) {
    const id = 'conv-' + i;
    state.conversations[id] = { conv_id: id, updated_at: i };
  }
  state.conversations['conv-example'].updated_at = -1;
  fs.writeFileSync(f.stateFile, JSON.stringify(state));
  f.cli(['set-phase', '--conv-id', 'conv-new']);
  const saved = f.data();
  assert.equal(Object.keys(saved.conversations).length, 40);
  assert.ok(!saved.conversations['conv-0'] && saved.conversations['conv-example']);
  assert.equal(Object.keys(saved.runs).length, 200);
  assert.ok(saved.runs['run-0'] && !saved.runs['run-1']);
  for (let i = 0; i < 41; i++) {
    const id = 'conv-live-' + i;
    saved.conversations[id] = { conv_id: id, updated_at: i };
    const run = 'run-live-' + i;
    saved.runs[run] = { run_id: run, conv_id: id, status: 'running', started_at: i };
  }
  fs.writeFileSync(f.stateFile, JSON.stringify(saved));
  f.cli(['set-phase', '--conv-id', 'conv-live-40']);
  assert.equal(Object.keys(f.data().conversations).length, 40);
  assert.equal(f.runs().filter(r => r.status === 'running').length, 42);
});

test('late telemetry cannot restore a run removed during cancellation', async t => {
  const f = fixture(t);
  f.env.GATE = path.join(f.tmp, 'release');
  const child = f.launch(f.run);
  await until(() => fs.existsSync(f.stateFile) && f.last()?.session_id === 'thread-123');
  const state = f.data();
  delete state.runs[f.last().run_id];
  fs.writeFileSync(f.stateFile, JSON.stringify(state));
  fs.writeFileSync(f.env.GATE, '');
  const result = await child.done;
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(f.data().runs, {});
});

for (const flag of ['cancelled', 'cancel_requested']) {
  test('late session and final telemetry preserve persisted ' + flag, async t => {
    const f = fixture(t);
    f.env.START_GATE = path.join(f.tmp, 'start');
    f.env.GATE = path.join(f.tmp, 'finish');
    f.env.REPORT_EXIT = flag === 'cancelled' ? '7' : '0';
    const child = f.launch(f.run);
    await until(() => fs.existsSync(f.env.TRACE) && f.last()?.child_pid);
    const state = f.data();
    const run = Object.values(state.runs)[0];
    assert.equal(run.session_id, '');
    if (flag === 'cancelled') run.status = 'cancelled';
    else run.cancel_requested = true;
    run.finished_at = run.started_at;
    fs.writeFileSync(f.stateFile, JSON.stringify(state));
    await until(() => Math.floor(Date.now() / 1000) > run.finished_at);
    fs.writeFileSync(f.env.START_GATE, '');
    await until(() => f.last()?.session_id === 'thread-123');
    assert.equal(f.last().status, 'cancelled');
    assert.equal(f.last().finished_at, run.finished_at);
    fs.writeFileSync(f.env.GATE, '');
    const result = await child.done;
    assert.match(result.stdout, /Telemetry: cancelled/);
    const saved = f.last();
    assert.equal(saved.status, 'cancelled');
    assert.equal(saved.finished_at, run.finished_at);
    if (flag === 'cancel_requested') assert.equal(saved.cancel_requested, true);
    assert.equal(saved.session_id, 'thread-123');
    assert.equal(saved.tokens.total, 29);
    assert.match(saved.usage, /29/);
    assert.equal(saved.summary_preview, read(saved.output_file));
    assert.match(saved.summary_preview, /APPROVE_WITH_NOTES/);
  });
}

test('child failures retain their exit code and diagnostic', t => {
  const f = fixture(t);
  f.env.FAIL = '1';
  f.cli(f.run, 7);
  assert.equal(f.last().status, 'error');
  assert.equal(f.last().error_message, 'mock failure');
  assert.equal(f.last().exit_code, 7);
});

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  test(signal + ' forwards SIGTERM and records cancellation', async t => {
    const f = fixture(t);
    f.env.GATE = path.join(f.tmp, 'release');
    const child = f.launch(f.run);
    await until(() => fs.existsSync(f.stateFile) && f.last()?.session_id === 'thread-123');
    child.kill(signal);
    assert.equal((await child.done).code, 130);
    assert.equal(read(f.env.TRACE + '.signal'), 'SIGTERM');
    assert.equal(f.last().status, 'cancelled');
    assert.ok(f.last().finished_at);
  });
}

test('doctor checks CLI capabilities and surfaces login failures', t => {
  const f = fixture(t);
  const { stdout } = f.cli(['doctor']);
  for (const text of ['node', 'codex-cli test', 'Logged in using mock', '--json=true',
    '--worktree=true', '--ignore-user-config=true', '--approve-for-me=true', 'git version', f.env.ASTRA_STATE_DIR]) {
    assert.ok(stdout.includes(text), text);
  }
  f.env.LOGIN_ERROR = '1';
  assert.match(f.cli(['doctor'], 1).stdout, /FAIL.*login status/);
});

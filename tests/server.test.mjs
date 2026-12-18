import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createWorkbenchApi } from "../sidecars/architect-workbench/server.mjs";

const server = fileURLToPath(new URL("../sidecars/architect-workbench/server.mjs", import.meta.url));

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "astra-workbench-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateDir = path.join(root, "state");
  const workspace = path.join(root, "project 甲");
  const htmlPath = path.join(root, "index.html");
  fs.mkdirSync(stateDir);
  fs.mkdirSync(workspace);
  const file = path.join(stateDir, "workbench-state.json");
  const dir = path.join(stateDir, "runs", "run-r");
  fs.mkdirSync(dir, { recursive: true });
  const events = path.join(dir, "events.jsonl");
  const output = path.join(dir, "output.md");
  const api = createWorkbenchApi({ stateDir, htmlPath });
  const conv = { conv_id: "a", workspace, updated_at: 5, images: [], arbitration: [] };
  const run = { run_id: "run-r", conv_id: "a", workspace, status: "done", started_at: 10,
    events_file: events, output_file: output, tokens: { total: 12 } };
  const state = { version: 1, revision: 7, active_conv_id: "a", conversations: { a: conv }, runs: { "run-r": run } };
  const save = () => fs.writeFileSync(file, JSON.stringify(state));
  return { root, workspace, stateDir, htmlPath, file, events, output, api, state, conv, run, save };
}

const jsonl = event => JSON.stringify(event) + "\n";
const item = (type, data, phase = "completed") => jsonl({ type: "item." + phase, item: { type, ...data } });
const message = text => item("agent_message", { text });

function streamingFixture(t) {
  const f = fixture(t);
  Object.assign(f.run, { status: "running", runner_pid: 345, runner_lstart: "Thu Dec 17 01:00:00 2026" });
  t.mock.method(childProcess, "execFileSync", (_, args) =>
    args[3] === "lstart=" ? "Thu Dec 17 01:00:00 2026" : "node /app/run-astra.mjs");
  fs.writeFileSync(f.events, "");
  f.save();
  return { ...f, poll: (wait, cursor = 0) => f.api.run({ run_id: f.run.run_id, cursor, wait }) };
}

function checkError(response, status, error) {
  assert.equal(response.status, status);
  assert.equal(response.contentType, "application/json");
  const body = JSON.parse(response.body);
  assert.equal(body.ok, false);
  if (error) assert.equal(body.error, error);
}

test("no implicit HTTP listener outside Antigravity", () => {
  const result = childProcess.spawnSync(process.execPath, [server], { env: {}, encoding: "utf8", timeout: 3000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ASTRA_WORKBENCH_STANDALONE/);
});

test("health, optional page and empty board", t => {
  const { api, file, htmlPath } = fixture(t);
  assert.deepEqual(api.healthz(), { ok: true, version: "1.0.0", service: "astra-architect-workbench" });
  assert.match(api.readHtml(), /doctype html/i);
  fs.writeFileSync(htmlPath, "<p>ready</p>");
  assert.equal(api.readHtml(), "<p>ready</p>");
  for (const contents of [null, "", " \n "]) {
    if (contents !== null) fs.writeFileSync(file, contents);
    const board = api.board();
    assert.equal(board.ok, true);
    assert.equal(board.conversation, null);
    assert.deepEqual(board.runs, []);
    assert.equal(board.summary.total_tokens, 0);
  }
});

function modelFixture(t) {
  const f = fixture(t);
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = f.root;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  });
  return f;
}

test("models filters the Codex catalog and caches only disk defaults per home for five seconds", t => {
  const { root, workspace, api, state, save } = modelFixture(t);
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const config = path.join(root, "config.toml");
  const cache = path.join(root, "models_cache.json");
  fs.writeFileSync(config, '# model = "ignored"\nmodel = "astra.test" # default\n[profiles.work]\nmodel = "nested"\n');
  fs.writeFileSync(cache, JSON.stringify({ models: [
    { slug: "astra.test", display_name: "Test", visibility: "list",
      supported_reasoning_levels: [{ effort: "low" }, {}, { effort: "high" }] },
    { slug: "plain", visibility: "list" },
    { slug: "hidden", visibility: "hide" },
    { visibility: "list" },
  ] }));
  const models = [{ slug: "astra.test", name: "Test", efforts: ["low", "high"] },
    { slug: "plain", name: "plain", efforts: [] }];
  assert.deepEqual(api.models(), { ok: true, selected_model: "astra.test", default_model: "astra.test", models });
  assert.equal(api.board().selected_model, "");
  fs.writeFileSync(config, 'model = "plain"\n');
  fs.writeFileSync(cache, '{"models":[]}');
  state.settings = { model: "custom-v2" };
  save();
  clock += 4999;
  assert.deepEqual(api.models(), { ok: true, selected_model: "custom-v2", default_model: "astra.test",
    models: [{ slug: "custom-v2", name: "custom-v2", efforts: [] }, ...models] });
  delete state.settings;
  save();
  process.env.CODEX_HOME = workspace;
  fs.writeFileSync(path.join(workspace, "config.toml"), '[profiles.work]\nmodel = "nested"\n');
  const fallback = { slug: "gpt-6.3-astra", name: "GPT-6.3-Astra",
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] };
  assert.deepEqual(api.models(), { ok: true, default_model: fallback.slug, selected_model: fallback.slug,
    models: [fallback] });
  process.env.CODEX_HOME = root;
  assert.deepEqual(api.models().models, models);
  clock += 1;
  assert.deepEqual(api.models(), { ok: true, selected_model: "plain", default_model: "plain",
    models: [{ slug: "plain", name: "plain", efforts: [] }, fallback] });
});

test("model validates before writing and preserves concurrent state under the shared lock", async t => {
  const { api, file, state, stateDir, save } = modelFixture(t);
  for (const model of [undefined, null, 123, ["x"], "", "  ", "a/b", "a b", "x".repeat(81)]) {
    checkError(await api.model({ model }), 400, "Invalid model");
  }
  assert.equal(fs.existsSync(file), false);
  save();
  fs.writeFileSync(file + ".lock", "");
  const pending = api.model({ model: "  Astra_2.1-test  " });
  state.revision++;
  state.settings = { effort: "high", model: "old" };
  state.conversations.a.title = "concurrent writer";
  save();
  fs.unlinkSync(file + ".lock");
  assert.deepEqual(await pending, { ok: true, selected_model: "Astra_2.1-test" });
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(saved.settings, { effort: "high", model: "Astra_2.1-test" });
  assert.equal(saved.revision, state.revision + 1);
  assert.ok(saved.updated_at > 0);
  assert.deepEqual(saved.conversations, state.conversations);
  assert.deepEqual(saved.runs, state.runs);
  assert.equal(saved.active_conv_id, "a");
  assert.equal(fs.existsSync(file + ".lock"), false);
  assert.equal(api.models().selected_model, "Astra_2.1-test");
  assert.equal(createWorkbenchApi({ stateDir }).board().selected_model, "Astra_2.1-test");
});

test("model can initialize an empty workbench before its first run", async t => {
  const { root } = fixture(t);
  const stateDir = path.join(root, "new-state");
  const api = createWorkbenchApi({ stateDir });
  const model = "x".repeat(80);
  assert.equal((await api.model({ model })).selected_model, model);
  assert.equal(api.board().selected_model, model);
  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "workbench-state.json"), "utf8"));
  assert.equal(state.version, 1);
  assert.equal(state.revision, 1);
  assert.deepEqual(state.runs, {});
  assert.deepEqual(state.conversations, {});
});

test("board selection, liveness, counts, privacy and global ordering", t => {
  const { api, state, workspace, conv, run, events, save } = fixture(t);
  t.mock.method(childProcess, "execFileSync", (_, args) => args[1] === "123" ? "node /path/run-astra.mjs" : "");
  state.conversations.b = { conv_id: "b", updated_at: 9, workspace: "/tmp/b" };
  conv.images.push({ id: "img-x", label: "x", path: "/private/x.png" });
  Object.assign(run, { status: "running", runner_pid: 123, child_pid: 2147483647,
    worktree_path: "/private/tree", spec_file: "/private/spec", log_file: "/private/log",
    images: ["img-x", "/private/x.png"] });
  state.runs["run-s"] = { ...run, run_id: "run-s", started_at: 5, runner_pid: 2147483646 };
  state.runs.b = { run_id: "b", conv_id: "b", started_at: 20, status: "done" };
  state.runs.c = { run_id: "c", conv_id: "c", started_at: 30, status: "done", updated_at: 3 };
  fs.writeFileSync(events, item("command_execution", { command: "node --test /private/foo.mjs" }, "started"));
  save();
  assert.equal(api.board({ conv: "c" }).selected_conv_id, "c");
  assert.equal(api.board({ conv: "b", workspace }).selected_conv_id, "b");
  assert.equal(api.board({ conv: "", workspace: "file:///tmp/b/" }).selected_conv_id, "b");
  const board = api.board();
  assert.equal(board.selected_conv_id, "a");
  assert.equal(board.conversations.find(c => c.conv_id === "a").running_count, 1);
  assert.equal(board.summary.running, 1);
  assert.equal(board.summary.total_tokens, 24);
  assert.equal(board.runs[0].stale, false);
  assert.match(board.runs[0].live_step, /node --test/);
  assert.doesNotMatch(board.runs[0].live_step, /\/private/);
  assert.equal(board.runs[1].stale, true);
  assert.equal(api.run({ run_id: "run-s" }).stale, true);
  assert.equal(api.compare({ kind: "all" }).items.find(r => r.run_id === "run-s").stale, true);
  assert.equal(board.runs[1].live_step, "进程已结束（未正常收尾）");
  assert.deepEqual(board.runs[0].images, ["img-x"]);
  assert.equal(Object.hasOwn(board.conversation.images[0], "path"), false);
  for (const key of ["runner_pid", "child_pid", "events_file", "output_file", "spec_file", "worktree_path", "log_file"]) {
    assert.equal(Object.hasOwn(board.runs[0], key), false);
  }
  assert.deepEqual(api.board({ all: "true" }).runs.map(r => r.run_id), ["run-r", "run-s", "c", "b"]);
  state.active_conv_id = "";
  save();
  assert.equal(api.board().selected_conv_id, "b");
  assert.equal(api.board({ workspace: pathToFileURL(workspace).href }).selected_conv_id, "a");
  for (let i = 0; i < 65; i++) state.runs[i] = { ...state.runs.b, run_id: String(i), started_at: 100 + i };
  save();
  const all = api.board({ all: "1" });
  assert.equal(all.runs.length, 60);
  assert.deepEqual(all.runs.slice(0, 3).map(r => r.run_id), ["run-r", "run-s", "64"]);
});

test("an explicit unknown conversation never inherits the active chat or workspace runs", t => {
  const { api, workspace, save } = fixture(t);
  save();
  const board = api.board({ conv: "new", workspace: pathToFileURL(workspace).href });
  assert.equal(board.selected_conv_id, "new");
  assert.deepEqual(board.conversation, { conv_id: "new", workspace,
    project_name: path.basename(workspace), task_tier: "", phase: "plan", title: "", images: [], arbitration: [] });
  assert.deepEqual(board.runs, []);
  assert.deepEqual(board.summary, { running: 0, done: 0, error: 0, cancelled: 0, total_tokens: 0 });
  assert.equal(api.board({ conv: "new", all: "1" }).runs.length, 1);
});

test("event offsets track complete UTF-8 records, skip invalid JSON and reset on shrink", t => {
  const { api, events, save } = fixture(t);
  save();
  for (const run_id of ["missing", "constructor", "__proto__"]) checkError(api.run({ run_id }), 404, "Run not found");
  const start = jsonl({ type: "thread.started" }) + jsonl({ type: "turn.started" }) + "bad\n" +
    item("reasoning", { text: "思考" }) + item("command_execution", { id: "cmd", command: "ls" }, "started") +
    item("command_execution", { id: "cmd", command: "ls", aggregated_output: "ok", exit_code: 0 }) +
    item("file_change", { changes: [{ path: "a.mjs" }] }) + item("mcp_tool_call", { server: "s", tool: "get" }) +
    jsonl({ type: "error", message: "出错" });
  const next = Buffer.from(message("你好"));
  const split = next.indexOf("你") + 1;
  fs.writeFileSync(events, Buffer.concat([Buffer.from(start), next.subarray(0, split)]));
  const first = api.run({ run_id: "run-r", cursor: "-1" });
  assert.equal(first.cursor, Buffer.byteLength(start));
  assert.deepEqual(first.items.map(i => i.kind), ["reasoning", "command", "command", "file", "tool", "error"]);
  assert.equal(first.items[2].exitCode, 0);
  assert.equal(first.items[2].output, "ok");
  assert.equal(first.items[3].summary, "a.mjs");
  assert.equal(first.items[4].summary, "s.get");
  assert.equal(first.report.available, false);
  fs.appendFileSync(events, next.subarray(split));
  fs.appendFileSync(events, jsonl({ type: "turn.completed" }));
  const second = api.run({ run_id: "run-r", cursor: String(first.cursor) });
  assert.deepEqual(second.items.map(i => i.text), ["你好"]);
  assert.equal(second.cursor, fs.statSync(events).size);
  const idle = api.run({ run_id: "run-r", cursor: second.cursor });
  assert.deepEqual(idle.items, []);
  assert.equal(idle.report.markdown, "你好");
  fs.writeFileSync(events, message("重置"));
  const reset = api.run({ run_id: "run-r", cursor: idle.cursor });
  assert.equal(reset.reset, true);
  assert.equal(reset.items[0].text, "重置");
});

test("wait=2500 wakes on an append after 80ms and preserves agent message phases", async t => {
  const { poll, events } = streamingFixture(t);
  const line = item("agent_message", { text: "正在检查", phase: "commentary" });
  const start = performance.now();
  const writer = setTimeout(() => fs.appendFileSync(events, line), 80);
  t.after(() => clearTimeout(writer));
  const response = await poll("2500");
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 400, "append took " + elapsed + "ms");
  assert.equal(response.cursor, Buffer.byteLength(line));
  assert.equal(response.items[0].text, "正在检查");
  assert.equal(response.items[0].phase, "commentary");
  fs.appendFileSync(events, item("agent_message", { text: "完成", phase: "final_answer" }) + message("legacy"));
  const next = await poll("2500", response.cursor);
  assert.deepEqual(next.items.map(i => i.phase), ["final_answer", ""]);
});

test("wait=250 times out cleanly and closes both directory watches", async t => {
  const { poll, stateDir, events } = streamingFixture(t);
  const watched = [];
  t.mock.method(fs, "watch", dir => {
    const watcher = { on() {}, close: t.mock.fn() };
    watched.push({ dir, watcher });
    return watcher;
  });
  const start = performance.now();
  const result = await poll("250");
  const elapsed = performance.now() - start;
  assert.ok(elapsed >= 235 && elapsed < 1000, "timeout took " + elapsed + "ms");
  assert.equal(result.ok, true);
  assert.equal(result.cursor, 0);
  assert.deepEqual(result.items, []);
  assert.deepEqual(watched.map(w => w.dir).sort(), [fs.realpathSync(stateDir), fs.realpathSync(path.dirname(events))].sort());
  for (const { watcher } of watched) assert.equal(watcher.close.mock.callCount(), 1);
});

test("done, stale, reset and advanced cursors bypass the wait synchronously", t => {
  const { api, run, events, poll, save } = streamingFixture(t);
  const watch = t.mock.method(fs, "watch", () => { throw new Error("unexpected watch"); });
  run.status = "done";
  save();
  assert.equal(poll(2500).status, "done");
  run.status = "running";
  run.runner_lstart = "different start";
  save();
  assert.equal(poll(2500).stale, true);
  run.runner_lstart = "";
  save();
  checkError(api.run({ run_id: "run-missing", wait: 2500 }), 404);
  assert.equal(poll(2500, 1).reset, true);
  assert.equal(poll(-10).cursor, 0);
  assert.equal(poll("invalid").cursor, 0);
  fs.writeFileSync(events, jsonl({ type: "turn.started" }));
  assert.equal(poll(2500).cursor, fs.statSync(events).size);
  fs.appendFileSync(events, message("ready"));
  assert.equal(poll(2500).items[0].text, "ready");
  assert.equal(watch.mock.callCount(), 0);
});

test("wait observes same-size report rewrites and fresh state when watches are unavailable", async t => {
  const { output, run, save, poll } = streamingFixture(t);
  t.mock.method(fs, "watch", () => { throw new Error("unsupported"); });
  fs.writeFileSync(output, "old");
  fs.utimesSync(output, 1, 1);
  const start = performance.now();
  const report = poll(2500);
  fs.writeFileSync(output, "new");
  assert.equal((await report).report.markdown, "new");
  const update = poll(2500);
  run.updated_at = 42;
  save();
  assert.equal((await update).run.updated_at, 42);
  const done = poll(2500);
  run.status = "done";
  save();
  assert.equal((await done).status, "done");
  assert.ok(performance.now() - start < 2000, "fallback should wake before the timeout");
});

test("polls stop at 512 KiB, report survives long intervening command logs", t => {
  const { api, events, save } = fixture(t);
  save();
  const log = item("command_execution", { command: "test", aggregated_output: "x".repeat(300000) });
  fs.writeFileSync(events, message("答案") + log + log);
  const first = api.run({ run_id: "run-r" });
  assert.equal(first.cursor, Buffer.byteLength(message("答案") + log));
  assert.equal(first.report.markdown, "答案");
  const second = api.run({ run_id: "run-r", cursor: first.cursor });
  assert.equal(second.items.length, 1);
  assert.equal(second.cursor, fs.statSync(events).size);
  fs.appendFileSync(events, message("新答案").trimEnd());
  assert.equal(api.run({ run_id: "run-r", cursor: second.cursor }).report.markdown, "答案");
  fs.appendFileSync(events, "\n");
  assert.equal(api.run({ run_id: "run-r", cursor: second.cursor }).report.markdown, "新答案");
});

test("oversized lines wait for a complete record and resume at the next byte", t => {
  const { api, events, save } = fixture(t);
  save();
  const first = message("开始");
  const line = item("command_execution", { aggregated_output: "中".repeat(220000) }).trimEnd();
  fs.writeFileSync(events, first + line);
  const poll = cursor => api.run({ run_id: "run-r", cursor });
  const start = poll(0).cursor;
  assert.equal(start, Buffer.byteLength(first));
  assert.equal(poll(start).cursor, start);
  assert.deepEqual(poll(start).items, []);
  fs.appendFileSync(events, "\n" + message("结束"));
  const skipped = poll(start);
  assert.deepEqual(skipped.items, [{ id: "ev-oversized-" + start, kind: "tool", name: "超长事件已折叠",
    summary: Buffer.byteLength(line) + " 字节单条日志已跳过", status: "completed", ts: "" }]);
  assert.equal(skipped.cursor, start + Buffer.byteLength(line) + 1);
  assert.equal(poll(skipped.cursor).items[0].text, "结束");
});

test("oversized records beyond one scan budget advance on a later poll", t => {
  const { api, events, output, save } = fixture(t);
  save();
  fs.writeFileSync(output, "ALIGNED");
  const size = 17 * 1024 * 1024;
  fs.writeFileSync(events, '{"data":"');
  fs.truncateSync(events, size);
  fs.appendFileSync(events, '"}\n' + message("next"));
  const poll = cursor => api.run({ run_id: "run-r", cursor });
  const pending = poll(0);
  assert.equal(pending.cursor, 0);
  assert.deepEqual(pending.items, []);
  const skipped = poll(0);
  assert.equal(skipped.cursor, size + 3);
  assert.equal(skipped.items[0].id, "ev-oversized-0");
  assert.equal(poll(skipped.cursor).items[0].text, "next");
});

test("artifact reads reject sibling directories, file and directory symlinks, and unsafe IDs", t => {
  const { api, state, run, events, output, save } = fixture(t);
  const dir = path.dirname(events);
  const sibling = dir + "-other";
  fs.mkdirSync(sibling);
  const foreignOutput = path.join(sibling, "output.md");
  const foreignEvents = path.join(sibling, "events.jsonl");
  fs.writeFileSync(foreignOutput, "foreign report");
  fs.writeFileSync(foreignEvents, message("foreign event"));
  const verify = () => {
    save();
    const detail = api.run({ run_id: "run-r" });
    assert.deepEqual(detail.items, []);
    assert.equal(detail.report.available, false);
    assert.equal(api.compare({ kind: "all" }).items[0].markdown, "");
    assert.equal(api.board().runs[0].verdict, "");
  };
  Object.assign(run, { output_file: foreignOutput, events_file: foreignEvents });
  verify();
  Object.assign(run, { output_file: output, events_file: events });
  fs.symlinkSync(foreignOutput, output);
  fs.symlinkSync(foreignEvents, events);
  verify();
  fs.renameSync(dir, dir + "-saved");
  fs.symlinkSync(sibling, dir);
  verify();
  const id = "run-../../other";
  state.runs[id] = { ...run, run_id: id };
  save();
  checkError(api.run({ run_id: id }), 404);
  assert.equal(api.compare({ kind: "all" }).items.length, 1);
});

test("run prompt reads bounded Markdown only from a regular spec inside the run directory", t => {
  const { api, run, output, stateDir, save } = fixture(t);
  const spec = path.join(path.dirname(output), "spec.md");
  const outside = path.join(stateDir, "outside.md");
  const prompt = file => {
    run.spec_file = file;
    save();
    return api.run({ run_id: run.run_id }).prompt;
  };
  const unavailable = { available: false, markdown: "" };
  fs.writeFileSync(spec, "# 任务\n检查工作台");
  assert.deepEqual(prompt(spec), { available: true, markdown: "# 任务\n检查工作台" });
  fs.writeFileSync(spec, "中".repeat(80000));
  assert.equal(prompt(spec).markdown, "中".repeat(Math.floor(200 * 1024 / 3)));
  fs.writeFileSync(outside, "private");
  assert.deepEqual(prompt(outside), unavailable);
  for (const target of [spec, outside]) {
    const link = path.join(path.dirname(spec), "link-" + path.basename(target));
    fs.symlinkSync(target, link);
    assert.deepEqual(prompt(link), unavailable);
  }
});

test("report precedence, bounded Markdown, verdicts and structured findings", t => {
  const { api, events, output, run, save } = fixture(t);
  run.summary_preview = "摘要";
  save();
  const report = () => api.run({ run_id: "run-r" }).report;
  assert.equal(report().markdown, "摘要");
  fs.writeFileSync(events, message("old") + message("new"));
  fs.writeFileSync(output, " \n");
  assert.equal(report().markdown, "new");
  for (const verdict of ["APPROVE", "APPROVE_WITH_NOTES", "CHANGES_REQUESTED", "ALIGNED", "GAPS_FOUND", "OVERENGINEERED_OR_DRIFTED"]) {
    fs.writeFileSync(output, "1. **VERDICT**: " + verdict + "\n- [P0] src/a.js:20 — Race\n  Failure path\n" +
      "2. **[P1]** lib/b.ts:3:1 - Retry\n### P2: Tests");
    const { verdict: parsed, findings } = report();
    assert.equal(parsed, verdict);
    assert.deepEqual(findings.map(f => [f.severity, f.location, f.title]),
      [["P0", "src/a.js:20", "Race"], ["P1", "lib/b.ts:3:1", "Retry"], ["P2", "", "Tests"]]);
    assert.match(findings[0].excerpt, /Failure path/);
  }
  fs.writeFileSync(output, "z".repeat(300000));
  assert.equal(Buffer.byteLength(report().markdown), 200 * 1024);
  fs.writeFileSync(output, "APPROVE?\n**CONTRACT_VERDICT**: GAPS_FOUND\n" + "中".repeat(80000));
  assert.equal(report().verdict, "GAPS_FOUND");
  assert.ok(Buffer.byteLength(report().markdown) <= 200 * 1024);
  assert.ok(!report().markdown.includes("\ufffd"));
});

test("board, detail and comparison derive identical findings and prioritize verdict headings", t => {
  const { api, run, output, save } = fixture(t);
  run.findings_summary = { p0: 8, p1: 3, p2: 0 };
  run.verdict = "APPROVE";
  fs.writeFileSync(output, "Mention APPROVE and [P1] inline\n### **CONTRACT_VERDICT**: GAPS_FOUND\n" +
    "- [P0] a:1 — race\n1. P2 tests\n### P2: docs");
  save();
  const detail = api.run({ run_id: "run-r" });
  for (const result of [api.board().runs[0], detail.run, detail.report, api.compare({ kind: "all" }).items[0]]) {
    assert.equal(result.verdict, "GAPS_FOUND");
    assert.deepEqual(result.findings_summary, { p0: 1, p1: 0, p2: 2 });
  }
});

test("explicit all includes recent reviews, plans and executions together", t => {
  const { api, state, conv, run, save } = fixture(t);
  conv.arbitration.push({ id: "arb-1", status: "note", summary: "ok", at: 1 });
  for (const role of ["plan-minimal", "plan-defensive", "review-redteam", "review-contract", "execute"]) {
    state.runs["run-" + role] = { ...run, role, run_id: "run-" + role, mode: role === "execute" ? "execute" : "review",
      summary_preview: "APPROVE_WITH_NOTES\n- [P2] a:2 — Tests", started_at: Object.keys(state.runs).length };
  }
  save();
  const result = api.compare({ conv: "a" });
  assert.equal(result.kind, "review");
  assert.deepEqual(result.items.map(r => r.role), ["review-contract", "review-redteam"]);
  assert.equal(result.items[0].findings_summary.p2, 1);
  assert.deepEqual(result.arbitration, conv.arbitration);
  assert.equal(api.compare({ kind: "plan" }).items.length, 2);
  const all = api.compare({ kind: "all" });
  assert.equal(all.kind, "all");
  assert.deepEqual(all.items.map(r => r.run_id), ["run-r", "run-execute", "run-review-contract",
    "run-review-redteam", "run-plan-defensive", "run-plan-minimal"]);
  state.runs["run-old"] = { ...run, run_id: "run-old", started_at: 0 };
  save();
  assert.deepEqual(api.compare({ kind: "all" }).items, all.items);
  delete state.runs["run-old"];
  assert.deepEqual(api.compare({ conv: "unknown" }).items, []);
  delete state.runs["run-review-contract"];
  save();
  assert.equal(api.compare().kind, "plan");
  delete state.runs["run-plan-defensive"];
  save();
  assert.equal(api.compare().items.length, 4);
});

test("diff scopes only registered directories and bounds patches including untracked files", t => {
  const { root, workspace, api, run, save } = fixture(t);
  const git = (...args) => childProcess.execFileSync("git", args, { cwd: workspace, stdio: "pipe" });
  git("init", "-q");
  const write = (name, content) => fs.writeFileSync(path.join(workspace, name), content);
  write("stage 甲.txt", "first\nsecond\n");
  git("add", "--", "stage 甲.txt");
  write("new file.txt", "text\n");
  write("binary", Buffer.from([0, 1]));
  write("long", "a".repeat(20000));
  fs.writeFileSync(path.join(root, "outside"), "do not include");
  fs.symlinkSync(path.join(root, "outside"), path.join(workspace, "link"));
  run.worktree_path = workspace;
  save();
  const none = { ok: true, is_git: false, scope: "none", files: [] };
  assert.deepEqual(api.diff({ path: workspace }), none);
  assert.deepEqual(api.diff({ run_id: "bad", conv: "a" }), none);
  assert.deepEqual(api.diff({ conv: "bad" }), none);
  const result = api.diff({ conv: "a", path: root });
  assert.equal(result.scope, "workspace");
  assert.equal(result.target_name, path.basename(workspace));
  assert.equal(result.summary.files, 5);
  const file = name => result.files.find(f => f.path === name);
  assert.equal(file("stage 甲.txt").added, 2);
  assert.match(file("stage 甲.txt").patch, /\+second/);
  assert.equal(file("binary").binary, true);
  assert.equal(file("link").patch, "");
  assert.equal(file("long").truncated, true);
  assert.ok(Buffer.byteLength(file("long").patch) <= 16 * 1024);
  assert.match(file("new file.txt").patch, /\+text/);
  assert.equal(api.diff({ run_id: "run-r" }).scope, "worktree");
  write("big", "中".repeat(90000));
  git("add", "--", "big");
  const large = api.diff({ run_id: "run-r" });
  assert.equal(large.truncated, true);
  assert.ok(large.files.reduce((total, f) => total + Buffer.byteLength(f.patch), 0) <= 180 * 1024);
  run.worktree_path = path.join(root, "missing");
  save();
  assert.equal(api.diff({ run_id: "run-r" }).scope, "workspace");
  fs.mkdirSync(run.worktree_path);
  childProcess.execFileSync("git", ["init", "-q"], { cwd: run.worktree_path });
  const fallback = api.diff({ run_id: "run-r" });
  assert.equal(fallback.scope, "workspace");
  assert.equal(fallback.target_name, path.basename(workspace));
});

test("nested workspaces only return files beneath their registered directory", t => {
  const { workspace, api, conv, save } = fixture(t);
  childProcess.execFileSync("git", ["init", "-q"], { cwd: workspace });
  conv.workspace = path.join(workspace, "module");
  fs.mkdirSync(conv.workspace);
  fs.writeFileSync(path.join(workspace, "other.txt"), "outside");
  fs.writeFileSync(path.join(conv.workspace, "inside.txt"), "inside");
  save();
  const { files } = api.diff({ conv: "a" });
  assert.deepEqual(files.map(f => f.path), ["inside.txt"]);
  assert.match(files[0].patch, /\+inside/);
});

test("images require registration, owner-specific canonical roots, raster magic and bounded size", t => {
  const { api, root, stateDir, workspace, state, conv, save } = fixture(t);
  const register = (dir, name, content) => {
    const file = path.join(dir, name);
    if (content) fs.writeFileSync(file, content, "latin1");
    const id = "img-" + conv.images.length;
    conv.images.push({ id, path: file });
    return id;
  };
  const formats = [
    ["a.png", "\x89PNG", "image/png"], ["b.jpg", "\xff\xd8\xff", "image/jpeg"],
    ["c.JPEG", "\xff\xd8\xff", "image/jpeg"], ["d.gif", "GIF89a", "image/gif"],
    ["e.webp", "RIFF1234WEBP", "image/webp"],
  ];
  for (const [name, magic, mime] of formats) {
    const id = register(name === "a.png" ? stateDir : workspace, name, magic);
    save();
    const response = api.image({ id, path: "/ignored" });
    assert.equal(response.status, 200);
    assert.equal(response.contentType, mime);
    assert.deepEqual(response.body, Buffer.from(magic, "latin1"));
    assert.equal(response.headers["X-Content-Type-Options"], "nosniff");
    assert.equal(response.headers["Cache-Control"], "private, max-age=60");
  }
  const other = stateDir + "-other";
  fs.mkdirSync(other);
  state.conversations.b = { conv_id: "b", workspace: other };
  const outside = register(other, "outside.png", "\x89PNG");
  fs.symlinkSync(path.join(other, "outside.png"), path.join(workspace, "link.png"));
  const link = register(workspace, "link.png");
  const svg = register(workspace, "bad.svg", "\x89PNG");
  const fake = register(workspace, "bad.png", "<svg>");
  const mismatch = register(stateDir, "fake.jpg", "GIF8");
  const missing = register(root, "missing.png");
  const big = register(stateDir, "big.png", "\x89PNG");
  fs.truncateSync(path.join(stateDir, "big.png"), 8 * 1024 * 1024 + 1);
  save();
  for (const id of [outside, link, svg, fake, mismatch]) checkError(api.image({ id }), 403);
  checkError(api.image({ id: big }), 413);
  checkError(api.image({ id: missing }), 404);
  checkError(api.image({ path: conv.images[0].path }), 404);
  checkError(api.image({ id: conv.images[0].path }), 404);
  conv.workspace = "";
  save();
  checkError(api.image({ id: "img-1" }), 403);
});

test("stop verifies each PID, never signals an unrelated process and publishes one atomic update", async t => {
  const { api, file, run, state, save } = fixture(t);
  const lock = file + ".lock";
  const signals = [];
  const commands = new Map([[123, "node /app/other.mjs codex"], [345, "/bin/bash"]]);
  t.mock.method(childProcess, "execFileSync", (bin, args) => {
    assert.equal(bin, "ps");
    assert.deepEqual(args, ["-p", args[1], "-o", "command="]);
    assert.ok(fs.existsSync(lock));
    return commands.get(Number(args[1])) || "";
  });
  t.mock.method(process, "kill", (pid, signal) => {
    assert.ok(fs.existsSync(lock));
    signals.push([pid, signal]);
  });
  save();
  checkError(await api.stop({ run_id: "missing" }), 404);
  checkError(await api.stop({ run_id: "run-r" }), 409);
  Object.assign(run, { status: "running", child_pid: 123, runner_pid: 345 });
  save();
  checkError(await api.stop({ run_id: "run-r" }), 409);
  assert.deepEqual(signals, []);
  assert.equal(fs.existsSync(lock), false);
  commands.set(345, "node /path/run-astra.mjs");
  checkError(await api.stop({ run_id: "run-r" }), 409);
  assert.deepEqual(signals, []);
  run.child_pid = null;
  save();
  fs.writeFileSync(lock, "");
  const waiting = api.stop({ run_id: "run-r", child_pid: 987 });
  state.revision++;
  state.conversations.a.title = "concurrent change";
  save();
  fs.unlinkSync(lock);
  assert.deepEqual(await waiting, { ok: true, run_id: "run-r", status: "cancelled" });
  assert.deepEqual(signals, [[345, "SIGTERM"]]);
  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(after.conversations.a.title, "concurrent change");
  assert.equal(after.revision, 9);
  assert.equal(after.runs["run-r"].status, "cancelled");
  assert.equal(after.runs["run-r"].cancel_requested, true);
  assert.equal(after.runs["run-r"].updated_at, after.runs["run-r"].finished_at);
  assert.ok(after.updated_at > 0);
  assert.equal(fs.existsSync(lock), false);
  checkError(await api.stop({ run_id: "run-r" }), 409);
  commands.set(123, "/usr/local/bin/codex exec");
  run.runner_pid = 123;
  save();
  assert.equal((await api.stop({ run_id: "run-r" })).ok, true);
  assert.deepEqual(signals, [[345, "SIGTERM"], [123, "SIGTERM"]]);
});

test("PID reuse is stale on all reads and blocks stop before any signal", async t => {
  const { api, file, run, save } = fixture(t);
  const signals = [];
  const starts = { 345: "Thu Dec 17 01:00:00 2026", 123: "Thu Dec 17 01:00:01 2026" };
  t.mock.method(process, "kill", (...args) => signals.push(args));
  t.mock.method(childProcess, "execFileSync", (_, args) => {
    if (args[3] === "lstart=") return starts[args[1]] + "\n";
    return args[1] === "345" ? "node /path/run-astra.mjs" : "/bin/codex exec";
  });
  Object.assign(run, { status: "running", runner_pid: 345, runner_lstart: "old",
    child_pid: 123, child_lstart: "old" });
  save();
  const id = { run_id: "run-r" };
  const board = api.board();
  assert.equal(board.summary.running, 0);
  assert.equal(board.conversations[0].running_count, 0);
  assert.equal(board.runs[0].stale, true);
  assert.equal(api.run(id).run.stale, true);
  assert.equal(api.compare({ kind: "all" }).items[0].stale, true);
  checkError(await api.stop(id), 409);
  run.runner_lstart = starts[345];
  save();
  checkError(await api.stop(id), 409);
  assert.deepEqual(signals, []);
  assert.equal(JSON.parse(fs.readFileSync(file)).runs["run-r"].status, "running");
  run.child_lstart = starts[123];
  save();
  assert.equal(api.board().summary.running, 1);
  assert.equal((await api.stop(id)).status, "cancelled");
  assert.deepEqual(signals, [[345, "SIGTERM"], [123, "SIGTERM"]]);
});

test("reclaims dead locks, keeps replacement tokens and never signals after losing ownership", async t => {
  const { api, file, run, save } = fixture(t);
  Object.assign(run, { status: "running", child_pid: 123 });
  save();
  const lock = file + ".lock";
  fs.writeFileSync(lock, JSON.stringify({ pid: 9999, token: "dead", acquired_at: 1 }));
  fs.utimesSync(lock, 1, 1);
  const signals = [];
  t.mock.method(process, "kill", (pid, signal) => {
    if (pid === 9999 && signal === 0) throw Object.assign(new Error(), { code: "ESRCH" });
    signals.push([pid, signal]);
  });
  const replacement = { pid: process.pid, token: "other-owner", acquired_at: 2 };
  let owner;
  t.mock.method(childProcess, "execFileSync", () => {
    owner = JSON.parse(fs.readFileSync(lock));
    fs.writeFileSync(lock, JSON.stringify(replacement));
    return "codex exec";
  });
  checkError(await api.stop({ run_id: "run-r" }), 409);
  assert.equal(owner.pid, process.pid);
  assert.ok(owner.token && owner.token !== "dead");
  assert.ok(owner.acquired_at > 1);
  assert.deepEqual(signals, []);
  assert.deepEqual(JSON.parse(fs.readFileSync(lock)), replacement);
  assert.equal(JSON.parse(fs.readFileSync(file)).revision, 7);
});

import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer, Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createStandaloneHandler, createWorkbenchApi, startMobileBridge } from "../sidecars/architect-workbench/server.mjs";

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
    assert.equal(board.mobile_url, "");
    assert.equal(board.conversation, null);
    assert.deepEqual(board.runs, []);
    assert.equal(board.summary.total_tokens, 0);
  }
});

test("health and board read an injected mobile URL on each request", t => {
  const { stateDir } = fixture(t);
  let url = "http://localhost:18790";
  const api = createWorkbenchApi({ stateDir, getMobileUrl: () => url });
  assert.equal(api.healthz().mobile_url, url);
  assert.equal(api.board().mobile_url, url);
  url = "";
  assert.equal(Object.hasOwn(api.healthz(), "mobile_url"), false);
  assert.equal(api.board().mobile_url, "");
});

async function closeServer(listener) {
  if (listener?.listening) await new Promise(resolve => listener.close(resolve));
}

test("mobile bridge falls back to the next loopback port, publishes it and cleans up on close", async t => {
  const { stateDir, api, file } = fixture(t);
  const recordFile = path.join(stateDir, "mobile-bridge.json");
  // Reserve the target first so the test does not assume two arbitrary adjacent ports are free.
  const target = createServer().listen(0, "127.0.0.1");
  t.after(() => closeServer(target));
  await once(target, "listening");
  const port = target.address().port;
  const busy = createServer().listen(port - 1, "127.0.0.1");
  t.after(() => closeServer(busy));
  try { await once(busy, "listening"); }
  catch (err) { if (err.code !== "EADDRINUSE") throw err; }
  await closeServer(target);

  let reported;
  const bridge = await startMobileBridge(api, { stateDir, preferredPort: port - 1, onPort: p => { reported = p; } });
  t.after(() => closeServer(bridge));
  assert.equal(bridge.address().address, "127.0.0.1");
  assert.equal(bridge.address().port, port);
  assert.equal(reported, port);
  const url = "http://localhost:" + port;
  const record = JSON.parse(fs.readFileSync(recordFile, "utf8"));
  assert.ok(Number.isSafeInteger(record.updated_at) && record.updated_at > 0);
  assert.deepEqual(record, { url, port, pid: process.pid, updated_at: record.updated_at });
  if (process.platform !== "win32") assert.equal(fs.statSync(recordFile).mode & 0o777, 0o600);
  assert.equal(api.board().mobile_url, url);
  assert.equal(api.healthz().mobile_url, url);
  for (const route of ["/api/board", "/healthz"]) {
    const response = await fetch("http://127.0.0.1:" + port + route);
    assert.equal((await response.json()).mobile_url, url);
  }
  await closeServer(bridge);
  assert.equal(fs.existsSync(recordFile), false);
  assert.equal(fs.existsSync(file), false);
  assert.equal(api.board().mobile_url, "");
  assert.equal(Object.hasOwn(api.healthz(), "mobile_url"), false);
});

test("mobile bridge cleanup preserves a replacement record owned by another PID", async t => {
  const { stateDir, api } = fixture(t);
  const bridge = await startMobileBridge(api, { preferredPort: 0 });
  t.after(() => closeServer(bridge));
  const file = path.join(stateDir, "mobile-bridge.json");
  const replacement = { ...JSON.parse(fs.readFileSync(file, "utf8")), pid: process.pid + 1 };
  fs.writeFileSync(file, JSON.stringify(replacement));
  await closeServer(bridge);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), replacement);
});

test("mobile bridge exhausts bounded loopback retries without failing the desktop API", async t => {
  const { stateDir, api } = fixture(t);
  const attempts = [];
  t.mock.method(Server.prototype, "listen", function (port, host) {
    attempts.push({ port, host });
    queueMicrotask(() => this.emit("error", Object.assign(new Error("busy"), { code: "EADDRINUSE" })));
    return this;
  });
  const warn = t.mock.method(console, "warn", () => {});
  for (const [preferredPort, ports] of [
    [-1, [...Array.from({ length: 10 }, (_, i) => 18790 + i), 0]],
    [65534, [65534, 65535, 0]],
  ]) {
    assert.equal(await startMobileBridge(api, { preferredPort }), null);
    assert.deepEqual(attempts.splice(0), ports.map(port => ({ port, host: "127.0.0.1" })));
    assert.equal(api.board().mobile_url, "");
    assert.equal(Object.hasOwn(api.healthz(), "mobile_url"), false);
    assert.equal(fs.existsSync(path.join(stateDir, "mobile-bridge.json")), false);
  }
  assert.equal(warn.mock.callCount(), 2);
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

const defaultEfforts = { execute: "high", review: "high", plan: "high", resume: "high", debug: "high" };

function standaloneRequest(api) {
  const handle = createStandaloneHandler(api);
  return async (method, url, status, body) => {
    const stream = Readable.from(body === undefined ? [] : [JSON.stringify(body)]);
    const req = Object.assign(stream, { method, url, headers: {} });
    let code, result;
    await handle(req, { writeHead(value) { code = value; }, end(data) { result = data; } });
    assert.equal(code, status);
    return JSON.parse(result);
  };
}

test("standalone favicon and POST origin checks cover loopback and isolated previews", async t => {
  const handler = createStandaloneHandler({ model: () => ({ ok: true }) });
  const listener = createServer(handler).listen(0, "127.0.0.1");
  t.after(() => closeServer(listener));
  await once(listener, "listening");
  const port = listener.address().port;
  const base = "http://127.0.0.1:" + port;
  const icon = await fetch(base + "/favicon.ico");
  assert.equal(icon.status, 204);
  assert.equal(await icon.text(), "");

  const client = { "X-Astra-Client": "workbench" };
  const crossSite = { ...client, "Sec-Fetch-Site": "cross-site" };
  async function post(status, headers) {
    const response = await fetch(base + "/api/model", { method: "POST", headers, body: "{}" });
    assert.equal(response.status, status, JSON.stringify(headers));
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), null);
    assert.deepEqual(await response.json(), status === 200 ? { ok: true } : { ok: false, error: "Invalid origin" });
  }
  await post(200, {});
  await post(200, { Origin: base });
  await post(200, { Origin: "http://localhost:" + port });
  await post(403, { Origin: "http://localhost:" + (port - 1), ...client });
  await post(403, { Origin: "null" });
  await post(403, { Origin: "null", "X-Astra-Client": "other" });
  await post(200, { Origin: "null", ...client });
  await post(403, { Origin: "null", ...crossSite });
  for (const Origin of ["https://antigravity.google.com", "https://antigravity.google"]) {
    await post(403, { Origin });
    await post(200, { Origin, ...client });
    await post(200, { Origin, ...crossSite });
  }
  for (const Origin of ["https://evil.example", "https://antigravity.google.com.evil.example"]) {
    await post(403, { Origin });
    await post(403, { Origin, ...client });
  }
});

test("standalone routes expose GET settings and POST save-settings on distinct paths", async t => {
  const { api, file } = modelFixture(t);
  const request = standaloneRequest(api);
  await request("POST", "/api/settings", 405, { reset_efforts: true });
  await request("GET", "/api/save-settings", 405);
  await request("POST", "/api/save-settings", 400, { efforts: { ["__proto__"]: "high" } });
  await request("POST", "/api/save-settings", 400, { model: "ok", ["__proto__"]: null });
  await request("POST", "/api/save-settings?model=bad", 400, []);
  assert.equal(fs.existsSync(file), false);
  const efforts = { plan: "ultra" };
  await request("POST", "/api/save-settings", 200, { model: "custom", efforts });
  const settings = await request("GET", "/api/settings", 200);
  assert.equal(settings.selected_model, "custom");
  assert.deepEqual(settings.saved_efforts, efforts);
  assert.deepEqual(settings.efforts, { ...defaultEfforts, ...efforts });
  assert.deepEqual((await request("GET", "/api/board", 200)).efforts, settings.efforts);
});

const defaultRepository = "https://github.com/1017293270/codex_working";

function updateFixture(t) {
  const f = fixture(t);
  const pluginRoot = fs.realpathSync(f.root);
  const manifest = path.join(pluginRoot, "plugin.json");
  const writeManifest = options => fs.writeFileSync(manifest,
    JSON.stringify({ name: "astra-architect", version: "2.4.0", ...options }));
  writeManifest();
  const previous = process.env.ASTRA_UPDATE_BRANCH;
  delete process.env.ASTRA_UPDATE_BRANCH;
  t.after(() => {
    if (previous === undefined) delete process.env.ASTRA_UPDATE_BRANCH;
    else process.env.ASTRA_UPDATE_BRANCH = previous;
  });
  return { ...f, pluginRoot, manifest, writeManifest };
}

test("GET update-check compares numeric versions and prereleases against the local manifest", async t => {
  const { pluginRoot } = updateFixture(t);
  t.mock.method(Date, "now", () => 1797825000123);
  const urls = [];
  let version;
  const request = standaloneRequest(createWorkbenchApi({ pluginRoot, fetchImpl: async url => {
    urls.push(url);
    return Response.json({ version });
  } }));
  await request("POST", "/api/update-check", 405);
  for (const [latest, newer] of [["2.5.0", true], ["2.10.0", true], ["2.4.0", false],
    ["2.3.9", false], ["v3.0.0-beta.1", true], ["2.4.0-rc.1", false], ["2.4.0+build.7", false]]) {
    version = latest;
    assert.deepEqual(await request("GET", "/api/update-check?force=1", 200), {
      ok: true, current_version: "2.4.0", latest_version: latest, has_update: newer, changelog: [],
      check_failed: false, error: "", updating: false, checked_at: 1797825000, repository: defaultRepository,
    });
  }
  assert.deepEqual([...new Set(urls)], ["https://raw.githubusercontent.com/1017293270/codex_working/main/plugin.json"]);
});

test("GET update-check trims at most six nonempty changelog strings from the remote manifest", async t => {
  const { pluginRoot, writeManifest } = updateFixture(t);
  writeManifest({ changelog: ["local only"] });
  let changelog = [false, "  First  ", " \n ", null, 123, { value: "skip" }, " " + "x".repeat(170),
    " 三 ", "", "4", "5", " 6\n", "7"];
  const fetchImpl = async url => url.startsWith("https://api.github.com/")
    ? Response.json({ version: "2.5.0", changelog }) : new Response(null, { status: 503 });
  const request = standaloneRequest(createWorkbenchApi({ pluginRoot, fetchImpl }));
  const check = (query = "") => request("GET", "/api/update-check" + query, 200);
  const expected = ["First", "x".repeat(160), "三", "4", "5", "6"];
  assert.deepEqual((await check()).changelog, expected);
  changelog = "wrong type";
  assert.deepEqual((await check()).changelog, expected);
  assert.deepEqual((await check("?force=1")).changelog, []);
});

test("update-check caches successes per plugin and branch for ten minutes and accepts both force values", async t => {
  const { pluginRoot, workspace, writeManifest, manifest } = updateFixture(t);
  writeManifest({ repository: "https://github.com/team-x/astra.test.git/", version: "2.5.0-rc.2" });
  let clock = 1797825000123, count = 0;
  t.mock.method(Date, "now", () => clock);
  const fetchImpl = async () => Response.json({ version: "2.5.0-rc." + ++count });
  const request = standaloneRequest(createWorkbenchApi({ pluginRoot, fetchImpl }));
  const check = (suffix = "") => request("GET", "/api/update-check" + suffix, 200);
  const initial = await check();
  assert.equal(initial.repository, "https://github.com/team-x/astra.test");
  assert.equal(initial.has_update, false);
  clock += 599999;
  assert.deepEqual(await check("?force=0"), initial);
  clock++;
  assert.equal((await check()).latest_version, "2.5.0-rc.2");
  assert.equal((await check("?force=1")).latest_version, "2.5.0-rc.3");
  assert.equal((await check("?force=true")).latest_version, "2.5.0-rc.4");
  assert.equal((await check()).has_update, true);
  process.env.ASTRA_UPDATE_BRANCH = "feature/testing";
  assert.equal((await check()).latest_version, "2.5.0-rc.5");
  fs.copyFileSync(manifest, path.join(workspace, "plugin.json"));
  const other = createWorkbenchApi({ pluginRoot: workspace, fetchImpl });
  assert.equal((await other.updateCheck()).latest_version, "2.5.0-rc.6");
  delete process.env.ASTRA_UPDATE_BRANCH;
  assert.equal((await check()).latest_version, "2.5.0-rc.4");
  assert.equal(count, 6);
});

test("update-check falls back once to raw GitHub API content with an encoded branch and a timeout", async t => {
  const { pluginRoot, writeManifest } = updateFixture(t);
  writeManifest({ repository: "https://github.com/sample_owner/my.repo.git" });
  process.env.ASTRA_UPDATE_BRANCH = "release/2.5";
  for (const fail of [() => { throw new Error("offline"); }, () => new Response(null, { status: 503 }),
    () => new Response("invalid JSON")]) {
    const calls = [];
    const api = createWorkbenchApi({ pluginRoot, fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return calls.length === 1 ? fail() : Response.json({ version: "2.5.0" });
    } });
    assert.equal((await api.updateCheck({ force: "true" })).has_update, true);
    assert.deepEqual(calls.map(c => c.url), [
      "https://raw.githubusercontent.com/sample_owner/my.repo/release/2.5/plugin.json",
      "https://api.github.com/repos/sample_owner/my.repo/contents/plugin.json?ref=release%2F2.5",
    ]);
    for (const { options } of calls) assert.ok(options.signal instanceof AbortSignal);
    assert.deepEqual(calls[1].options.headers, {
      Accept: "application/vnd.github.raw+json", "User-Agent": "astra-architect-workbench",
    });
  }
});

test("update-check uses curl once after both default fetches fail and skips it for injected fetch or Windows", async t => {
  const { pluginRoot } = updateFixture(t);
  const calls = [];
  const offline = async url => {
    calls.push(url);
    throw new Error("offline");
  };
  t.mock.method(globalThis, "fetch", offline);
  const exec = t.mock.method(childProcess, "execFile", (command, args, options, done) => {
    calls.push([command, ...args]);
    done(null, JSON.stringify({ version: "2.5.0", changelog: ["  From curl  "] }));
  });
  const platform = process.platform;
  t.after(() => Object.defineProperty(process, "platform", { value: platform }));
  Object.defineProperty(process, "platform", { value: "win32" });
  assert.equal((await createWorkbenchApi({ pluginRoot }).updateCheck()).check_failed, true);
  Object.defineProperty(process, "platform", { value: "darwin" });
  const injected = createWorkbenchApi({ pluginRoot, fetchImpl: offline });
  assert.equal((await injected.updateCheck()).check_failed, true);
  assert.equal(exec.mock.callCount(), 0);
  assert.equal(calls.length, 4);
  calls.length = 0;
  const api = createWorkbenchApi({ pluginRoot });
  const result = await api.updateCheck();
  const raw = "https://raw.githubusercontent.com/1017293270/codex_working/main/plugin.json";
  assert.deepEqual(calls, [raw, "https://api.github.com/repos/1017293270/codex_working/contents/plugin.json?ref=main",
    ["curl", "-fsSL", "--max-time", "6", raw]]);
  assert.equal(result.has_update, true);
  assert.deepEqual(result.changelog, ["From curl"]);
  exec.mock.mockImplementation((command, args, options, done) => done(new Error("offline")));
  const failed = await api.updateCheck({ force: "1" });
  assert.equal(failed.check_failed, true);
  assert.deepEqual(failed.changelog, []);
  assert.equal(exec.mock.callCount(), 2);
});

test("update-check returns HTTP 200 without caching network, JSON or version errors", async t => {
  const { pluginRoot, manifest } = updateFixture(t);
  t.mock.method(Date, "now", () => 1797825000000);
  const failed = { ok: true, current_version: "2.4.0", latest_version: "", has_update: false, changelog: [],
    check_failed: true, error: "检查更新失败，请检查网络连接", updating: false,
    checked_at: 1797825000, repository: defaultRepository };
  let calls = 0, respond;
  const request = standaloneRequest(createWorkbenchApi({ pluginRoot, fetchImpl: async () => {
    calls++;
    return respond();
  } }));
  const check = () => request("GET", "/api/update-check", 200);
  respond = () => { throw new Error("offline"); };
  assert.deepEqual(await check(), failed);
  assert.equal(calls, 2);
  respond = () => new Response("broken");
  assert.deepEqual(await check(), failed);
  assert.equal(calls, 4);
  for (const version of [null, 3, "3.4", "3.4.1x", "3.4.0-rc.01", "3.4.0-test_1"]) {
    respond = () => Response.json({ version });
    assert.deepEqual(await check(), failed);
  }
  respond = () => Response.json({ version: "2.5.0" });
  assert.equal((await check()).has_update, true);
  fs.writeFileSync(manifest, "{");
  assert.deepEqual(await check(), { ...failed, current_version: "" });
});

test("update-check rejects invalid repositories and branches before fetching", async t => {
  const { pluginRoot, writeManifest } = updateFixture(t);
  const fetchImpl = t.mock.fn(async () => Response.json({ version: "2.5.0" }));
  const api = createWorkbenchApi({ pluginRoot, fetchImpl });
  for (const repository of ["http://github.com/me/repo", "https://github.com.example/me/repo",
    "https://github.com/me/repo?ref=abc", "https://github.com/../repo", "file:///tmp/test", "", null, [defaultRepository]]) {
    writeManifest({ repository });
    const result = await api.updateCheck();
    assert.equal(result.check_failed, true);
    assert.equal(result.current_version, "2.4.0");
    assert.equal(result.has_update, false);
  }
  writeManifest();
  for (const branch of ["feature/../main", "bad..name", "branch;test", "x".repeat(81)]) {
    process.env.ASTRA_UPDATE_BRANCH = branch;
    assert.equal((await api.updateCheck()).check_failed, true);
  }
  assert.equal(fetchImpl.mock.callCount(), 0);
});

test("POST update serializes requests per canonical plugin root and releases the lock after failure", async t => {
  const { pluginRoot } = updateFixture(t);
  let rejectUpdate;
  const pending = new Promise((_, reject) => { rejectUpdate = reject; });
  const applyUpdate = t.mock.fn(() => pending);
  const fetchImpl = async () => Response.json({ version: "2.5.0" });
  const api = createWorkbenchApi({ pluginRoot, fetchImpl, applyUpdate });
  const request = standaloneRequest(api);
  await request("GET", "/api/update", 405);
  assert.equal((await api.updateCheck()).updating, false);
  const first = api.update();
  assert.equal((await api.updateCheck()).updating, true);
  assert.deepEqual(await request("POST", "/api/update", 409), { ok: false, error: "正在更新中，请稍候" });
  const second = createWorkbenchApi({ pluginRoot: path.join(pluginRoot, "."), fetchImpl, applyUpdate });
  checkError(await second.update(), 409, "正在更新中，请稍候");
  assert.equal(applyUpdate.mock.callCount(), 1);
  rejectUpdate(new Error("offline"));
  checkError(await first, 502, "更新失败：offline");
  assert.equal((await api.updateCheck()).updating, false);
  applyUpdate.mock.mockImplementation(() => ({ version: "2.5.0" }));
  assert.deepEqual(await request("POST", "/api/update", 200), {
    ok: true, previous_version: "2.4.0", version: "2.5.0", restarting: false, message: "已更新至 v2.5.0",
  });
});

test("POST update rejects filesystem roots, home aliases and invalid sources before installation", async t => {
  const { pluginRoot, writeManifest, root } = updateFixture(t);
  const homeAlias = path.join(root, "home");
  fs.symlinkSync(os.homedir(), homeAlias, "junction");
  const applyUpdate = t.mock.fn();
  for (const dir of [path.parse(pluginRoot).root, os.homedir(), homeAlias]) {
    const api = createWorkbenchApi({ pluginRoot: dir, applyUpdate });
    checkError(await api.update(), 400, "Unsafe plugin directory");
  }
  const api = createWorkbenchApi({ pluginRoot, applyUpdate });
  writeManifest({ repository: "https://example.org/team/astra" });
  checkError(await api.update(), 502);
  writeManifest();
  process.env.ASTRA_UPDATE_BRANCH = "../other";
  checkError(await api.update(), 502);
  assert.equal(applyUpdate.mock.callCount(), 0);
});

const installedDocs = ["rules/AGENTS.md", "skills/astra-architect/SKILL.md",
  "skills/astra-architect/references/command-cookbook.md"];
const archiveExt = process.platform === "win32" ? "zip" : "tar.gz";

function installerFixture(t) {
  const f = updateFixture(t);
  f.save();
  const { pluginRoot, workspace: source } = f;
  function write(root, file, contents) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
  }
  const read = file => fs.readFileSync(path.join(pluginRoot, file), "utf8");
  write(pluginRoot, "README.md", "local readme");
  write(pluginRoot, "scripts/run-astra.mjs", "old runner");
  write(pluginRoot, "scripts/local.txt", "custom");
  write(pluginRoot, ".git/config", "local git");
  write(pluginRoot, "scripts/state/keep", "local state");
  const remote = (file, contents) => write(source, file, contents);
  remote("plugin.json", JSON.stringify({ name: "astra-architect", version: "2.5.0" }));
  for (const file of ["README.md", "LICENSE", "assets/icon.png", "tests/server.test.mjs", "scripts/run-astra.mjs",
    "sidecars/architect-workbench/server.mjs", "sidecars/architect-workbench/index.html", "state/workbench-state.json",
    ".git/config", "scripts/state/keep", "scripts/.git/config", "unmanaged.txt"]) remote(file, "remote " + file);
  for (const file of installedDocs) {
    remote(file, "<USER_HOME>/.gemini/config/plugins/astra-architect/docs\n<USER_HOME>/other\n<USER_HOME>");
  }
  function archive() {
    const file = path.join(f.root, "release." + archiveExt);
    const options = archiveExt === "zip" ? ["-a", "-cf"] : ["-czf"];
    childProcess.execFileSync("tar", [...options, file, "-C", f.root, path.basename(source)]);
    return fs.readFileSync(file);
  }
  // Even unexpected fallback paths must never contact a remote repository.
  const git = t.mock.fn((args, options, done) => done(new Error("offline")));
  const execFile = childProcess.execFile;
  t.mock.method(childProcess, "execFile", (command, args, options, done) => {
    if (command === "git") return git(args, options, done);
    if (command === "curl") return done(new Error("Unexpected network access"));
    return execFile(command, args, options, done);
  });
  return { ...f, source, read, remote, archive, git };
}

test("POST update installs a real archive, preserves state and Git, invalidates checks and schedules restart", async t => {
  const { pluginRoot, read, file, archive, git } = installerFixture(t);
  const before = fs.readFileSync(file);
  const stat = fs.statSync(file);
  const release = archive();
  const onUpdated = t.mock.fn();
  const urls = [];
  const api = createWorkbenchApi({ pluginRoot, onUpdated, fetchImpl: async (url, options) => {
    urls.push(url);
    assert.ok(options.signal instanceof AbortSignal);
    return url.endsWith("plugin.json") ? Response.json({ version: "2.5.0" }) : new Response(release);
  } });
  const request = standaloneRequest(api);
  assert.equal((await api.updateCheck()).has_update, true);
  const [result, conflict] = await Promise.all([
    request("POST", "/api/update", 200, { repository: "https://example.org/bad", branch: "other" }),
    request("POST", "/api/update", 409, {}),
  ]);
  assert.deepEqual(conflict, { ok: false, error: "正在更新中，请稍候" });
  assert.deepEqual(result, { ok: true, previous_version: "2.4.0", version: "2.5.0",
    restarting: true, message: "已更新至 v2.5.0" });
  assert.equal(onUpdated.mock.callCount(), 1);
  assert.equal(git.mock.callCount(), 0);
  for (const name of ["README.md", "LICENSE", "assets/icon.png", "scripts/run-astra.mjs",
    "sidecars/architect-workbench/server.mjs", "sidecars/architect-workbench/index.html", "tests/server.test.mjs"]) {
    assert.equal(read(name), "remote " + name);
  }
  assert.equal(JSON.parse(read("plugin.json")).version, "2.5.0");
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(fs.statSync(file).ino, stat.ino);
  assert.equal(fs.statSync(file).mtimeMs, stat.mtimeMs);
  assert.equal(read(".git/config"), "local git");
  assert.equal(read("scripts/state/keep"), "local state");
  assert.equal(read("scripts/local.txt"), "custom");
  assert.equal(fs.existsSync(path.join(pluginRoot, "scripts/.git")), false);
  assert.equal(fs.existsSync(path.join(pluginRoot, "unmanaged.txt")), false);
  const home = os.homedir().replaceAll("\\", "/");
  for (const doc of installedDocs) assert.equal(read(doc), pluginRoot.replaceAll("\\", "/") + "/docs\n" + home + "/other\n" + home);
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(pluginRoot, "scripts/run-astra.mjs")).mode & 0o777, 0o755);
  const after = await api.updateCheck();
  assert.equal(after.current_version, "2.5.0");
  assert.equal(after.has_update, false);
  assert.equal(after.updating, false);
  const raw = "https://raw.githubusercontent.com/1017293270/codex_working/main/plugin.json";
  assert.deepEqual(urls, [raw, defaultRepository + "/archive/refs/heads/main." + archiveExt, raw]);
});

test("POST update rejects incomplete archives and invalid manifests before changing installed files", async t => {
  const { pluginRoot, read, source, remote, archive, git } = installerFixture(t);
  const onUpdated = t.mock.fn();
  const original = ["plugin.json", "README.md", "scripts/run-astra.mjs", "state/workbench-state.json", ".git/config"];
  const before = original.map(read);
  let release;
  const api = createWorkbenchApi({ pluginRoot, onUpdated, fetchImpl: async () => new Response(release) });
  async function expectFailure() {
    release = archive();
    const entries = fs.readdirSync(pluginRoot);
    const result = await api.update();
    checkError(result, 502);
    assert.match(JSON.parse(result.body).error, /^更新失败：.+/);
    assert.deepEqual(fs.readdirSync(pluginRoot), entries);
    assert.deepEqual(original.map(read), before);
  }
  for (const manifest of ["{", '{"name":"other","version":"2.5.0"}', '{"name":"astra-architect","version":"v2.5.0"}',
    '{"name":"astra-architect","version":["2.5.0"]}']) {
    remote("plugin.json", manifest);
    await expectFailure();
  }
  remote("plugin.json", '{"name":"astra-architect","version":"2.5.0"}');
  for (const name of ["LICENSE", "assets", installedDocs[2], "sidecars/architect-workbench/index.html"]) {
    const target = path.join(source, name);
    fs.renameSync(target, target + ".missing");
    await expectFailure();
    fs.renameSync(target + ".missing", target);
  }
  assert.equal(onUpdated.mock.callCount(), 0);
  assert.equal(git.mock.callCount(), 0);
});

test("POST update rolls back replacements instead of following a destination link into state", async t => {
  const { pluginRoot, stateDir, read, archive } = installerFixture(t);
  const release = archive();
  const onUpdated = t.mock.fn();
  const linked = path.join(pluginRoot, "sidecars");
  fs.symlinkSync(stateDir, linked, "junction");
  const entries = fs.readdirSync(pluginRoot);
  const state = read("state/workbench-state.json");
  const api = createWorkbenchApi({ pluginRoot, onUpdated, fetchImpl: async () => new Response(release) });
  checkError(await api.update(), 502);
  assert.equal(onUpdated.mock.callCount(), 0);
  assert.deepEqual(fs.readdirSync(pluginRoot), entries);
  assert.equal(JSON.parse(read("plugin.json")).version, "2.4.0");
  assert.equal(read("scripts/run-astra.mjs"), "old runner");
  assert.equal(read("scripts/state/keep"), "local state");
  assert.equal(read("state/workbench-state.json"), state);
  assert.equal(fs.existsSync(path.join(stateDir, "architect-workbench")), false);
  assert.ok(fs.lstatSync(linked).isSymbolicLink());
});

test("POST update keeps a locked destination intact and rolls back earlier files on a rename error", async t => {
  const { pluginRoot, read, archive } = installerFixture(t);
  const release = archive();
  const before = fs.readdirSync(pluginRoot);
  const state = read("state/workbench-state.json");
  const blocked = path.join(pluginRoot, "README.md");
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === blocked) throw Object.assign(new Error("locked"), { code: "EPERM" });
    return rename(from, to);
  });
  const api = createWorkbenchApi({ pluginRoot, fetchImpl: async () => new Response(release) });
  checkError(await api.update(), 502);
  assert.equal(read("README.md"), "local readme");
  assert.equal(JSON.parse(read("plugin.json")).version, "2.4.0");
  assert.equal(read("scripts/run-astra.mjs"), "old runner");
  assert.equal(read("state/workbench-state.json"), state);
  assert.deepEqual(fs.readdirSync(pluginRoot), before);
});

test("POST update rechecks the plugin directory if it changes during download", async t => {
  const { root, manifest, stateDir, archive } = installerFixture(t);
  const release = archive();
  const pluginRoot = path.join(root, "installed");
  fs.mkdirSync(pluginRoot);
  fs.copyFileSync(manifest, path.join(pluginRoot, "plugin.json"));
  const before = fs.readdirSync(stateDir);
  const api = createWorkbenchApi({ pluginRoot, fetchImpl: async () => {
    fs.renameSync(pluginRoot, pluginRoot + ".old");
    fs.symlinkSync(stateDir, pluginRoot, "junction");
    return new Response(release);
  } });
  checkError(await api.update(), 502);
  assert.deepEqual(fs.readdirSync(stateDir), before);
});

test("POST update falls back to a noninteractive shallow clone after extraction or download failure", async t => {
  const { pluginRoot, writeManifest, source, read, git } = installerFixture(t);
  process.env.ASTRA_UPDATE_BRANCH = "feature/updates";
  git.mock.mockImplementation((args, options, done) => {
    fs.cpSync(source, args.at(-1), { recursive: true });
    done(null);
  });
  for (const response of [new Response("corrupt archive"), new Response(null, { status: 503 })]) {
    writeManifest({ repository: "https://github.com/team/example.git" });
    const api = createWorkbenchApi({ pluginRoot, fetchImpl: async () => response });
    assert.deepEqual(await api.update(), { ok: true, previous_version: "2.4.0", version: "2.5.0",
      restarting: false, message: "已更新至 v2.5.0" });
    const [args, options] = git.mock.calls.at(-1).arguments;
    assert.deepEqual(args.slice(0, -1), ["clone", "--depth", "1", "--branch", "feature/updates",
      "--", "https://github.com/team/example.git"]);
    assert.equal(options.env.GIT_TERMINAL_PROMPT, "0");
    assert.equal(fs.existsSync(path.dirname(args.at(-1))), false);
    assert.equal(read("scripts/run-astra.mjs"), "remote scripts/run-astra.mjs");
    assert.equal(read(".git/config"), "local git");
  }
  assert.equal(git.mock.callCount(), 2);
});

test("POST update tries bounded curl before Git only for the default non-Windows fetch",
  { skip: process.platform === "win32" }, async t => {
  const { pluginRoot, archive, git, read } = installerFixture(t);
  const release = archive();
  const offline = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  const curlFallback = t.mock.fn(async args => fs.writeFileSync(args.at(-2), release));
  const api = createWorkbenchApi({ pluginRoot, curlFallback });
  assert.equal((await api.update()).version, "2.5.0");
  assert.equal(read("scripts/run-astra.mjs"), "remote scripts/run-astra.mjs");
  assert.equal(offline.mock.callCount(), 1);
  assert.equal(git.mock.callCount(), 0);
  assert.equal(curlFallback.mock.callCount(), 1);
  const [args] = curlFallback.mock.calls[0].arguments;
  const file = args.at(-2);
  assert.deepEqual(args, ["-fsSL", "--max-time", "25", "--max-filesize", "26214400", "-o", file,
    defaultRepository + "/archive/refs/heads/main.tar.gz"]);
  assert.equal(path.basename(file), "archive.tar.gz");
  assert.equal(fs.existsSync(path.dirname(file)), false);
  curlFallback.mock.mockImplementation(async () => { throw new Error("offline"); });
  checkError(await api.update(), 502);
  assert.equal(curlFallback.mock.callCount(), 2);
  assert.equal(git.mock.callCount(), 1);
  checkError(await createWorkbenchApi({ pluginRoot, fetchImpl: offline, curlFallback }).update(), 502);
  assert.equal(curlFallback.mock.callCount(), 2);
  assert.equal(git.mock.callCount(), 2);
});

test("POST update keeps archive redirect and size checks when curl is available", async t => {
  const { pluginRoot, git } = installerFixture(t);
  let response;
  t.mock.method(globalThis, "fetch", async () => response);
  const curlFallback = t.mock.fn(async () => { throw new Error("offline"); });
  const api = createWorkbenchApi({ pluginRoot, curlFallback });
  for (response of [
    new Response(null, { status: 302, headers: { location: "https://example.org/archive" } }),
    new Response(null, { status: 302, headers: { location: "invalid" } }),
    new Response(null, { headers: { "content-length": "26214401" } }),
    new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new Uint8Array(26214401));
      controller.close();
    } })),
  ]) checkError(await api.update(), 502);
  assert.equal(curlFallback.mock.callCount(), 0);
  assert.equal(git.mock.callCount(), 4);
});

test("POST update stops oversized downloads with or without content-length and cleans failed attempts", async t => {
  const { pluginRoot, git, read } = installerFixture(t);
  const chunk = new Uint8Array(1024 * 1024);
  for (const headers of [{ "content-length": "26214401" }, {}]) {
    let sent = 0, cancelled = false;
    const body = new ReadableStream({
      pull(controller) {
        if (++sent <= 32) controller.enqueue(chunk);
        else controller.close();
      },
      cancel() { cancelled = true; },
    });
    const api = createWorkbenchApi({ pluginRoot, fetchImpl: async () => new Response(body, { headers }) });
    checkError(await api.update(), 502);
    assert.equal(cancelled, true);
    assert.ok(sent <= (headers["content-length"] ? 1 : 27));
    assert.equal(fs.existsSync(path.dirname(git.mock.calls.at(-1).arguments[0].at(-1))), false);
    assert.equal(read("README.md"), "local readme");
  }
});

test("Windows update follows GitHub's archive redirect and expands the zip with noninteractive PowerShell", async t => {
  const { pluginRoot, source, read } = installerFixture(t);
  const platform = process.platform;
  Object.defineProperty(process, "platform", { value: "win32" });
  t.after(() => Object.defineProperty(process, "platform", { value: platform }));
  const urls = [];
  const location = "https://codeload.github.com/1017293270/codex_working/zip/refs/heads/main";
  const fetchImpl = async url => {
    urls.push(url);
    return url === location ? new Response("zip bytes") : new Response(null, { status: 302, headers: { location } });
  };
  const expand = t.mock.method(childProcess, "execFile", (command, args, { env }, done) => {
    if (command !== "powershell") return done(new Error("Unexpected command"));
    assert.equal(fs.readFileSync(env.ASTRA_ARCHIVE, "utf8"), "zip bytes");
    fs.cpSync(source, path.join(env.ASTRA_EXTRACT, "repo-main"), { recursive: true });
    done(null);
  });
  assert.equal((await createWorkbenchApi({ pluginRoot, fetchImpl }).update()).version, "2.5.0");
  assert.deepEqual(urls, [defaultRepository + "/archive/refs/heads/main.zip", location]);
  const [command, args, { env }] = expand.mock.calls[0].arguments;
  assert.equal(command, "powershell");
  assert.deepEqual(args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-Command"]);
  assert.match(args[3], /^Expand-Archive -LiteralPath /);
  assert.equal(fs.existsSync(env.ASTRA_ARCHIVE), false);
  assert.equal(read("README.md"), "remote README.md");
});

test("settings and board merge only valid saved efforts without changing legacy model responses", t => {
  const { api, root, state, save, file } = modelFixture(t);
  fs.writeFileSync(path.join(root, "config.toml"), 'model = "configured"\n');
  const defaults = { ...api.models(), efforts: defaultEfforts, saved_efforts: {}, default_efforts: defaultEfforts,
    service_tier: "default", default_service_tier: "default", models_by_category: {},
    effort_levels: ["low", "medium", "high", "xhigh", "max", "ultra"] };
  assert.deepEqual(api.settings(), defaults);
  assert.deepEqual(api.board().efforts, defaultEfforts);
  assert.equal(fs.existsSync(file), false);
  state.settings = { model: "saved", efforts: { review: "ultra", debug: "high", plan: "invalid",
    resume: null, extra: "low", constructor: "medium" } };
  save();
  const saved_efforts = { review: "ultra", debug: "high" };
  const efforts = { ...defaultEfforts, ...saved_efforts };
  assert.deepEqual(api.settings(), { ...defaults, ...api.models(), efforts, saved_efforts });
  assert.equal(api.settings().selected_model, "saved");
  assert.deepEqual(api.board().efforts, efforts);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), state);
});

test("settings and board expose only valid model overrides and service tiers from version 1 state", t => {
  const { api, state, save, file } = modelFixture(t);
  const legacy = api.models();
  for (const settings of [
    undefined,
    { service_tier: "fast", models_by_category: ["invalid"] },
    { service_tier: "priority", models_by_category: { plan: "Plan_v2.0", execute: "x".repeat(80),
      review: "bad/name", debug: ["bad"], resume: " padded ", lane: "unused", constructor: "ignored" } },
  ]) {
    state.settings = settings;
    save();
    const before = fs.readFileSync(file);
    const current = api.settings();
    assert.equal(current.default_service_tier, "default");
    const priority = settings?.service_tier === "priority";
    for (const result of [current, api.board()]) {
      assert.equal(result.service_tier, priority ? "priority" : "default");
      assert.deepEqual(result.models_by_category, priority ? { plan: "Plan_v2.0", execute: "x".repeat(80) } : {});
    }
    assert.deepEqual(api.models(), legacy);
    assert.deepEqual(fs.readFileSync(file), before);
  }
});

test("saveSettings combines model and partial overrides, clears keys and resets before applying replacements", async t => {
  const { api, state, file, save } = modelFixture(t);
  state.settings = { model: "old", extra: { keep: true }, efforts: { review: "low", debug: "max" } };
  save();
  let revision = state.revision;
  async function update(data, saved_efforts, selected_model = "new-2.0") {
    const efforts = { ...defaultEfforts, ...saved_efforts };
    assert.deepEqual(await api.saveSettings(data), { ok: true, selected_model, efforts, saved_efforts,
      service_tier: "default", models_by_category: {} });
    const saved = JSON.parse(fs.readFileSync(file));
    assert.equal(saved.revision, ++revision);
    assert.deepEqual(saved.settings.extra, state.settings.extra);
    assert.deepEqual(saved.settings.efforts ?? {}, saved_efforts);
    assert.equal(saved.settings.model, selected_model);
    assert.deepEqual(api.settings().saved_efforts, saved_efforts);
    assert.deepEqual(api.board().efforts, efforts);
  }
  await update({ model: " new-2.0 ", efforts: { plan: "xhigh", review: "medium" } },
    { plan: "xhigh", review: "medium", debug: "max" });
  await update({ efforts: { plan: null, debug: "", execute: "low" }, reset_efforts: false },
    { review: "medium", execute: "low" });
  await update({ reset_efforts: true, efforts: { resume: "ultra" } }, { resume: "ultra" });
  await update({ model: "other" }, { resume: "ultra" }, "other");
  await update({ reset_efforts: true }, {}, "other");
});

test("saveSettings updates the tier and sparse category models together or independently", async t => {
  const { api, file, state, save } = modelFixture(t);
  const request = standaloneRequest(api);
  state.settings = { model: "global", extra: "keep", efforts: { review: "max" } };
  save();
  let revision = state.revision;
  async function update(data, service_tier, models_by_category) {
    const saved_efforts = { review: "max" };
    const result = await request("POST", "/api/save-settings", 200, data);
    assert.deepEqual(result, { ok: true, selected_model: "global", saved_efforts,
      efforts: { ...defaultEfforts, ...saved_efforts }, service_tier, models_by_category });
    const saved = JSON.parse(fs.readFileSync(file));
    assert.equal(saved.version, 1);
    assert.equal(saved.revision, ++revision);
    assert.deepEqual(saved.settings, { ...state.settings, service_tier,
      ...(Object.keys(models_by_category).length ? { models_by_category } : {}) });
    for (const route of ["/api/settings", "/api/board"]) {
      const view = await request("GET", route, 200);
      assert.equal(view.service_tier, service_tier);
      assert.deepEqual(view.models_by_category, models_by_category);
    }
  }
  await update({ service_tier: "priority", models_by_category: { review: "  review.1 ", plan: "plan-v2" } },
    "priority", { review: "review.1", plan: "plan-v2" });
  await update({ models_by_category: { plan: null, execute: "e", resume: "r" }, reset_models_by_category: false },
    "priority", { review: "review.1", execute: "e", resume: "r" });
  await update({ service_tier: "default" }, "default", { review: "review.1", execute: "e", resume: "r" });
  await update({ reset_models_by_category: true, models_by_category: { debug: "d" } }, "default", { debug: "d" });
  await update({ models_by_category: { debug: "" } }, "default", {});
  await update({ models_by_category: { plan: "x" } }, "default", { plan: "x" });
  await update({ reset_models_by_category: true }, "default", {});
});

test("saveSettings rejects invalid fields and prototype keys before any disk access or lock", async t => {
  const { api, file, save } = modelFixture(t);
  save();
  const before = fs.readFileSync(file);
  const mkdir = t.mock.method(fs, "mkdirSync");
  const write = t.mock.method(fs, "writeFileSync");
  const read = t.mock.method(fs, "readFileSync");
  for (const data of [
    undefined, null, [], 123, "model", {}, { reset_efforts: false }, { model: "ok", unknown: true },
    { efforts: {} }, { models_by_category: {} }, { reset_models_by_category: false },
    { reset_efforts: false, reset_models_by_category: false, efforts: {}, models_by_category: {} },
    ...[undefined, null, "fast", " priority ", "", 1, true, ["priority"]].map(service_tier => ({ service_tier, model: "ok" })),
    ...[undefined, null, 1, "true", []].map(reset_models_by_category => ({ reset_models_by_category, model: "ok" })),
    ...[undefined, null, [], "bad", 1, false, new Date(), Object.create({ debug: "x" }), { review: " " },
      { lane: "model" }, { debug: "bad/name" }, { plan: "x".repeat(81) }, { review: [] }, { execute: undefined },
      { resume: false }, { constructor: "ok" }, { prototype: null }, { toString: "" }, { ["__proto__"]: "ok" },
    ].map(models_by_category => ({ models_by_category, reset_models_by_category: true, service_tier: "priority" })),
    { model: "ok", efforts: { plan: "max", debug: "bad" } }, { reset_efforts: true, efforts: null },
    ...[undefined, null, 1, "true", []].map(reset_efforts => ({ model: "ok", reset_efforts })),
    ...[undefined, null, 123, ["x"], "", "  ", "a/b", "a b", "x".repeat(81)].map(model => ({ model, efforts: {} })),
    ...[undefined, null, [], "low", 1, false, new Date(), Object.create({ plan: "low" }),
      { lane: "high" }, { debug: " " }, { plan: "HIGH" }, { review: [] }, { resume: false }, { execute: undefined },
      { constructor: "low" }, { prototype: "low" }, { toString: "medium" }, JSON.parse('{"__proto__":"high"}'),
    ].map(efforts => ({ efforts, model: "valid" })),
    JSON.parse('{"model":"valid","__proto__":{"reset_efforts":true}}'),
  ]) checkError(await api.saveSettings(data), 400);
  assert.equal(mkdir.mock.callCount(), 0);
  assert.equal(write.mock.callCount(), 0);
  assert.equal(read.mock.callCount(), 0);
  assert.deepEqual(fs.readFileSync(file), before);
});

test("saveSettings merges updates made by another writer while waiting for the shared lock", async t => {
  const { api, state, file, save } = modelFixture(t);
  save();
  fs.writeFileSync(file + ".lock", "");
  const pending = api.saveSettings({ efforts: { review: "max" } });
  state.revision++;
  state.settings = { model: "concurrent", efforts: { execute: "low" }, unrelated: 42 };
  state.conversations.a.title = "concurrent writer";
  state.runs["run-r"].tokens.total++;
  save();
  fs.unlinkSync(file + ".lock");
  const saved_efforts = { execute: "low", review: "max" };
  assert.deepEqual(await pending, { ok: true, selected_model: "concurrent", saved_efforts,
    service_tier: "default", models_by_category: {},
    efforts: { ...defaultEfforts, ...saved_efforts } });
  const saved = JSON.parse(fs.readFileSync(file));
  assert.deepEqual(saved.settings, { ...state.settings, efforts: saved_efforts });
  assert.deepEqual(saved.conversations, state.conversations);
  assert.deepEqual(saved.runs, state.runs);
  assert.equal(saved.active_conv_id, state.active_conv_id);
  assert.equal(saved.revision, state.revision + 1);
  assert.equal(fs.existsSync(file + ".lock"), false);
});

test("saveSettings initializes a new workbench with the effective model and no saved model", async t => {
  const { root } = modelFixture(t);
  fs.writeFileSync(path.join(root, "config.toml"), 'model = "from-config"\n');
  const stateDir = path.join(root, "new-state");
  const api = createWorkbenchApi({ stateDir });
  const efforts = { debug: "xhigh" };
  assert.deepEqual(await api.saveSettings({ efforts }), { ok: true, selected_model: "from-config",
    service_tier: "default", models_by_category: {},
    efforts: { ...defaultEfforts, ...efforts }, saved_efforts: efforts });
  const saved = JSON.parse(fs.readFileSync(path.join(stateDir, "workbench-state.json")));
  assert.equal(saved.version, 1);
  assert.equal(saved.revision, 1);
  assert.deepEqual(saved.settings, { efforts });
  assert.deepEqual(saved.conversations, {});
  assert.deepEqual(saved.runs, {});
  assert.deepEqual(await api.model({ model: "legacy" }), { ok: true, selected_model: "legacy" });
  assert.deepEqual(api.settings().saved_efforts, efforts);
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

test("board counts stale runs and aggregates token usage only after filtering and the 60-run cap", async t => {
  const { api, run, state, save } = fixture(t);
  const request = standaloneRequest(api);
  run.tokens = { input: 2, cached: 1, output: 3, total: 5 };
  state.runs["run-old"] = { run_id: "run-old", conv_id: "a", started_at: 1, status: "running",
    tokens: { input: 4, output: 1, total: 5 } };
  for (let i = 0; i < 61; i++) {
    const id = "run-b" + i;
    state.runs[id] = { run_id: id, conv_id: "b", started_at: i + 20, status: "running",
      tokens: { input: 1, cached: 2, output: 2, total: 3 } };
  }
  save();
  const selected = await request("GET", "/api/board", 200);
  assert.equal(selected.stale_count, 1);
  assert.deepEqual(selected.summary, { running: 0, done: 1, error: 0, cancelled: 0, total_tokens: 10 });
  assert.deepEqual(selected.token_stats, { input: 6, cached: 1, output: 4, total: 10, cache_hit_rate: 17 });
  const all = api.board({ all: "1" });
  assert.equal(all.stale_count, 60);
  assert.equal(all.summary.total_tokens, 180);
  assert.deepEqual(all.token_stats, { input: 60, cached: 120, output: 120, total: 180, cache_hit_rate: 100 });
  const empty = api.board({ conv: "missing" });
  assert.equal(empty.stale_count, 0);
  assert.deepEqual(empty.token_stats, { input: 0, cached: 0, output: 0, total: 0, cache_hit_rate: 0 });
  run.tokens.cached = -1;
  save();
  assert.equal(api.board().token_stats.cache_hit_rate, 0);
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

test("POST cleanup-runs removes only stale runs in scope and commits a batch once", async t => {
  const { api, state, file, run, events, save } = fixture(t);
  const request = standaloneRequest(api);
  const pathName = "/api/cleanup-runs";
  t.mock.method(childProcess, "execFileSync", (_, args) =>
    args[3] === "lstart=" ? "current" : "node /app/run-astra.mjs");
  Object.assign(run, { status: "running", runner_pid: 345, runner_lstart: "old" });
  state.runs["run-b"] = { ...run, run_id: "run-b", conv_id: "b" };
  state.runs["run-missing"] = { run_id: "run-missing", status: "running", conv_id: "a" };
  state.runs["run-active"] = { ...run, run_id: "run-active", runner_lstart: "current" };
  state.runs["run-done"] = { ...run, run_id: "run-done", status: "done" };
  fs.writeFileSync(events, "old");
  save();
  await request("GET", pathName, 405);
  assert.deepEqual(await request("POST", pathName, 200, { scope: "stale", conv_id: "a" }),
    { ok: true, removed: ["run-r", "run-missing"], count: 2 });
  const saved = JSON.parse(fs.readFileSync(file));
  assert.equal(saved.revision, state.revision + 1);
  assert.deepEqual(Object.keys(saved.runs), ["run-b", "run-active", "run-done"]);
  assert.deepEqual(saved.conversations, state.conversations);
  assert.equal(fs.existsSync(path.dirname(events)), false);
  assert.deepEqual(await api.cleanupRuns({ scope: "stale", conv_id: "*" }),
    { ok: true, removed: ["run-b"], count: 1 });
  assert.deepEqual(await api.cleanupRuns({ scope: "stale" }), { ok: true, removed: [], count: 0 });
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file)).runs), ["run-active", "run-done"]);
});

test("POST cleanup-runs validates the exact JSON shape and refuses an active task", async t => {
  const { api, run, file, save, events } = streamingFixture(t);
  const request = standaloneRequest(api);
  const route = "/api/cleanup-runs";
  const single = { run_id: run.run_id };
  const before = fs.readFileSync(file);
  await request("POST", route + "?conv_id=b", 400, { scope: "stale" });
  await request("POST", route + "?scope=stale", 400, single);
  for (const bad of [
    undefined, null, "stale", [], {}, { scope: "all" }, { scope: "stale", conv_id: 1 },
    { scope: "stale", extra: true }, { scope: "stale", ...single }, { ...single, conv_id: "a" },
    { run_id: "run-../outside" }, { run_id: 3 }, { run_id: "other" }, { ...single, ["__proto__"]: null },
  ]) await request("POST", route, 400, bad);
  checkError(await api.cleanupRuns(Object.create(single)), 400);
  await request("POST", route, 404, { run_id: "run-unknown" });
  assert.deepEqual(await request("POST", route, 409, single), { ok: false, error: "Cannot delete a running task" });
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(fs.existsSync(events), true);
  for (const status of ["done", "cancelled", "error", "running"]) {
    Object.assign(run, { status, runner_pid: null });
    save();
    assert.deepEqual(await request("POST", route, 200, single), { ok: true, removed: ["run-r"], count: 1 });
    assert.deepEqual(JSON.parse(fs.readFileSync(file)).runs, {});
    assert.equal(fs.existsSync(path.dirname(events)), false);
  }
});

test("cleanup-runs ignores symlinked run roots and never deletes linked files or artifact paths", async t => {
  const { api, stateDir, workspace, run, events, save } = fixture(t);
  const dir = path.dirname(events);
  const runs = path.join(stateDir, "runs");
  const external = path.join(workspace, "keep");
  fs.writeFileSync(external, "preserved");
  run.output_file = external;
  const cleanup = async () => {
    save();
    assert.equal((await api.cleanupRuns({ run_id: run.run_id })).count, 1);
    assert.equal(fs.readFileSync(external, "utf8"), "preserved");
  };
  fs.symlinkSync(workspace, path.join(dir, "nested"), "junction");
  await cleanup();
  assert.equal(fs.existsSync(dir), false);
  fs.symlinkSync(workspace, dir, "junction");
  await cleanup();
  assert.ok(fs.lstatSync(dir).isSymbolicLink());
  fs.renameSync(runs, runs + "-old");
  fs.mkdirSync(path.join(workspace, run.run_id));
  fs.symlinkSync(workspace, runs, "junction");
  await cleanup();
  assert.ok(fs.statSync(path.join(workspace, run.run_id)).isDirectory());
});

test("cleanup-runs preserves artifacts when the state commit loses its lock", async t => {
  const { api, file, run, events, save } = fixture(t);
  Object.assign(run, { status: "running", runner_pid: 345 });
  fs.writeFileSync(events, "untouched");
  save();
  const before = fs.readFileSync(file);
  t.mock.method(childProcess, "execFileSync", () => {
    fs.writeFileSync(file + ".lock", JSON.stringify({ token: "replacement" }));
    return "";
  });
  checkError(await api.cleanupRuns({ scope: "stale" }), 409);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(fs.readFileSync(events, "utf8"), "untouched");
});

test("POST stop-all signals only fully verified tasks in scope and commits their cancellations together", async t => {
  const { api, file, run, state, save } = fixture(t);
  const request = standaloneRequest(api);
  const route = "/api/stop-all";
  const lock = file + ".lock";
  const signals = [];
  const checked = [];
  t.mock.method(childProcess, "execFileSync", (_, args) => {
    const pid = Number(args[1]);
    checked.push(pid);
    if (args[3] === "lstart=") return "current";
    if (pid === 444) return "/bin/bash";
    if (pid === 445) throw new Error("gone");
    return pid === 101 ? "node /app/run-astra.mjs" : "/bin/codex exec";
  });
  t.mock.method(process, "kill", (pid, signal) => {
    signals.push([pid, signal, fs.existsSync(lock)]);
    if (pid === 446) throw new Error("exited");
  });
  Object.assign(run, { status: "running", runner_pid: 101, runner_lstart: "current",
    child_pid: 102, child_lstart: "current" });
  function add(id, fields = {}) {
    state.runs[id] = { run_id: id, conv_id: "a", status: "running", ...fields };
  }
  add("run-stale");
  add("run-mixed", { runner_pid: 103, child_pid: 444 });
  add("run-reused", { child_pid: 104, child_lstart: "previous" });
  add("run-gone", { child_pid: 445 });
  add("run-exited", { child_pid: 446 });
  add("run-done", { status: "done", child_pid: 105 });
  add("run-second", { child_pid: 106 });
  add("run-b", { conv_id: "b", child_pid: 107 });
  save();
  await request("GET", route, 405);
  await request("POST", route + "?conv_id=b", 400);
  for (const data of [null, [], "a", { conv_id: false }, { conv_id: null }, { run_id: "run-r" },
    { scope: "all" }, { ["__proto__"]: {} }]) await request("POST", route, 400, data);
  assert.deepEqual(signals, []);
  assert.deepEqual(await request("POST", route, 200, { conv_id: "a" }),
    { ok: true, stopped: ["run-r", "run-second"], count: 2 });
  assert.deepEqual(signals, [101, 102, 446, 106].map(pid => [pid, "SIGTERM", true]));
  assert.ok(!checked.includes(105) && !checked.includes(107));
  const saved = JSON.parse(fs.readFileSync(file));
  assert.equal(saved.revision, state.revision + 1);
  assert.equal(saved.conversations.a.updated_at, saved.updated_at);
  for (const [id, original] of Object.entries(state.runs)) {
    const expected = ["run-r", "run-second"].includes(id) ? { ...original, status: "cancelled",
      cancel_requested: true, finished_at: saved.updated_at, updated_at: saved.updated_at } : original;
    assert.deepEqual(saved.runs[id], expected);
  }
  assert.deepEqual(await request("POST", route, 200), { ok: true, stopped: ["run-b"], count: 1 });
  assert.deepEqual(signals.at(-1), [107, "SIGTERM", true]);
  assert.deepEqual(await api.stopAll({ conv_id: "*" }), { ok: true, stopped: [], count: 0 });
  assert.equal(fs.existsSync(lock), false);
});

test("stop-all rechecks lock ownership after verifying each run before any signal", async t => {
  const { api, file, run, save } = fixture(t);
  Object.assign(run, { status: "running", runner_pid: 345 });
  save();
  const before = fs.readFileSync(file);
  const kill = t.mock.method(process, "kill", () => {});
  t.mock.method(childProcess, "execFileSync", () => {
    fs.writeFileSync(file + ".lock", JSON.stringify({ token: "replacement" }));
    return "node /app/run-astra.mjs";
  });
  checkError(await api.stopAll(), 409);
  assert.equal(kill.mock.callCount(), 0);
  assert.deepEqual(fs.readFileSync(file), before);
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

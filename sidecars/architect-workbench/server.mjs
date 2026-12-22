import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isUtf8 } from "node:buffer";

const here = path.dirname(fileURLToPath(import.meta.url));
const EVENT_LIMIT = 512 * 1024;
const SCAN_LIMIT = 16 * 1024 * 1024;
const REPORT_LIMIT = 200 * 1024;
const DIFF_LIMIT = 180 * 1024;
const IMAGE_LIMIT = 8 * 1024 * 1024;
const now = () => Math.floor(Date.now() / 1000);
const list = value => Array.isArray(value) ? value : [];
const lookup = (map, key) => typeof key === "string" && key && Object.hasOwn(map, key) ? map[key] : null;
const pick = (obj, keys) => Object.fromEntries(keys.split(" ").filter(key => Object.hasOwn(obj, key))
  .map(key => [key, obj[key]]));

function failure(status, error) {
  return { status, contentType: "application/json", body: Buffer.from(JSON.stringify({ ok: false, error })) };
}

function readState(file) {
  let data;
  try {
    data = fs.readFileSync(file, "utf8").trim();
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  const state = data ? JSON.parse(data) : { version: 1, revision: 0, active_conv_id: "" };
  state.conversations ??= {};
  state.runs ??= {};
  return state;
}

const fallbackModel = "gpt-6.3-astra";
const modelCache = new Map();
const EFFORT_CATEGORIES = ["execute", "review", "plan", "resume", "debug"];
const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max", "ultra"];
const DEFAULT_EFFORTS = Object.fromEntries(EFFORT_CATEGORIES.map(key => [key, "high"]));
const SERVICE_TIERS = ["default", "priority"];
const validModel = model => typeof model === "string" && /^[a-zA-Z0-9._-]{1,80}$/.test(model.trim());

function effortSettings(state) {
  const saved_efforts = {};
  for (const key of EFFORT_CATEGORIES) {
    const value = state.settings?.efforts?.[key];
    if (EFFORT_LEVELS.includes(value)) saved_efforts[key] = value;
  }
  return { efforts: { ...DEFAULT_EFFORTS, ...saved_efforts }, saved_efforts };
}

function modelSettings(state) {
  const tier = state.settings?.service_tier;
  const models_by_category = {};
  for (const key of EFFORT_CATEGORIES) {
    const value = state.settings?.models_by_category?.[key];
    if (validModel(value) && value === value.trim()) models_by_category[key] = value;
  }
  return { service_tier: SERVICE_TIERS.includes(tier) ? tier : "default", models_by_category };
}

function modelCatalog() {
  const home = path.resolve(process.env.CODEX_HOME || path.join(homedir(), ".codex"));
  const cached = modelCache.get(home);
  if (cached && cached.expires > Date.now()) return cached;

  let models = [];
  let default_model = fallbackModel;
  try {
    const data = JSON.parse(fs.readFileSync(path.join(home, "models_cache.json"), "utf8"));
    models = list(data.models).filter(m => m?.visibility === "list" && m.slug).map(m => ({
      slug: m.slug, name: m.display_name || m.slug,
      efforts: list(m.supported_reasoning_levels).map(level => level?.effort).filter(Boolean),
    }));
  } catch { /* Codex may not have populated its cache yet. */ }
  if (!models.length) {
    models.push({ slug: fallbackModel, name: "GPT-6.3-Astra", efforts: [...EFFORT_LEVELS] });
  }
  try {
    const config = fs.readFileSync(path.join(home, "config.toml"), "utf8");
    // Ignore model overrides inside TOML tables such as [profiles.review].
    const top = config.split(/^[ \t]*\[/m, 1)[0];
    default_model = top.match(/^[ \t]*model[ \t]*=[ \t]*"([^"\r\n]+)"[ \t]*(?:#.*)?$/m)?.[1] || fallbackModel;
  } catch { /* The top-level config is optional. */ }
  const catalog = { models, default_model, expires: Date.now() + 5000 };
  modelCache.set(home, catalog);
  return catalog;
}

function getModels(state) {
  const { models, default_model } = modelCatalog();
  const selected_model = state.settings?.model || default_model;
  const selected = models.some(m => m.slug === selected_model);
  return { ok: true, selected_model, default_model,
    models: selected ? models : [{ slug: selected_model, name: selected_model, efforts: [] }, ...models] };
}

function getSettings(state) {
  return { ...getModels(state), ...effortSettings(state), ...modelSettings(state), default_service_tier: "default",
    default_efforts: { ...DEFAULT_EFFORTS }, effort_levels: [...EFFORT_LEVELS] };
}

function normalize(value) {
  if (!value || typeof value !== "string") return "";
  try {
    return path.resolve(value.startsWith("file:") ? fileURLToPath(value) : value);
  } catch {
    return "";
  }
}

function real(file) {
  try { return file ? fs.realpathSync(file) : ""; } catch { return ""; }
}

function within(root, file) {
  if (!root || !file) return false;
  const rel = path.relative(root, file);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

const validRunId = id => typeof id === "string" && /^run-[A-Za-z0-9._-]+$/.test(id);

function canonicalRunDir(stateDir, runId) {
  const base = real(stateDir);
  const dir = base && validRunId(runId) ? path.join(base, "runs", runId) : "";
  // Neither the runs directory nor a per-run directory may redirect to a sibling.
  return dir && real(dir) === dir ? dir : "";
}

function safeArtifacts(stateDir, run) {
  const dir = canonicalRunDir(stateDir, run.run_id);
  function artifact(file, rejectSymlink = false) {
    const target = dir && real(file);
    if (!target || target === dir || !within(dir, target)) return "";
    if (rejectSymlink && !fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return "";
    return target;
  }
  return { ...run, events_file: artifact(run.events_file), output_file: artifact(run.output_file),
    spec_file: artifact(run.spec_file, true) };
}

function withFile(file, read, fallback) {
  if (!file) return fallback;
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    return stat.isFile() ? read(fd, stat.size, stat) : fallback;
  } catch {
    return fallback;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function bytes(fd, start, length) {
  const buffer = Buffer.alloc(length);
  const count = fs.readSync(fd, buffer, 0, length, start);
  return buffer.subarray(0, count);
}

function utf8Prefix(data, limit) {
  let end = Math.min(data.length, limit);
  while (end && (data[end] & 0xc0) === 0x80) end--;
  return data.toString("utf8", 0, end);
}

const kinds = { agent_message: "assistant", reasoning: "reasoning", command_execution: "command",
  file_change: "file", mcp_tool_call: "tool" };

function stepPreview(text) {
  return String(text).replace(/(^|[\s"'=：])(\/[^\s"']+)/g,
    (_, prefix, file) => prefix + path.basename(file)).slice(0, 160);
}

function parseEvent(line, offset) {
  let event;
  try { event = JSON.parse(line); } catch { return; }
  if (!event) return;
  if (event.type === "thread.started") return { step: "会话已启动" };
  if (event.type === "turn.started") return { step: "正在分析任务与上下文…" };
  if (event.type === "turn.completed") return { step: "本轮已完成" };

  const it = event.item || {};
  const base = { id: it.id || event.id || "ev-" + offset, ts: event.timestamp ?? event.ts ?? "" };
  if (event.type === "error" || event.type === "turn.failed") {
    const text = event.message || event.error?.message || "执行出错";
    return { step: stepPreview(text), item: { ...base, kind: "error", text, status: "failed" } };
  }
  const started = event.type === "item.started";
  const kind = lookup(kinds, it.type);
  if (!kind || (!started && event.type !== "item.completed")) return;
  const status = it.status || (started ? "in_progress" : it.exit_code ? "failed" : "completed");
  const item = { ...base, kind, status };
  let step;
  if (kind === "command") {
    item.cmd = it.command || "";
    item.exitCode = it.exit_code ?? null;
    item.output = it.aggregated_output || "";
    step = (started ? "正在运行命令：" : "命令已结束：") + item.cmd;
  } else if (kind === "file") {
    item.summary = list(it.changes).map(change => change?.path).filter(Boolean)
      .map(file => path.isAbsolute(file) ? path.basename(file) : file).join(", ");
    step = (started ? "正在修改文件：" : "已修改文件：") + item.summary;
  } else if (kind === "tool") {
    item.summary = [it.server, it.tool].filter(Boolean).join(".");
    item.output = it.error?.message || (it.result ? JSON.stringify(it.result) : "");
    step = (started ? "正在调用工具：" : "工具调用结束：") + item.summary;
  } else {
    item.text = it.text || "";
    if (kind === "assistant") item.phase = it.phase || "";
    step = kind === "reasoning" ? "正在思考推理…" : "正在输出答复…";
  }
  return { step: stepPreview(step), item };
}

// Continue in bounded windows for records spanning even the scan budget. The
// client cursor only advances after the terminator has actually been observed.
const scans = new Map();
function oversizedEnd(fd, stat, start) {
  const key = [stat.dev, stat.ino, start].join(":");
  const prev = scans.get(key);
  let pos = prev && stat.size >= prev.size && (stat.size > prev.size || stat.mtimeMs === prev.mtimeMs)
    ? prev.pos : start + EVENT_LIMIT;
  const limit = Math.min(stat.size, pos + SCAN_LIMIT);
  while (pos < limit) {
    const data = bytes(fd, pos, Math.min(65536, limit - pos));
    if (!data.length) break;
    const newline = data.indexOf(10);
    if (newline >= 0) {
      scans.delete(key);
      return pos + newline + 1;
    }
    pos += data.length;
  }
  if (scans.size >= 32) scans.delete(scans.keys().next().value);
  scans.set(key, { pos, size: stat.size, mtimeMs: stat.mtimeMs });
  return start;
}

function readEvents(file, cursor = 0, tail = false) {
  return withFile(file, (fd, size, stat) => {
    const reset = size < cursor;
    const start = tail ? Math.max(0, size - 65536) : reset ? 0 : cursor;
    const data = bytes(fd, start, Math.min(size - start, EVENT_LIMIT));
    if (!tail && data.length === EVENT_LIMIT && !data.includes(10)) {
      const next = oversizedEnd(fd, stat, start);
      const items = next === start ? [] : [{
        id: "ev-oversized-" + start, kind: "tool", name: "超长事件已折叠",
        summary: (next - start - 1) + " 字节单条日志已跳过", status: "completed", ts: "",
      }];
      return { items, step: "", cursor: next, reset };
    }
    const items = [];
    let step = "";
    let pos = 0;
    // Offsets are byte positions. Leave an unfinished record for the next poll.
    while (pos < data.length) {
      const end = data.indexOf(10, pos);
      if (end < 0) break;
      const event = parseEvent(data.toString("utf8", pos, end), start + pos);
      if (event) {
        step = event.step;
        if (event.item && !tail) items.push(event.item);
      }
      pos = end + 1;
    }
    return { items, step, cursor: start + pos, reset };
  }, { items: [], step: "", cursor: 0, reset: cursor > 0 });
}

// Search backwards on first access. Revisit only appended bytes (including any
// unfinished line) during polling, even if a run has not emitted an answer yet.
const messages = new Map();
function lastMessage(file) {
  return withFile(file, (fd, size, stat) => {
    const prev = messages.get(file);
    const same = prev?.ino === stat.ino && prev.dev === stat.dev;
    if (same && size === prev.size && stat.mtimeMs === prev.mtimeMs) return prev.text;
    const prior = same && size > prev.size ? prev : null;
    const floor = prior?.cursor || 0;
    let cursor, text;
    let suffix = "";
    for (let end = size; end > floor && !text;) {
      const start = Math.max(floor, end - EVENT_LIMIT);
      // Keep one character per byte until the UTF-8 record is assembled.
      let block = bytes(fd, start, end - start).toString("latin1");
      end = start;
      if (cursor === undefined) {
        const last = block.lastIndexOf("\n");
        if (last < 0) continue;
        cursor = start + last + 1;
        block = block.slice(0, last);
      }
      const lines = (block + suffix).split("\n");
      suffix = start > floor ? lines.shift().slice(0, EVENT_LIMIT) : "";
      for (const line of lines.reverse()) {
        if (!line.includes("agent_message")) continue;
        const event = parseEvent(Buffer.from(line, "latin1").toString(), 0);
        if (event?.item?.kind === "assistant" && event.item.text.trim()) {
          text = utf8Prefix(Buffer.from(event.item.text), REPORT_LIMIT);
          break;
        }
      }
    }
    text ||= prior?.text || "";
    if (messages.size >= 32) messages.delete(messages.keys().next().value);
    messages.set(file, { ino: stat.ino, dev: stat.dev, mtimeMs: stat.mtimeMs, size, cursor: cursor ?? floor, text });
    return text;
  }, "");
}

function parseReport(run) {
  const output = withFile(run.output_file, (fd, size) =>
    utf8Prefix(bytes(fd, 0, Math.min(size, REPORT_LIMIT + 1)), REPORT_LIMIT).trim(), "");
  const text = output || lastMessage(run.events_file) || run.summary_preview || "";
  const markdown = utf8Prefix(Buffer.from(text), REPORT_LIMIT);
  const verdicts = /\b(APPROVE_WITH_NOTES|APPROVE|CHANGES_REQUESTED|ALIGNED|GAPS_FOUND|OVERENGINEERED_OR_DRIFTED)\b/i;
  let verdict = "";
  const findings = [];
  for (const line of markdown.split(/\r?\n/)) {
    const clean = line.replace(/[*\x60]/g, "").trim();
    const header = clean.match(/^(?:#+\s*|[-+]\s*)?(?:CONTRACT_)?VERDICT\s*[:：]\s*([A-Z_]+)/i);
    if (!verdict && header) verdict = header[1].match(verdicts)?.[1].toUpperCase() || "";
    const match = clean.match(/^(?:#+\s*|[-+]\s*|\d+[.)]\s*)?\[?(P[012])\b\]?\s*[:：-]?\s*(.*)/i);
    if (match) {
      const location = match[2].match(/(?:^|[\s[(<])([^\s[\]()<>]+:\d+(?::\d+)?(?:-\d+)?)/)?.[1] || "";
      const title = match[2].replace(location, "").replace(/^[\s:：—–\-<>()\[\]]+|[\s()]+$/g, "");
      findings.push({ severity: match[1].toUpperCase(), location, title, excerpt: line.trim().slice(0, 500) });
    } else if (clean && findings.length && findings.at(-1).excerpt.length < 500) {
      const last = findings.at(-1);
      last.excerpt = (last.excerpt + "\n" + line.trim()).slice(0, 500);
    }
  }
  verdict ||= markdown.match(verdicts)?.[1].toUpperCase() || (markdown ? "" : run.verdict || "");
  const findings_summary = { p0: 0, p1: 0, p2: 0 };
  for (const finding of findings) findings_summary[finding.severity.toLowerCase()]++;
  return { available: !!markdown, markdown, verdict, findings, findings_summary };
}

function runProcesses(run) {
  // Let the runner enter its cancellation handler before its child exits.
  return ["runner", "child"].map(role => ({ pid: run[role + "_pid"], start: run[role + "_lstart"] }))
    .filter(proc => proc.pid != null);
}

function isRunProcessAlive({ pid, start }) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return false;
  const ps = field => childProcess.execFileSync("ps", ["-p", String(pid), "-o", field + "="],
    { encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    const [executable, script] = ps("command").split(/\s+/, 2);
    const program = path.basename(executable) === "node" ? script : executable;
    if (!program || !["codex", "codex.js", "run-astra.mjs"].includes(path.basename(program))) return false;
    return !start || ps("lstart") === String(start).trim();
  } catch {
    return false;
  }
}

const isStale = run => run.status === "running" && !runProcesses(run).some(isRunProcessAlive);

const runFields = "run_id conv_id workspace project_name role label mode phase task_tier model effort service_tier " +
  "adversarial worktree status started_at finished_at duration_s exit_code session_id usage tokens verdict " +
  "findings_summary git_status git_diff_stat summary_preview error_message updated_at";
const convFields = "conv_id workspace project_name task_tier phase title updated_at";
const imageId = id => typeof id === "string" && /^img-[\w.-]+$/.test(id);
const arbitration = conv => list(conv?.arbitration).map(entry => pick(entry, "id at status summary"));

function publicRun(run, report, stale = isStale(run)) {
  const running = run.status === "running";
  const live_step = stale ? "进程已结束（未正常收尾）" : running ? readEvents(run.events_file, 0, true).step : "";
  const images = list(run.images).map(img => img?.id || img).filter(imageId);
  return { ...pick(run, runFields), images, stale, live_step,
    verdict: report.verdict, findings_summary: report.findings_summary };
}

function select(state, { conv, workspace }, all = false) {
  const byId = new Map(Object.entries(state.conversations));
  for (const run of Object.values(state.runs)) {
    if (!byId.has(run.conv_id)) byId.set(run.conv_id, pick(run, convFields));
  }
  const conversations = [...byId.values()].sort((a, b) => b.updated_at - a.updated_at);
  const dir = normalize(workspace);
  if (!all && conv && !byId.has(conv)) {
    return { conversations, selected: { conv_id: conv, workspace: dir, project_name: path.basename(dir),
      task_tier: "", phase: "plan", title: "", images: [], arbitration: [] } };
  }
  const selected = byId.get(conv) || (dir && conversations.find(c => normalize(c.workspace) === dir))
    || byId.get(state.active_conv_id) || conversations[0];
  return { selected, conversations };
}

function board(state, params, stateDir, mobile_url) {
  const all = params.all === "1" || params.all === "true";
  const { selected, conversations } = select(state, params, all);
  const counts = new Map(conversations.map(c => [c.conv_id, { running_count: 0, total_runs: 0 }]));
  const runs = [];
  const stale = new Set();
  const summary = { running: 0, done: 0, error: 0, cancelled: 0, total_tokens: 0 };
  for (const run of Object.values(state.runs)) {
    const count = counts.get(run.conv_id);
    count.total_runs++;
    if (isStale(run)) stale.add(run);
    else if (run.status === "running") count.running_count++;
    if (all || run.conv_id === selected?.conv_id) runs.push(run);
  }
  runs.sort((a, b) => (b.status === "running") - (a.status === "running") || b.started_at - a.started_at);
  if (all && runs.length > 60) runs.length = 60;
  let stale_count = 0;
  const token_stats = { input: 0, cached: 0, output: 0, total: 0 };
  const fields = Object.keys(token_stats);
  for (const run of runs) {
    if (stale.has(run)) stale_count++;
    else if (Object.hasOwn(summary, run.status)) summary[run.status]++;
    for (const key of fields) {
      const value = run.tokens?.[key];
      if (Number.isFinite(value)) token_stats[key] += value;
    }
  }
  summary.total_tokens = token_stats.total;
  const { input, cached } = token_stats;
  token_stats.cache_hit_rate = input > 0 ? Math.min(100, Math.max(0, Math.round((cached / input) * 100))) : 0;
  return {
    ok: true, version: 1, now: now(), mobile_url, selected_conv_id: selected?.conv_id || "",
    selected_model: state.settings?.model || "", efforts: effortSettings(state).efforts, ...modelSettings(state),
    conversations: conversations.map(c => ({ ...pick(c, convFields), ...counts.get(c.conv_id) })),
    conversation: selected ? { ...pick(selected, convFields), arbitration: arbitration(selected),
      images: list(selected.images).filter(img => imageId(img.id)).map(img => pick(img, "id label added_at")) } : null,
    runs: runs.map(run => {
      const safe = safeArtifacts(stateDir, run);
      return publicRun(safe, parseReport(safe), stale.has(run));
    }), summary, stale_count, token_stats,
  };
}

function requestedCursor(cursor) {
  const offset = Number(cursor);
  return Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
}

function detailSync(state, { run_id, cursor }, stateDir, poll) {
  const record = lookup(state.runs, run_id);
  if (!validRunId(run_id) || record?.run_id !== run_id) return failure(404, "Run not found");
  const run = safeArtifacts(stateDir, record);
  // Capture metadata before reading so an append during the snapshot is observable.
  if (poll && run.status === "running") poll.stamp = artifactStamp(run);
  const events = readEvents(run.events_file, requestedCursor(cursor));
  const report = parseReport(run);
  const markdown = withFile(run.spec_file, (fd, size) =>
    utf8Prefix(bytes(fd, 0, Math.min(size, REPORT_LIMIT + 1)), REPORT_LIMIT).trim(), "");
  const view = publicRun(run, report);
  return { ok: true, run_id, status: run.status, stale: view.stale, live_step: view.live_step || events.step,
    cursor: events.cursor, reset: events.reset, items: events.items, report,
    prompt: { available: !!markdown, markdown }, run: view };
}

function artifactStamp(run) {
  const events = withFile(run.events_file, (_, size) => size, -1);
  const output = withFile(run.output_file, (_, size, stat) => size + ":" + stat.mtimeMs, "");
  return events + ":" + output;
}

async function waitForRunChange(file, stateDir, run, { stamp, wait }) {
  const watchers = [];
  let interval, timeout, stateStamp;
  try {
    await new Promise(resolve => {
      function check() {
        try {
          const stat = fs.statSync(file, { throwIfNoEntry: false });
          const current = stat && [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
          if (!current || current !== stateStamp) {
            const fresh = lookup(readState(file).runs, run.run_id);
            if (!fresh || fresh.status !== run.status || fresh.updated_at !== run.updated_at) return resolve();
            stateStamp = current;
          }
          if (artifactStamp(safeArtifacts(stateDir, run)) !== stamp) resolve();
        } catch {
          // A writer may be replacing the state file. Retry on the next notification or tick.
        }
      }
      for (const dir of [canonicalRunDir(stateDir, run.run_id), real(stateDir)]) {
        if (!dir) continue;
        try {
          const watcher = fs.watch(dir, check);
          watchers.push(watcher);
          watcher.on("error", check);
        } catch { /* Polling also covers platforms without directory watches. */ }
      }
      interval = setInterval(check, 200);
      timeout = setTimeout(resolve, wait);
      check(); // Close the gap between the initial reads and installing both watches.
    });
  } finally {
    clearInterval(interval);
    clearTimeout(timeout);
    for (const watcher of watchers) watcher.close();
  }
}

function detail(file, params, stateDir) {
  const wait = Math.min(6000, Math.max(0, Math.trunc(Number(params.wait) || 0)));
  const state = readState(file);
  const poll = wait ? { wait } : null;
  const snapshot = detailSync(state, params, stateDir, poll);
  if (!poll || !snapshot.ok || snapshot.status !== "running" || snapshot.stale || snapshot.items.length ||
      snapshot.reset || snapshot.cursor !== requestedCursor(params.cursor)) return snapshot;
  return waitForRunChange(file, stateDir, state.runs[params.run_id], poll)
    .then(() => detailSync(readState(file), params, stateDir));
}

function category(run) {
  if (/plan|discuss|design/i.test([run.role, run.phase, run.mode].join(" "))) return "plan";
  if (/review|validat|audit/i.test([run.role, run.phase, run.mode].join(" "))) return "review";
  if (run.mode === "execute" || run.phase === "execute" || run.role === "execute") return "execute";
  return "other";
}

function compare(state, params, stateDir) {
  const conv_id = params.conv || select(state, params).selected?.conv_id || "";
  const selected = lookup(state.conversations, conv_id);
  const priority = { review: 0, plan: 1, execute: 2, other: 3 };
  const recent = Object.values(state.runs).filter(r => r.conv_id === conv_id && validRunId(r.run_id)
    && state.runs[r.run_id] === r).sort((a, b) => b.started_at - a.started_at ||
      priority[category(a)] - priority[category(b)]);
  const groups = { review: recent.filter(r => category(r) === "review"), plan: recent.filter(r => category(r) === "plan") };
  const kind = params.kind === "all" || lookup(groups, params.kind) ? params.kind :
    groups.review.length >= 2 ? "review" : groups.plan.length >= 2 ? "plan" : "all";
  const items = (groups[kind] || recent.slice(0, 6)).map(run => {
    const { markdown, verdict, findings, findings_summary } = parseReport(safeArtifacts(stateDir, run));
    return { ...pick(run, "run_id role label mode status effort duration_s tokens started_at"),
      stale: isStale(run), markdown, verdict, findings, findings_summary };
  });
  return { ok: true, conv_id, kind, items, arbitration: arbitration(selected) };
}


function untracked(root, name, budget) {
  const file = path.resolve(root, name);
  // Skip symlinks, including links through a directory replaced since git status.
  if (!within(root, file) || real(file) !== file) return {};
  return withFile(file, (fd, size) => {
    const limit = Math.min(16 * 1024, budget);
    const data = bytes(fd, 0, Math.min(size, limit));
    if (data.includes(0) || (!isUtf8(data) && size <= limit)) return { binary: true };
    const text = data.toString();
    const lines = text ? text.replace(/\n$/, "").split("\n") : [];
    const patch = lines.length ? "--- /dev/null\n+++ b/" + name + "\n@@ -0,0 +1," + lines.length +
      " @@\n+" + lines.join("\n+") + "\n" : "";
    return { added: lines.length, patch, truncated: size > limit };
  }, {});
}

function numstat(output) {
  const fields = output.toString().split("\0");
  const stats = new Map();
  for (let i = 0; i < fields.length && fields[i]; i++) {
    const [added, deleted, ...parts] = fields[i].split("\t");
    let name = parts.join("\t");
    if (!name) {
      // With -z a rename has separate old and new names after the counts.
      name = fields[i + 2];
      i += 2;
    }
    stats.set(name, { added: Number(added) || 0, deleted: Number(deleted) || 0, binary: added === "-" });
  }
  return stats;
}

function registeredWorktree(workspace, candidate) {
  const target = real(normalize(candidate));
  if (!workspace || !target) return "";
  try {
    const output = childProcess.execFileSync("git", ["-C", workspace, "worktree", "list", "--porcelain", "-z"],
      { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
    return output.split("\0").some(line => line.startsWith("worktree ") && real(line.slice(9)) === target)
      ? target : "";
  } catch {
    return "";
  }
}

function gitDiff(state, params) {
  const none = { ok: true, is_git: false, scope: "none", files: [] };
  const run = lookup(state.runs, params.run_id);
  const target = Object.hasOwn(params, "run_id") ? run?.workspace
    : lookup(state.conversations, params.conv)?.workspace;
  const workspace = real(normalize(target));
  const worktree = registeredWorktree(workspace, run?.worktree_path);
  const root = worktree || workspace;
  if (!root) return none;

  function git(args, maxBuffer = 4 * 1024 * 1024) {
    return childProcess.execFileSync("git", ["-c", "core.fsmonitor=false", ...args], {
      cwd: root, timeout: 5000, maxBuffer, stdio: ["ignore", "pipe", "ignore"],
    });
  }

  let prefix, records, stats, raw;
  let truncated = false;
  try {
    // Porcelain paths are repository-relative even for a nested workspace.
    prefix = git(["rev-parse", "--show-prefix"]).toString().replace(/\n$/, "");
    records = git(["status", "--porcelain=v1", "-uall", "-z", "--", "."]).toString().split("\0");
    const options = ["--no-ext-diff", "--no-textconv", "--relative"];
    let base = "HEAD";
    try { git(["rev-parse", "--verify", "HEAD"]); } catch { base = "--cached"; }
    stats = numstat(git(["diff", "--numstat", "-z", base, ...options]));
    try {
      raw = git(["diff", base, "--unified=3", "--no-color", ...options], DIFF_LIMIT);
    } catch (err) {
      if (err.code !== "ENOBUFS" || !err.stdout) throw err;
      raw = err.stdout.subarray(0, DIFF_LIMIT);
      truncated = true;
    }
  } catch {
    return none;
  }

  // Both diff invocations emit paths in the same order, even for quoted names.
  const patches = raw.toString().split(/^(?=diff --git )/m);
  let index = 0;
  for (const stat of stats.values()) {
    stat.patch = patches[index++] || "";
    stat.truncated = truncated && index >= patches.length;
  }
  const files = [];
  const summary = { files: 0, added: 0, deleted: 0 };
  let remaining = DIFF_LIMIT;
  for (let i = 0; i < records.length && records[i]; i++) {
    const status = records[i].slice(0, 2).trim();
    const repoPath = records[i].slice(3);
    if (/[RC]/.test(status)) i++;
    if (!repoPath.startsWith(prefix)) continue;
    const name = repoPath.slice(prefix.length);
    if (!within(root, path.resolve(root, name))) continue;
    const info = status === "??" ? untracked(root, name, remaining) : stats.get(name);
    const file = { path: name, status, added: 0, deleted: 0, binary: false, patch: "", truncated: false, ...info };
    const data = Buffer.from(file.patch);
    const budget = status === "??" ? Math.min(remaining, 16 * 1024) : remaining;
    if (data.length > budget) {
      file.patch = utf8Prefix(data, budget);
      file.truncated = true;
    }
    remaining -= Buffer.byteLength(file.patch);
    truncated ||= file.truncated;
    files.push(file);
    summary.files++;
    summary.added += file.added;
    summary.deleted += file.deleted;
  }
  return { ok: true, is_git: true, scope: worktree ? "worktree" : "workspace",
    target_name: path.basename(root), summary, files, truncated };
}

const imageTypes = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".gif": "image/gif" };

function magicMatches(type, data) {
  const head = data.toString("latin1", 0, 12);
  switch (type) {
    case "image/png": return head.startsWith("\x89PNG");
    case "image/jpeg": return head.startsWith("\xff\xd8\xff");
    case "image/gif": return head.startsWith("GIF8");
    case "image/webp": return head.startsWith("RIFF") && head.slice(8) === "WEBP";
    default: return false;
  }
}

function serveImage(state, { id }, stateDir) {
  const missing = failure(404, "Image not found");
  if (!imageId(id)) return missing;
  for (const conv of Object.values(state.conversations)) {
    const entry = list(conv.images).find(img => img.id === id);
    if (!entry) continue;
    const file = real(entry.path);
    if (!file) return missing;
    const roots = [path.join(homedir(), ".gemini", "antigravity", "brain"), stateDir, normalize(conv.workspace)];
    const contentType = imageTypes[path.extname(file).toLowerCase()];
    if (!roots.some(root => within(real(root), file)) || !contentType ||
        imageTypes[path.extname(entry.path).toLowerCase()] !== contentType) {
      return failure(403, "Image not allowed");
    }
    return withFile(file, (fd, size) => {
      if (size > IMAGE_LIMIT) return failure(413, "Image too large");
      const body = bytes(fd, 0, size);
      if (!magicMatches(contentType, body)) return failure(403, "Invalid image content");
      return { contentType, body, status: 200,
        headers: { "Cache-Control": "private, max-age=60", "X-Content-Type-Options": "nosniff" } };
    }, missing);
  }
  return missing;
}

function lockOwner(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (err) {
    if (err.code !== "ENOENT" && !(err instanceof SyntaxError)) throw err;
    return null;
  }
}

function reclaimLock(file, lock) {
  // Use the runner's per-inode claim so concurrent reclaimers serialize.
  const claim = file + ".stale." + lock.dev + "." + lock.ino;
  try { fs.linkSync(file, claim); }
  catch (err) {
    if (err.code === "EEXIST" || err.code === "ENOENT") return false;
    throw err;
  }
  try {
    const owner = lockOwner(claim);
    if (Number.isSafeInteger(owner?.pid) && owner.pid > 0) {
      try { process.kill(owner.pid, 0); return false; }
      catch (err) { if (err.code !== "ESRCH") return false; }
    }
    const matches = target => {
      const current = fs.statSync(target, { throwIfNoEntry: false });
      return current && current.dev === lock.dev && current.ino === lock.ino &&
        current.mtimeMs === lock.mtimeMs && lockOwner(target)?.token === owner?.token;
    };
    if (!matches(file)) return false;
    const retired = claim + "." + randomUUID();
    fs.renameSync(file, retired);
    if (!matches(retired)) {
      // Preserve a replacement lock without overwriting any new acquisition.
      if (!fs.existsSync(file)) fs.linkSync(retired, file);
      return false;
    }
    fs.unlinkSync(retired);
    return true;
  } finally {
    fs.unlinkSync(claim);
  }
}

async function acquireLock(file) {
  const token = randomUUID();
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    try {
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, token, acquired_at: now() }),
        { flag: "wx", mode: 0o600 });
      return token;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (stat && Date.now() - stat.mtimeMs > 15000 && reclaimLock(file, stat)) continue;
    await delay(20);
  }
  return false;
}

async function updateState(file, change) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = file + ".lock";
  const token = await acquireLock(lock);
  if (!token) return failure(409, "Workbench state busy");
  const ownsLock = () => lockOwner(lock)?.token === token;
  const temp = file + "." + randomUUID();
  try {
    const state = readState(file);
    state.updated_at = now();
    state.revision = (state.revision || 0) + 1;
    const result = change(state, ownsLock);
    if (!result.ok) return result;
    fs.writeFileSync(temp, JSON.stringify(state, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    if (!ownsLock()) return failure(409, "Workbench lock changed");
    fs.renameSync(temp, file);
    return result;
  } finally {
    fs.rmSync(temp, { force: true });
    if (ownsLock()) fs.unlinkSync(lock);
  }
}

function setModel(file, { model }) {
  if (!validModel(model)) return failure(400, "Invalid model");
  const selected_model = model.trim();
  return updateState(file, state => {
    state.settings = { ...state.settings, model: selected_model };
    return { ok: true, selected_model };
  });
}

function plainObject(value) {
  return value !== null && typeof value === "object" &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function categoryEntries(data, field, valid) {
  if (!Object.hasOwn(data, field)) return [];
  if (!plainObject(data[field])) return null;
  const entries = Object.entries(data[field]);
  for (const [key, value] of entries) {
    if (!EFFORT_CATEGORIES.includes(key) || (value !== null && value !== "" && !valid(value))) return null;
  }
  return entries;
}

function saveCategories(settings, field, saved, entries) {
  for (const [key, value] of entries) {
    if (value === null || value === "") delete saved[key];
    else saved[key] = value.trim();
  }
  if (Object.keys(saved).length) settings[field] = saved;
  else delete settings[field];
}

function saveSettings(file, data) {
  const allowed = ["model", "efforts", "reset_efforts", "service_tier", "models_by_category", "reset_models_by_category"];
  if (!plainObject(data) || Object.keys(data).some(key => !allowed.includes(key))) {
    return failure(400, "Invalid settings");
  }
  const hasModel = Object.hasOwn(data, "model");
  const hasTier = Object.hasOwn(data, "service_tier");
  const { model, service_tier, reset_efforts, reset_models_by_category } = data;
  if (hasModel && !validModel(model)) return failure(400, "Invalid model");
  if (hasTier && !SERVICE_TIERS.includes(service_tier)) return failure(400, "Invalid service_tier");
  for (const key of ["reset_efforts", "reset_models_by_category"]) {
    if (Object.hasOwn(data, key) && typeof data[key] !== "boolean") return failure(400, "Invalid " + key);
  }
  const efforts = categoryEntries(data, "efforts", value => EFFORT_LEVELS.includes(value));
  const models = categoryEntries(data, "models_by_category", validModel);
  if (!efforts) return failure(400, "Invalid efforts");
  if (!models) return failure(400, "Invalid models_by_category");
  if (!hasModel && !hasTier && !reset_efforts && !reset_models_by_category && !efforts.length && !models.length) {
    return failure(400, "Missing settings");
  }
  return updateState(file, state => {
    const settings = state.settings ??= {};
    if (hasModel) settings.model = model.trim();
    if (hasTier) settings.service_tier = service_tier;
    if (reset_efforts || efforts.length) {
      saveCategories(settings, "efforts", reset_efforts ? {} : { ...settings.efforts }, efforts);
    }
    if (reset_models_by_category || models.length) {
      const saved = reset_models_by_category ? {} : modelSettings(state).models_by_category;
      saveCategories(settings, "models_by_category", saved, models);
    }
    return { ok: true, selected_model: getModels(state).selected_model, ...effortSettings(state), ...modelSettings(state) };
  });
}

function validRunFilter(data, allowed) {
  return plainObject(data) && Object.keys(data).every(key => allowed.includes(key)) &&
    (!Object.hasOwn(data, "conv_id") || typeof data.conv_id === "string");
}

async function cleanupRuns(file, data) {
  const single = validRunFilter(data, ["run_id"]) && validRunId(data.run_id);
  const stale = validRunFilter(data, ["scope", "conv_id"]) && data.scope === "stale";
  if (!single && !stale) return failure(400, "Invalid cleanup request");
  const { run_id, conv_id } = data;
  const result = await updateState(file, state => {
    if (state.version !== 1) return failure(409, "Unsupported state version");
    const removed = [];
    if (single) {
      const run = lookup(state.runs, run_id);
      if (!run) return failure(404, "Run not found");
      if (run.status === "running" && !isStale(run)) return failure(409, "Cannot delete a running task");
      removed.push(run_id);
    } else {
      for (const [id, run] of Object.entries(state.runs)) {
        if (conv_id && conv_id !== "*" && run.conv_id !== conv_id) continue;
        if (isStale(run)) removed.push(id);
      }
    }
    for (const id of removed) delete state.runs[id];
    return { ok: true, removed, count: removed.length };
  });
  if (!result.ok) return result;
  // Only committed run keys determine what to remove, never stored artifact paths.
  for (const id of result.removed) {
    const dir = canonicalRunDir(path.dirname(file), id);
    if (dir && fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  return result;
}

function stopRun(state, run_id, ownsLock) {
  const run = lookup(state.runs, run_id);
  if (!run) return failure(404, "Run not found");
  if (state.version !== 1 || run.status !== "running") return failure(409, "Run is not running");
  const targets = runProcesses(run);
  if (!targets.length || !targets.every(isRunProcessAlive) || !ownsLock()) {
    return failure(409, "Could not verify process ownership");
  }
  let stopped = false;
  for (const pid of new Set(targets.map(proc => proc.pid))) {
    try { process.kill(pid, "SIGTERM"); stopped = true; }
    catch { /* The runner may already have terminated its child. */ }
  }
  if (!stopped) return failure(409, "Could not stop process");
  const conv = lookup(state.conversations, run.conv_id);
  if (conv) conv.updated_at = state.updated_at;
  Object.assign(run, { cancel_requested: true, status: "cancelled",
    finished_at: state.updated_at, updated_at: state.updated_at });
  return { ok: true, run_id, status: "cancelled" };
}

async function stop(file, { run_id }) {
  if (!lookup(readState(file).runs, run_id)) return failure(404, "Run not found");
  return updateState(file, (state, ownsLock) => stopRun(state, run_id, ownsLock));
}

function stopAll(file, data = {}) {
  if (!validRunFilter(data, ["conv_id"])) return failure(400, "Invalid stop request");
  const { conv_id } = data;
  return updateState(file, (state, ownsLock) => {
    if (state.version !== 1) return failure(409, "Unsupported state version");
    const stopped = [];
    for (const [id, run] of Object.entries(state.runs)) {
      if (run.status !== "running" || (conv_id !== undefined && conv_id !== "*" && run.conv_id !== conv_id)) continue;
      if (stopRun(state, id, ownsLock).ok) stopped.push(id);
    }
    return { ok: true, stopped, count: stopped.length };
  });
}

const DEFAULT_REPOSITORY = "https://github.com/1017293270/codex_working";
const updateCache = new Map();
const updating = new Set();
const SEMVER = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function parseVersion(version) {
  const match = typeof version === "string" && SEMVER.exec(version);
  const pre = match && match[4]?.split(".");
  if (!match || pre?.some(id => /^0\d+$/.test(id))) throw new Error("Invalid plugin version");
  return { core: match.slice(1, 4).map(BigInt), pre };
}

function compareSemver(a, b) {
  const left = parseVersion(a), right = parseVersion(b);
  for (let i = 0; i < 3; i++) {
    if (left.core[i] !== right.core[i]) return left.core[i] > right.core[i] ? 1 : -1;
  }
  if (!left.pre || !right.pre) return Number(!left.pre) - Number(!right.pre);
  for (let i = 0; i < Math.min(left.pre.length, right.pre.length); i++) {
    const x = left.pre[i], y = right.pre[i];
    if (x === y) continue;
    const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y);
    if (xn !== yn) return xn ? -1 : 1;
    return (xn ? BigInt(x) > BigInt(y) : x > y) ? 1 : -1;
  }
  return left.pre.length - right.pre.length;
}

function pluginManifest(root) {
  const file = path.join(root, "plugin.json");
  if (!fs.lstatSync(file).isFile()) throw new Error("Invalid plugin.json");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function updateSource({ repository = DEFAULT_REPOSITORY }) {
  const match = typeof repository === "string" &&
    /^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(repository);
  if (!match || match.slice(1).some(part => part === "." || part === "..")) throw new Error("Invalid GitHub repository");
  const branch = process.env.ASTRA_UPDATE_BRANCH || "main";
  if (!/^[A-Za-z0-9._\/-]{1,80}$/.test(branch) || branch.includes("..")) throw new Error("Invalid update branch");
  const slug = match[1] + "/" + match[2];
  return { slug, repository: "https://github.com/" + slug, branch };
}

async function fetchRemoteManifest({ slug, branch }, { fetchImpl, curlFallback }) {
  const rawUrl = `https://raw.githubusercontent.com/${slug}/${branch}/plugin.json`;
  async function read(url, headers) {
    const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout?.(6000), redirect: "error" });
    if (!response.ok) {
      await response.body?.cancel?.();
      throw new Error("Download failed");
    }
    const manifest = await response.json();
    if (typeof manifest?.version !== "string") throw new Error("Invalid plugin version");
    return manifest;
  }
  try { return await read(rawUrl); }
  catch { /* Try the GitHub API before using the system proxy. */ }
  try {
    return await read(`https://api.github.com/repos/${slug}/contents/plugin.json?ref=${encodeURIComponent(branch)}`,
      { Accept: "application/vnd.github.raw+json", "User-Agent": "astra-architect-workbench" });
  } catch (err) {
    if (!curlFallback) throw err;
    return JSON.parse(await curlFallback(["-fsSL", "--max-time", "6", rawUrl]));
  }
}

async function updateCheck(pluginRoot, network, force) {
  const root = real(pluginRoot);
  let current_version = "", repository = DEFAULT_REPOSITORY;
  try {
    if (!root) throw new Error("Missing plugin directory");
    const local = pluginManifest(root);
    current_version = typeof local.version === "string" ? local.version : "";
    const source = updateSource(local);
    repository = source.repository;
    if (!updateCache.has(root)) updateCache.set(root, new Map());
    const cache = updateCache.get(root);
    const cached = cache.get(source.branch);
    if (force !== "1" && force !== "true" && cached?.expires > Date.now() &&
        cached.result.repository === repository && cached.result.current_version === current_version) {
      return { ...cached.result, updating: updating.has(root) };
    }
    const { version: latest_version, changelog: notes } = await fetchRemoteManifest(source, network);
    const has_update = compareSemver(latest_version, current_version) > 0;
    const changelog = [];
    for (const note of list(notes)) {
      if (typeof note === "string" && note.trim()) changelog.push(note.trim().slice(0, 160));
      if (changelog.length === 6) break;
    }
    const result = { ok: true, current_version, latest_version, has_update, changelog, check_failed: false,
      error: "", checked_at: now(), repository };
    cache.set(source.branch, { result, expires: Date.now() + 600_000 });
    return { ...result, updating: updating.has(root) };
  } catch {
    return { ok: true, current_version, latest_version: "", has_update: false, changelog: [], check_failed: true,
      error: "检查更新失败，请检查网络连接", updating: updating.has(root), checked_at: now(), repository };
  }
}

// Publish the version only after the other managed files are in place.
const PLUGIN_FILES = ["README.md", "LICENSE", "plugin.json"];
const PLUGIN_DIRS = ["assets", "rules", "scripts", "sidecars", "skills", "tests"];
const PLUGIN_DOCS = ["rules/AGENTS.md", "skills/astra-architect/SKILL.md",
  "skills/astra-architect/references/command-cookbook.md"];
const PLUGIN_CODE = ["scripts/run-astra.mjs", "sidecars/architect-workbench/server.mjs",
  "sidecars/architect-workbench/index.html"];
const ARCHIVE_LIMIT = 25 * 1024 * 1024;

// A rejected redirect or size must not be retried through a different downloader.
class InvalidArchive extends Error {}

async function fetchArchive(url, file, fetchImpl) {
  const options = { signal: AbortSignal.timeout?.(25_000), redirect: "manual" };
  let response = await fetchImpl(url, options);
  // GitHub serves repository archives through a separate download host.
  const redirect = res => res.status >= 300 && res.status < 400;
  if (redirect(response)) {
    await response.body?.cancel?.();
    const location = response.headers.get("location");
    const next = URL.canParse(location) ? new URL(location) : null;
    if (next?.origin !== "https://codeload.github.com") throw new InvalidArchive("Invalid archive redirect");
    response = await fetchImpl(next.href, options);
  }
  const tooLarge = Number(response.headers?.get?.("content-length")) > ARCHIVE_LIMIT;
  if (!response.ok || tooLarge) {
    await response.body?.cancel?.();
    if (tooLarge || redirect(response)) throw new InvalidArchive("Invalid archive response");
    throw new Error("Archive download failed");
  }
  async function* chunks() {
    let size = 0;
    const body = response.body ?? [new Uint8Array(await response.arrayBuffer())];
    for await (const chunk of body) {
      size += chunk.byteLength;
      if (size > ARCHIVE_LIMIT) throw new InvalidArchive("Archive too large");
      yield chunk;
    }
  }
  await fs.promises.writeFile(file, chunks());
}

async function downloadArchive(url, file, { fetchImpl, curlFallback }) {
  try {
    await fetchArchive(url, file, fetchImpl);
  } catch (err) {
    if (!curlFallback || err instanceof InvalidArchive) throw err;
    await curlFallback(["-fsSL", "--max-time", "25", "--max-filesize", String(ARCHIVE_LIMIT), "-o", file, url]);
    const archive = fs.lstatSync(file);
    if (!archive.isFile() || archive.size > ARCHIVE_LIMIT) throw new Error("Invalid archive");
  }
}

function execFileAsync(command, args, env) {
  return new Promise((resolve, reject) => {
    childProcess.execFile(command, args, { timeout: 30_000, windowsHide: true, env: { ...process.env, ...env } },
      (err, stdout) => err ? reject(err) : resolve(stdout));
  });
}

async function extractUpdate(temp, options) {
  const { repository, branch } = options;
  const windows = process.platform === "win32";
  const extension = windows ? ".zip" : ".tar.gz";
  const archive = path.join(temp, "archive" + extension);
  const source = path.join(temp, "source");
  try {
    await downloadArchive(repository + "/archive/refs/heads/" + branch + extension, archive, options);
    fs.mkdirSync(source);
    if (windows) {
      await execFileAsync("powershell", ["-NoProfile", "-NonInteractive", "-Command",
        "Expand-Archive -LiteralPath $env:ASTRA_ARCHIVE -DestinationPath $env:ASTRA_EXTRACT -ErrorAction Stop"],
        { ASTRA_ARCHIVE: archive, ASTRA_EXTRACT: source });
    } else {
      await execFileAsync("tar", ["-xzf", archive, "-C", source, "--strip-components=1"]);
    }
  } catch {
    // A partial extraction must never be mixed with a successful clone.
    const clone = path.join(temp, "clone");
    await execFileAsync("git", ["clone", "--depth", "1", "--branch", branch, "--", repository + ".git", clone],
      { GIT_TERMINAL_PROMPT: "0" });
    return clone;
  }
  if (!windows) return source;
  const entries = fs.readdirSync(source, { withFileTypes: true });
  if (entries.length !== 1 || !entries[0].isDirectory()) throw new Error("Invalid archive layout");
  return path.join(source, entries[0].name);
}

function validateUpdate(source) {
  for (const name of [...PLUGIN_DIRS, ...PLUGIN_FILES, ...PLUGIN_DOCS, ...PLUGIN_CODE]) {
    const file = path.join(source, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (real(file) !== file || !(PLUGIN_DIRS.includes(name) ? stat?.isDirectory() : stat?.isFile())) {
      throw new Error("Invalid or missing " + name);
    }
  }
  const { name, version } = pluginManifest(source);
  if (name !== "astra-architect" || typeof version !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error("Invalid plugin.json");
  }
  return version;
}

function stageUpdate(source, stage, pluginRoot) {
  function filter(file) {
    if ([".git", "state"].includes(path.basename(file).toLowerCase())) return false;
    const stat = fs.lstatSync(file);
    if (!stat.isFile() && !stat.isDirectory()) throw new Error("Invalid plugin file");
    return true;
  }
  for (const name of [...PLUGIN_DIRS, ...PLUGIN_FILES]) {
    fs.cpSync(path.join(source, name), path.join(stage, name), { recursive: true, filter });
  }
  const normalize = p => p.split(path.sep).join("/");
  const home = normalize(homedir());
  const root = normalize(pluginRoot);
  for (const name of PLUGIN_DOCS) {
    const file = path.join(stage, name);
    const contents = fs.readFileSync(file, "utf8")
      .replaceAll("<USER_HOME>/.gemini/config/plugins/astra-architect", () => root)
      .replaceAll("<USER_HOME>", () => home);
    fs.writeFileSync(file, contents);
  }
}

// Merge managed paths on the destination filesystem. Keep existing files for
// rollback and leave local-only entries (including nested state and Git) alone.
function publishUpdate(stage, pluginRoot) {
  const undo = [];
  function publish(name) {
    const from = path.join(stage, name);
    const target = path.join(pluginRoot, name);
    const existing = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!existing) {
      fs.renameSync(from, target);
      undo.push(() => fs.renameSync(target, from));
    } else if (existing.isDirectory() && fs.lstatSync(from).isDirectory()) {
      for (const entry of fs.readdirSync(from)) publish(path.join(name, entry));
    } else if (existing.isFile() && fs.lstatSync(from).isFile()) {
      const backup = path.join(stage, "backup-" + undo.length);
      // Leave the original in place until the replacement rename succeeds.
      fs.copyFileSync(target, backup, fs.constants.COPYFILE_FICLONE);
      fs.renameSync(from, target);
      undo.push(() => fs.renameSync(backup, target));
    } else {
      throw new Error("Unsafe plugin path");
    }
  }
  try {
    for (const name of PLUGIN_DIRS) publish(name);
    if (process.platform !== "win32") fs.chmodSync(path.join(pluginRoot, "scripts/run-astra.mjs"), 0o755);
    for (const name of PLUGIN_FILES) publish(name);
  } catch (err) {
    for (const restore of undo.reverse()) restore();
    throw err;
  }
}

async function installFromRemote(options) {
  const { pluginRoot } = options;
  const original = fs.lstatSync(pluginRoot);
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()), "astra-update-"));
  try {
    const source = await extractUpdate(temp, options);
    const version = validateUpdate(source);
    const current = fs.lstatSync(pluginRoot);
    if (real(pluginRoot) !== pluginRoot || current.dev !== original.dev || current.ino !== original.ino) {
      throw new Error("Plugin directory changed");
    }
    const stage = fs.mkdtempSync(path.join(pluginRoot, ".astra-update-"));
    try {
      stageUpdate(source, stage, pluginRoot);
      publishUpdate(stage, pluginRoot);
      return version;
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

async function updatePlugin(pluginRoot, network, applyUpdate, onUpdated) {
  const root = real(pluginRoot);
  if (updating.has(root)) return failure(409, "正在更新中，请稍候");
  if (!root || root === path.parse(root).root || !path.relative(real(homedir()) || homedir(), root)) {
    return failure(400, "Unsafe plugin directory");
  }
  updating.add(root);
  try {
    const local = pluginManifest(root);
    const result = await applyUpdate({ pluginRoot: root, ...network, ...updateSource(local) });
    const version = typeof result === "string" ? result : result?.version ?? pluginManifest(root).version;
    updateCache.delete(root);
    onUpdated?.();
    return { ok: true, previous_version: local.version, version, restarting: Boolean(onUpdated),
      message: "已更新至 v" + version };
  } catch (err) {
    const reason = err?.cmd ? "无法下载更新，请检查网络连接和 Git" :
      String(err?.code || err?.message || "未知错误").split(/[\r\n]/, 1)[0].slice(0, 120);
    return failure(502, "更新失败：" + reason);
  } finally {
    updating.delete(root);
  }
}

export function createWorkbenchApi({
  stateDir = process.env.ASTRA_STATE_DIR || path.resolve(here, "../../state"),
  htmlPath = path.join(here, "index.html"),
  pluginRoot = path.resolve(here, "../.."),
  fetchImpl, curlFallback = args => execFileAsync("curl", args),
  applyUpdate = installFromRemote, onUpdated, getMobileUrl = () => "",
} = {}) {
  const file = path.join(stateDir, "workbench-state.json");
  const network = { fetchImpl: fetchImpl === undefined ? globalThis.fetch : fetchImpl };
  if (fetchImpl === undefined && process.platform !== "win32") network.curlFallback = curlFallback;
  const mobileUrl = () => api.mobileUrl || getMobileUrl();
  const api = {
    stateDir, mobileUrl: "",
    readHtml() {
      try { return fs.readFileSync(htmlPath, "utf8"); }
      catch { return "<!doctype html><meta charset=utf-8><title>Astra</title><p>工作台加载中…</p>"; }
    },
    healthz() {
      const mobile_url = mobileUrl();
      return { ok: true, version: "1.0.0", service: "astra-architect-workbench", ...(mobile_url && { mobile_url }) };
    },
    updateCheck: data => updateCheck(pluginRoot, network, data?.force),
    update: () => updatePlugin(pluginRoot, network, applyUpdate, onUpdated),
    models: () => getModels(readState(file)),
    model: (data = {}) => setModel(file, data),
    settings: () => getSettings(readState(file)),
    saveSettings: data => saveSettings(file, data),
    board: (data = {}) => board(readState(file), data, stateDir, mobileUrl()),
    run: (data = {}) => detail(file, data, stateDir),
    compare: (data = {}) => compare(readState(file), data, stateDir),
    diff: (data = {}) => gitDiff(readState(file), data),
    image: (data = {}) => serveImage(readState(file), data, stateDir),
    cleanupRuns: data => cleanupRuns(file, data),
    stop: (data = {}) => stop(file, data),
    stopAll: data => stopAll(file, data),
  };
  return api;
}

function routes(api) {
  const handlers = new Map();
  const names = ["healthz", "models", "model", "settings", "saveSettings", "board", "run", "compare", "diff", "image", "stop",
    "stopAll", "cleanupRuns", "updateCheck", "update"];
  for (const name of names) {
    const slug = name.replace(/[A-Z]/g, letter => "-" + letter.toLowerCase());
    const pathname = name === "healthz" ? "/healthz" : "/api/" + slug;
    const method = ["stop", "stopAll", "cleanupRuns", "model", "saveSettings", "update"].includes(name) ? "POST" : "GET";
    const handler = async data => {
      try { return await api[name](data); }
      catch { return failure(500, "Workbench request failed"); }
    };
    handlers.set(pathname, { method, handler });
  }
  return handlers;
}

function validPostOrigin({ headers, socket }) {
  const { origin } = headers;
  if (origin === undefined) return true;
  const port = socket?.localPort;
  if (port && (origin === "http://127.0.0.1:" + port || origin === "http://localhost:" + port)) return true;
  if (headers["x-astra-client"] !== "workbench") return false;
  return origin === "https://antigravity.google.com" || origin === "https://antigravity.google" ||
    (origin === "null" && headers["sec-fetch-site"] !== "cross-site");
}

export function createStandaloneHandler(api) {
  const handlers = routes(api);
  return async (req, res) => {
    function send(result) {
      res.writeHead(result.contentType ? result.status || 200 : 200,
        { "Content-Type": result.contentType || "application/json", ...result.headers });
      res.end(result.body ?? JSON.stringify(result));
    }
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/") {
        return send({ contentType: "text/html; charset=utf-8", body: api.readHtml(), headers: { "Cache-Control": "no-store" } });
      }
      if (req.method === "GET" && url.pathname === "/preload.js") {
        return send({ contentType: "application/javascript", body: "window.sidecar = window.sidecar || null;" });
      }
      if (req.method === "GET" && url.pathname === "/favicon.ico") {
        return send({ status: 204, contentType: "image/x-icon", body: "" });
      }
      if (req.method === "POST" && !validPostOrigin(req)) return send(failure(403, "Invalid origin"));
      const route = handlers.get(url.pathname);
      if (!route) return send(failure(404, "Not found"));
      if (route.method !== req.method) return send(failure(405, "Method not allowed"));
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 65536) return send(failure(413, "Request too large"));
      }
      const payload = body ? JSON.parse(body) : undefined;
      // Preserve the original JSON type and keys for strict body validation.
      const batch = ["/api/cleanup-runs", "/api/stop-all"].includes(url.pathname);
      if (batch && url.search) return send(failure(400, "Pass run filters in the JSON body"));
      const strict = batch || url.pathname === "/api/save-settings";
      const data = strict ? payload : { ...Object.fromEntries(url.searchParams), ...payload };
      send(await route.handler(data));
    } catch {
      send(failure(400, "Bad request"));
    }
  };
}

function publishMobileBridge(server, stateDir, url, port) {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = path.join(stateDir, "mobile-bridge.json");
  const temp = file + "." + randomUUID();
  try {
    const record = { url, port, pid: process.pid, updated_at: now() };
    fs.writeFileSync(temp, JSON.stringify(record) + "\n", { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }

  function cleanup() {
    const record = withFile(file, fd => JSON.parse(fs.readFileSync(fd, "utf8")), null);
    if (record?.pid !== process.pid || record.port !== port) return;
    try { fs.unlinkSync(file); } catch { /* The state directory may already be gone. */ }
  }
  process.once("exit", cleanup);
  server.once("close", () => {
    process.off("exit", cleanup);
    cleanup();
  });
}

export async function startMobileBridge(api, {
  stateDir = api.stateDir,
  preferredPort = Number(process.env.ASTRA_MOBILE_PORT || process.env.ASTRA_WORKBENCH_PORT || 18790),
  onPort,
} = {}) {
  if (!Number.isInteger(preferredPort) || preferredPort < 0 || preferredPort > 65535) preferredPort = 18790;
  const server = createServer(createStandaloneHandler(api));
  let port = preferredPort;
  for (;;) {
    try {
      server.listen(port, "127.0.0.1");
      await once(server, "listening");
      break;
    } catch (err) {
      if (port === 0) {
        console.warn("[workbench] mobile bridge unavailable: " + (err.code || err.message));
        return null;
      }
      port = port < Math.min(preferredPort + 9, 65535) ? port + 1 : 0;
    }
  }

  port = server.address().port;
  const url = "http://localhost:" + port;
  api.mobileUrl = url;
  server.once("close", () => {
    if (api.mobileUrl === url) api.mobileUrl = "";
  });
  try { publishMobileBridge(server, stateDir, url, port); }
  catch (err) { console.warn("[workbench] could not publish mobile bridge: " + (err.code || err.message)); }
  onPort?.(port);
  return server;
}

async function start() {
  const env = process.env;
  if (env.ANTIGRAVITY_LS_ADDRESS && env.ANTIGRAVITY_CSRF_TOKEN && env.ANTIGRAVITY_SIDECAR_WEB_PORT) {
    const api = createWorkbenchApi({ onUpdated: () => {
      // Flush the response before the host's on-failure policy restarts this sidecar.
      const t = setTimeout(() => process.exit(1), 600);
      t.unref();
    } });
    const { SidecarApp, Response } = await import("sidecar_sdk");
    const app = new SidecarApp();
    app.page("/", () => new Response(api.readHtml(), {
      contentType: "text/html; charset=utf-8",
      headers: { "Cache-Control": "no-store" },
    }));
    for (const [pathname, { handler, method }] of routes(api)) app.api(pathname, handler, method);
    if (env.ASTRA_MOBILE_BRIDGE !== "0") {
      const bridge = await startMobileBridge(api);
      bridge?.unref(); // The desktop sidecar owns the process lifetime.
    }
    await app.run();
  } else if (env.ASTRA_WORKBENCH_STANDALONE === "1") {
    const server = await startMobileBridge(createWorkbenchApi(), {
      preferredPort: Number(env.ASTRA_WORKBENCH_PORT || env.PORT || 18790),
      onPort: port => console.log("[workbench] listening on 127.0.0.1:" + port),
    });
    if (!server) process.exitCode = 1;
  } else {
    console.error("Antigravity environment missing. Local debugging requires ASTRA_WORKBENCH_STANDALONE=1.");
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await start();


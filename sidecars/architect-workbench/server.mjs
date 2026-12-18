import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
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
    models.push({ slug: fallbackModel, name: "GPT-6.3-Astra",
      efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] });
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

function board(state, params, stateDir) {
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
  for (const run of runs) {
    if (!stale.has(run) && Object.hasOwn(summary, run.status)) summary[run.status]++;
    summary.total_tokens += run.tokens?.total || 0;
  }
  return {
    ok: true, version: 1, now: now(), selected_conv_id: selected?.conv_id || "",
    selected_model: state.settings?.model || "",
    conversations: conversations.map(c => ({ ...pick(c, convFields), ...counts.get(c.conv_id) })),
    conversation: selected ? { ...pick(selected, convFields), arbitration: arbitration(selected),
      images: list(selected.images).filter(img => imageId(img.id)).map(img => pick(img, "id label added_at")) } : null,
    runs: runs.map(run => {
      const safe = safeArtifacts(stateDir, run);
      return publicRun(safe, parseReport(safe), stale.has(run));
    }), summary,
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
  if (typeof model !== "string" || !/^[a-zA-Z0-9._-]{1,80}$/.test(model.trim())) {
    return failure(400, "Invalid model");
  }
  const selected_model = model.trim();
  return updateState(file, state => {
    state.settings = { ...state.settings, model: selected_model };
    return { ok: true, selected_model };
  });
}

async function stop(file, { run_id }) {
  const missing = failure(404, "Run not found");
  if (!lookup(readState(file).runs, run_id)) return missing;
  return updateState(file, (state, ownsLock) => {
    const run = lookup(state.runs, run_id);
    if (!run) return missing;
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
  });
}

export function createWorkbenchApi({
  stateDir = process.env.ASTRA_STATE_DIR || path.resolve(here, "../../state"),
  htmlPath = path.join(here, "index.html"),
} = {}) {
  const file = path.join(stateDir, "workbench-state.json");
  return {
    readHtml() {
      try { return fs.readFileSync(htmlPath, "utf8"); }
      catch { return "<!doctype html><meta charset=utf-8><title>Astra</title><p>工作台加载中…</p>"; }
    },
    healthz: () => ({ ok: true, version: "1.0.0", service: "astra-architect-workbench" }),
    models: () => getModels(readState(file)),
    model: (data = {}) => setModel(file, data),
    board: (data = {}) => board(readState(file), data, stateDir),
    run: (data = {}) => detail(file, data, stateDir),
    compare: (data = {}) => compare(readState(file), data, stateDir),
    diff: (data = {}) => gitDiff(readState(file), data),
    image: (data = {}) => serveImage(readState(file), data, stateDir),
    stop: (data = {}) => stop(file, data),
  };
}

function routes(api) {
  const handlers = new Map();
  for (const name of ["healthz", "models", "model", "board", "run", "compare", "diff", "image", "stop"]) {
    const pathname = name === "healthz" ? "/healthz" : "/api/" + name;
    const method = name === "stop" || name === "model" ? "POST" : "GET";
    const handler = async data => {
      try { return await api[name](data); }
      catch { return failure(500, "Workbench request failed"); }
    };
    handlers.set(pathname, { method, handler });
  }
  return handlers;
}

function standalone(api, handlers) {
  return createServer(async (req, res) => {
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
      const route = handlers.get(url.pathname);
      if (!route) return send(failure(404, "Not found"));
      if (route.method !== req.method) return send(failure(405, "Method not allowed"));
      if (req.method === "POST" && req.headers.origin &&
          !["http://127.0.0.1:", "http://localhost:"].some(prefix => req.headers.origin === prefix + req.socket.localPort)) {
        return send(failure(403, "Invalid origin"));
      }
      const data = Object.fromEntries(url.searchParams);
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 65536) return send(failure(413, "Request too large"));
      }
      if (body) Object.assign(data, JSON.parse(body));
      send(await route.handler(data));
    } catch {
      send(failure(400, "Bad request"));
    }
  });
}

async function start() {
  const env = process.env;
  const api = createWorkbenchApi();
  const handlers = routes(api);
  if (env.ANTIGRAVITY_LS_ADDRESS && env.ANTIGRAVITY_CSRF_TOKEN && env.ANTIGRAVITY_SIDECAR_WEB_PORT) {
    const { SidecarApp, Response } = await import("sidecar_sdk");
    const app = new SidecarApp();
    app.page("/", () => new Response(api.readHtml(), {
      contentType: "text/html; charset=utf-8",
      headers: { "Cache-Control": "no-store" },
    }));
    for (const [pathname, { handler, method }] of handlers) app.api(pathname, handler, method);
    await app.run();
  } else if (env.ASTRA_WORKBENCH_STANDALONE === "1") {
    const port = Number(env.ASTRA_WORKBENCH_PORT || env.PORT || 18790);
    const server = standalone(api, handlers);
    server.listen(port, "127.0.0.1", () => console.log("[workbench] listening on 127.0.0.1:" + server.address().port));
  } else {
    console.error("Antigravity environment missing. Local debugging requires ASTRA_WORKBENCH_STANDALONE=1.");
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await start();


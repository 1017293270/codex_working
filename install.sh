#!/usr/bin/env bash
set -eu

if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 18 ? 0 : 1)' 2>/dev/null; then
  echo '请先安装 Node.js 18 或更高版本：https://nodejs.org/' >&2
  exit 1
fi

: "${HOME:?无法确定用户主目录}"
TARGET_DIR=${AGY_PLUGIN_DIR-"$HOME/.gemini/config/plugins/astra-architect"}
: "${TARGET_DIR:?安装目录不能为空}"
SOURCE_DIR=
if [[ -n ${BASH_SOURCE[0]:-} ]]; then
  SOURCE_DIR=$(CDPATH= cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
fi

if [[ -z $SOURCE_DIR || ! -f $SOURCE_DIR/plugin.json || ! -f $SOURCE_DIR/scripts/run-astra.mjs ]]; then
  repo=https://github.com/1017293270/codex_working
  branch=${CODEX_WORKING_BRANCH:-main}
  temp=$(mktemp -d "${TMPDIR:-/tmp}/codex-working.XXXXXXXX")
  trap 'rm -rf -- "$temp"' EXIT
  echo "正在下载 Codex 工作台（${branch}）…"
  SOURCE_DIR=$temp/archive
  mkdir "$SOURCE_DIR"
  if ! curl -fsSL "$repo/archive/refs/heads/$branch.tar.gz" -o "$temp/plugin.tar.gz" ||
     ! tar -xzf "$temp/plugin.tar.gz" -C "$SOURCE_DIR" --strip-components=1; then
    echo '压缩包下载或解压失败，尝试用 Git 获取。' >&2
    SOURCE_DIR=$temp/checkout
    GIT_TERMINAL_PROMPT=0 git clone --depth 1 --branch "$branch" "$repo.git" "$SOURCE_DIR" ||
      { echo '获取失败，请检查网络、分支名和 Git。' >&2; exit 1; }
  fi
fi

if ! node - "$SOURCE_DIR" "$TARGET_DIR" "$HOME" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const [source, target, home] = process.argv.slice(2).map(p => path.resolve(p));
const files = ["plugin.json", "README.md", "LICENSE"];
const dirs = ["assets", "rules", "scripts", "sidecars", "skills", "tests"];
const docs = [
  "rules/AGENTS.md",
  "skills/astra-architect/SKILL.md",
  "skills/astra-architect/references/command-cookbook.md"
];

for (const name of [...files, ...dirs, ...docs, "scripts/run-astra.mjs"]) {
  const stat = fs.lstatSync(path.join(source, name));
  if (!(dirs.includes(name) ? stat.isDirectory() : stat.isFile()))
    throw Error("Invalid source: " + name);
}

fs.mkdirSync(target, { recursive: true });
const src = fs.realpathSync.native(source);
const dst = fs.realpathSync.native(target);
const same = (a, b) => path.relative(a, b) === "";
if (same(dst, path.parse(dst).root) || same(dst, fs.realpathSync.native(home)))
  throw Error("Unsafe target: " + target);

if (!same(src, dst)) {
  const inside = (parent, child) => {
    const rel = path.relative(parent, child);
    return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
  };
  if (dirs.some(d => inside(path.join(dst, d), src) || inside(path.join(src, d), dst)))
    throw Error("Overlapping source and target");
  for (const name of [...dirs, ...files]) {
    const dest = path.join(dst, name);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.cpSync(path.join(src, name), dest, {
      recursive: true,
      filter: p => ![".git", "state"].includes(path.basename(p))
    });
  }
}

const normalize = p => p.split(path.sep).join("/");
const prefix = "<USER_HOME>/.gemini/config/plugins/astra-architect";
for (const name of docs) {
  const file = path.join(dst, name);
  const original = fs.readFileSync(file, "utf8");
  const updated = original.replaceAll(prefix, () => normalize(target))
    .replaceAll("<USER_HOME>", () => normalize(home));
  if (original !== updated) fs.writeFileSync(file, updated, "utf8");
}
NODE
then
  echo '安装失败，请检查源文件、目标目录和写入权限。' >&2
  exit 1
fi

chmod +x "$TARGET_DIR/scripts/run-astra.mjs"
echo "Codex 工作台已安装到 ${TARGET_DIR}，请重启 Antigravity。"
if ! node "$TARGET_DIR/scripts/run-astra.mjs" doctor; then
  echo '警告：环境检查未通过。若 Codex CLI 未安装或未登录，请执行 npm install -g @openai/codex && codex login' >&2
fi
exit 0

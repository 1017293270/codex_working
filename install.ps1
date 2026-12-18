& {
    $ErrorActionPreference = 'Stop'
    $PSNativeCommandUseErrorActionPreference = $false
    if (!(Get-Command node -CommandType Application -ErrorAction SilentlyContinue) -or
        [int](& node -p 'parseInt(process.versions.node, 10)') -lt 18) {
        throw '请先安装 Node.js 18 或更高版本：https://nodejs.org/'
    }

    $homeDir = $env:USERPROFILE
    if (!$homeDir) { $homeDir = $HOME }
    if (!$homeDir) { throw '无法确定用户主目录。' }
    $target = $env:AGY_PLUGIN_DIR
    if ($null -eq $target) {
        $target = Join-Path $homeDir '.gemini/config/plugins/astra-architect'
    }
    if ([string]::IsNullOrWhiteSpace($target)) { throw '目标目录不能为空。' }
    $target = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($target)
    $source = $PSScriptRoot
    $tempDir = $null
    try {
        if (!$source -or !(Test-Path -LiteralPath (Join-Path $source 'plugin.json') -PathType Leaf) -or
            !(Test-Path -LiteralPath (Join-Path $source 'scripts/run-astra.mjs') -PathType Leaf)) {
            $repo = 'https://github.com/1017293270/codex_working'
            $branch = $env:CODEX_WORKING_BRANCH
            if (!$branch) { $branch = 'main' }
            $tempDir = Join-Path ([IO.Path]::GetTempPath()) ("codex-working-" + [guid]::NewGuid())
            [void][IO.Directory]::CreateDirectory($tempDir)
            Write-Host "正在下载 Codex 工作台（$branch）…"
            try {
                $zip = Join-Path $tempDir 'plugin.zip'
                Invoke-WebRequest -UseBasicParsing -Uri "$repo/archive/refs/heads/$branch.zip" -OutFile $zip
                Expand-Archive -LiteralPath $zip -DestinationPath $tempDir
                $roots = @(Get-ChildItem -LiteralPath $tempDir -Directory)
                if ($roots.Count -ne 1) { throw '压缩包目录结构异常。' }
                $source = $roots[0].FullName
            } catch {
                Write-Warning '压缩包下载或解压失败，尝试用 Git 获取。'
                $source = Join-Path $tempDir 'checkout'
                $previousPrompt = $env:GIT_TERMINAL_PROMPT
                try {
                    $env:GIT_TERMINAL_PROMPT = '0'
                    & git clone --depth 1 --branch $branch "$repo.git" $source
                    if ($LASTEXITCODE -ne 0) { throw '获取失败，请检查网络和分支名。' }
                } finally {
                    $env:GIT_TERMINAL_PROMPT = $previousPrompt
                }
            }
        }

        # 保持内嵌 Node.js 代码为 ASCII，兼容 Windows PowerShell 5.1 的管道编码。
        @'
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
'@ | & node - $source $target $homeDir
        if ($LASTEXITCODE -ne 0) { throw '安装失败，请检查源文件、目标目录和写入权限。' }
    } finally {
        if ($tempDir) { Remove-Item -LiteralPath $tempDir -Recurse -Force }
    }

    Write-Host "Codex 工作台已安装到 $target，请重启 Antigravity。"
    & node (Join-Path $target 'scripts/run-astra.mjs') doctor
    if ($LASTEXITCODE -ne 0) {
        Write-Warning '环境检查未通过。若 Codex CLI 未安装或未登录，请执行 npm install -g @openai/codex && codex login'
        $global:LASTEXITCODE = 0
    }
}

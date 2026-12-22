# Codex 工作台（v2.6 · Antigravity 独立协同插件）

一套 **100% 独立、零外部插件依赖、零多余步骤** 的 Antigravity × Codex 顶级架构师协同插件与右侧毛玻璃质感可视化工作台：
- **Antigravity 做架构师**：主动破雾、按需方案讨论、生图定调视觉、拆分多 Agent 并行开发、反钻牛角尖把关，完工后用人话汇报并**由你自主决定是否开启独立审查 / 双路交叉验证**；
- **右侧「Codex 工作台」**：对标 Apple macOS / visionOS 毛玻璃材质与 Linear / Claude Desktop 极简工艺，支持默认与分场景模型/响应速度/思考强度配置、**`输出`**（结构化双层可折叠美化报告）、**`变更`**（红绿代码 Diff）、**`提示词`**、**`过程`** 与 **多路结果对比**，并支持任务筛选、清理已中断、完成提醒与一键无损更新。

---

## 简易一键安装

### 前置依赖
- **Node.js** `>= 18`
- **OpenAI Codex CLI** 已安装并登录：
  ```bash
  npm install -g @openai/codex
  codex login
  ```

### macOS / Linux 一行安装（支持无损升级）
```bash
curl -fsSL https://raw.githubusercontent.com/1017293270/codex_working/main/install.sh | bash
```

### Windows PowerShell 一行安装（支持无损升级）
```powershell
irm https://raw.githubusercontent.com/1017293270/codex_working/main/install.ps1 | iex
```

### 本地克隆安装（备选）
```bash
git clone https://github.com/1017293270/codex_working.git
cd codex_working
./install.sh        # macOS / Linux
# 或 .\install.ps1  # Windows PowerShell
```

> 安装脚本会自动把插件安装到 `~/.gemini/config/plugins/astra-architect`，自动写入当前用户的本机绝对路径，并在升级时**完整保留你的历史运行记录和已选模型（`state/`）**。

---

## 启用与使用

1. **启用插件**：安装完成后重启一次 Antigravity 桌面端（或刷新 Plugins 页面），确认 **`Codex 工作台`** 开关已打开。
2. **打开右侧工作台**：在右侧边栏打开 **`Codex 工作台`**，顶栏可直接切换本机可用 Codex 模型（如 `GPT-6.3-Astra`、`GPT-6.2-Astra`、`GPT-6.2-Sol` 等），点击顶栏右上角配置图标即可进入独立「模型与思考强度」配置页，按场景（开发执行 / 代码审查 / 方案讨论 / 定点修改 / 根因排查）分别设定思考强度，后续派发会自动沿用。
3. **左侧正常聊天提需求**：
   - 纯问答 / 单独生图 / 1–3 行极轻改动：Antigravity 直接秒回；
   - 开发 / UI / 修 Bug / 重构：Antigravity 自动拆解边界并派发给 Codex 执行（可拆多模块时并行开发），右侧毫秒级实时流式查看 **输出 / 提示词 / 过程**；
   - 完工自测通过后，Antigravity 会先向你汇报结果并**询问是否需要拉起独立 Codex 审查或双路交叉验证**，绝不强行消耗额外额度；
   - 哪次不想调用 Codex，直接说一句「这次不用 Codex，你自己写」即可退让。

---

## 核心特性

- **完全独立自包含**：内置纯 Node.js ESM 运行器 `scripts/run-astra.mjs` 与专属 Sidecar 后端 `sidecars/architect-workbench/server.mjs`，零外部 npm 依赖、零外部插件依赖。
- **毫秒级实时流式推送**：基于 `fs.watch` 的异步长轮询（`GET /api/run?wait=5000`），Codex 每输出一条解说、命令、文件修改或最终报告约 **15ms** 内实时呈现；运行中自动跟随滚动，上滑自动暂停并浮现 `↓ 回到最新`。
- **一屏看清双端信息与代码变更**：顶栏自由切模型；阅读区一键切 **`输出`**（结构化状态摘要 + 分节/代码块可折叠 + 整板可收起为底部迷你条）、**`变更`**（实时 Git 红绿 Diff 与按文件折叠）、**`提示词`**（Gemini 发送的完整原始指令 + 字数行数统计）、**`过程`**（垂直构建日志时间轴），多路审查/方案时还可一键打开 **`对比`** 视图。
- **独立配置中心、任务管理与一键无损更新**：独立配置页支持按场景（开发/审查/方案/修改/排查）设定 6 档思考强度（`低`/`中`/`高`/`极高`/`超高`/`ultra`）、可选按场景覆盖模型、响应速度（标准/极速）与桌面完成提醒；任务列表支持筛选、清理已中断、单条删除、批量停止与缓存命中统计；自动检测新版本并预览更新日志，一键无损更新且完整保留 `state/` 历史与配置。
- **Antigravity Mobile 手机版支持（Remote Control）**：桌面端运行工作台时自动伴生仅绑定 `127.0.0.1` 的本机预览端口（默认 `http://localhost:18790`，可在配置页一键复制），支持手机 Remote Control 直接在 App 内点开完整毛玻璃工作台与 `?conv=` 对话深链；已针对 iPhone / Android / 折叠屏与 iPad 优化触控热区、安全区与防误删；也可直接在手机聊天中口头修改模型、思考强度与响应速度。
- **明暗双主题与毛玻璃质感**：全部 CSS 变量采用独立 `--aw-*` 命名空间，采用 Apple 风格多层磨砂玻璃材质，彻底免疫宿主主题变量冲突，自动同步 Antigravity 浅色/深色主题。

---

## 卸载与体检

```bash
# 环境体检
node ~/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs doctor

# macOS / Linux 一键卸载（保留历史记录加 --keep-state）
curl -fsSL https://raw.githubusercontent.com/1017293270/codex_working/main/uninstall.sh | bash
```

```powershell
# Windows PowerShell 一键卸载
irm https://raw.githubusercontent.com/1017293270/codex_working/main/uninstall.ps1 | iex
```

## License

MIT

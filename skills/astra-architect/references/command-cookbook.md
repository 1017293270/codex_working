# `run-astra.mjs` 精确命令速查手册（零多余步骤）

> **字面量绝对路径铁律**：永远直接写完整绝对路径，不要使用 `$VAR`、`$(...)`、`&&`、`;` 或 `|` 拼接命令。
>
> 内置运行器：`node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs`
> 右侧毛玻璃工作台：`[Codex 工作台](sidecar://astra-architect/architect-workbench/)`（默认同时省略 `--model`、`--effort` 与 `--service-tier` 即可自动采用你在工作台设定的默认/分场景模型、响应速度与各场景思考强度；仅单次覆盖时再显式传入！）

---

## 1. 只读方案共创讨论（strict `-s read-only`）

```bash
node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs review /abs/path/to/workspace /abs/path/to/artifact_dir/scratch/plan_r1_spec.md --conv-id "conv-<Conversation ID>" --role plan --label "方案讨论"
```

---

## 2. 单路开发 & 附生图 `--image`

```bash
# T1 轻量直派（1 轮直达，免写 spec；省略 --effort 自动沿用「开发执行」配置）
node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs execute /abs/path/to/workspace --conv-id "conv-<Conversation ID>" --role execute --label "轻量改动" --prompt "<目标 + 白名单 + Non-Goals + 必跑测试 + 2-3次熔断 + 禁止git commit>"

# T2 正式开发（支持附 --image 视觉参考稿）
node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs execute /abs/path/to/workspace /abs/path/to/artifact_dir/scratch/task_spec.md --conv-id "conv-<Conversation ID>" --role execute --label "主力开发" --image /abs/path/to/ui_ref.jpg
```

---

## 3. 多 Agent 并行开发（2–4 路并行 + 收口清理）

同一回合并行发起 2–4 个 `run_command`（Git 仓库优先加 `--worktree` 物理隔离；非 Git 时去 `--worktree` 并严格隔离文件白名单）：

```bash
node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs execute /abs/path/to/workspace /abs/path/to/artifact_dir/scratch/lane1_spec.md --conv-id "conv-<Conversation ID>" --role lane --label "后端API" --worktree
```

```bash
node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs execute /abs/path/to/workspace /abs/path/to/artifact_dir/scratch/lane2_spec.md --conv-id "conv-<Conversation ID>" --role lane --label "前端UI" --worktree --image /abs/path/to/ui_ref.jpg
```

```bash
# 清理临时 worktree
node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs cleanup-worktree /abs/path/to/worktree --delete-branch
```

---

## 4. 并行双路正交审查交叉验证（同一回合发出 2 条 `review`）

```bash
# A 路：防御可靠性审查（省略 --effort 自动沿用「代码审查」配置）
node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs review /abs/path/to/workspace /abs/path/to/artifact_dir/scratch/cv_r1_reliability_spec.md --conv-id "conv-<Conversation ID>" --role review-redteam --label "可靠性审查"
```

```bash
# B 路：需求与接口核对审官
node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs review /abs/path/to/workspace /abs/path/to/artifact_dir/scratch/cv_r1_contract_spec.md --conv-id "conv-<Conversation ID>" --role review-contract --label "需求与接口核对"
```

---

## 5. 定点修改（`resume`）、切换模型/思考强度与体检（`doctor`）

```bash
node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs resume /abs/path/to/workspace /abs/path/to/artifact_dir/scratch/fix_r1.md --session <executor_session_id> --conv-id "conv-<Conversation ID>" --role resume --label "定点修改"

# 查看当前生效配置（默认/分场景模型、速度、思考强度）与手机预览地址
node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs show-config

# CLI 手动切换默认/分场景模型、响应速度与思考强度（与工作台双向同步）
node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs set-model --model gpt-6.3-astra
node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs set-model --category resume --model gpt-6.2-sol
node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs set-service-tier --service-tier priority

# CLI 按场景配置思考强度（category: execute|review|plan|resume|debug，effort: low|medium|high|xhigh|max|ultra）
node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs set-effort --category review --effort xhigh
node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs set-effort --reset

# 若纯 CLI Remote Control（未开桌面 App）需要临时拉起手机预览服务
ASTRA_WORKBENCH_STANDALONE=1 ASTRA_WORKBENCH_PORT=18790 node <USER_HOME>/.gemini/config/plugins/astra-architect/sidecars/architect-workbench/server.mjs

node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs doctor
```

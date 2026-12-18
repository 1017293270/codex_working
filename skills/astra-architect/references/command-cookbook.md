# `run-astra.mjs` 精确命令速查手册（零多余步骤）

> **字面量绝对路径铁律**：永远直接写完整绝对路径，不要使用 `$VAR`、`$(...)`、`&&`、`;` 或 `|` 拼接命令。
>
> 内置运行器：`node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs`
> 右侧极简工作台：`[Codex 工作台](sidecar://astra-architect/architect-workbench/)`（默认省略 `--model` 即可自动采用你在工作台顶栏选定的 Codex 模型，未选时默认 `gpt-6.3-astra`！）

---

## 1. 只读方案共创讨论（strict `-s read-only`）

```bash
node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs review /abs/path/to/workspace /abs/path/to/artifact_dir/scratch/plan_r1_spec.md --conv-id "conv-<Conversation ID>" --role plan --label "方案讨论" --effort high
```

---

## 2. 单路开发 & 附生图 `--image`

```bash
# T1 轻量直派（1 轮直达，免写 spec）
node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs execute /abs/path/to/workspace --conv-id "conv-<Conversation ID>" --role execute --label "轻量改动" --effort medium --prompt "<目标 + 白名单 + Non-Goals + 必跑测试 + 2-3次熔断 + 禁止git commit>"

# T2 正式开发（支持附 --image 视觉参考稿）
node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs execute /abs/path/to/workspace /abs/path/to/artifact_dir/scratch/task_spec.md --conv-id "conv-<Conversation ID>" --role execute --label "主力开发" --effort high --image /abs/path/to/ui_ref.jpg
```

---

## 3. 多 Agent 并行开发（2–4 路并行 + 收口清理）

同一回合并行发起 2–4 个 `run_command`（Git 仓库优先加 `--worktree` 物理隔离；非 Git 时去 `--worktree` 并严格隔离文件白名单）：

```bash
node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs execute /abs/path/to/workspace /abs/path/to/artifact_dir/scratch/lane1_spec.md --conv-id "conv-<Conversation ID>" --role lane --label "后端API" --effort high --worktree
```

```bash
node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs execute /abs/path/to/workspace /abs/path/to/artifact_dir/scratch/lane2_spec.md --conv-id "conv-<Conversation ID>" --role lane --label "前端UI" --effort high --worktree --image /abs/path/to/ui_ref.jpg
```

```bash
# 清理临时 worktree
node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs cleanup-worktree /abs/path/to/worktree --delete-branch
```

---

## 4. 并行双路正交审查交叉验证（同一回合发出 2 条 `review`）

```bash
# A 路：防御可靠性审查（避免渗透词汇触发安全过滤器误杀）
node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs review /abs/path/to/workspace /abs/path/to/artifact_dir/scratch/cv_r1_reliability_spec.md --conv-id "conv-<Conversation ID>" --role review-redteam --label "可靠性审查" --effort xhigh
```

```bash
# B 路：需求与接口核对审官
node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs review /abs/path/to/workspace /abs/path/to/artifact_dir/scratch/cv_r1_contract_spec.md --conv-id "conv-<Conversation ID>" --role review-contract --label "需求与接口核对" --effort high
```

---

## 5. 定点修改（`resume`）、切换模型与体检（`doctor`）

```bash
node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs resume /abs/path/to/workspace /abs/path/to/artifact_dir/scratch/fix_r1.md --session <executor_session_id> --conv-id "conv-<Conversation ID>" --role resume --label "定点修改" --effort high

# CLI 手动切换工作台默认模型（与工作台顶栏下拉框同步）
node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs set-model --model gpt-6.3-astra

node <USER_HOME>/.gemini/config/plugins/astra-architect/scripts/run-astra.mjs doctor
```

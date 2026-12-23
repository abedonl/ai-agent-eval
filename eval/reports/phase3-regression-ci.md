# Phase 3 报告：回归模式与 CI 门禁

- 日期：2026-11-26
- 目标：按设计文档 §7 Phase 3 打通「基线 → 回归比对 → 红节点门禁 → finding 生命周期 → 复现」闭环
- 前置状态：Phase 3 此前为零实现（无基线库、无 regress/repro 子命令、无红节点门禁、finding 无 stable_id）

## 1. 实现清单

| 能力 | 文件 | 说明 |
| --- | --- | --- |
| 基线存储 | `src/baseline/baseline.ts` | 按 `harness_version` 分键；追加式不覆盖；`latestPassing` 取最近一条 achieved 且 0 红节点 |
| 基线 CLI | `src/cli.ts` `baseline save/list/latest` | 从 run-dir 读 harness_version 自动分键，记录红节点 ID 与 finding 状态 |
| finding stable_id | `src/findings/findings.ts` | `SF-<12hex>` = sha256(scenario\|kind\|归一化label)，**不含 defect salt**；upsert 按 stable_id 匹配（旧文件按 finding_id 兜底） |
| fixed 入口 | `markFindingFixed` + `finding fix` CLI | 显式标记 fixed，闭合 finding→fix→regress→fixed；verify 仍不自动标 fixed |
| 回归一致率 | `src/regress/compare.ts` + `regress` CLI | 终态必须相同；旧 stable_id 状态须一致；新 ID 单独报告不计失败；动作序列归一化编辑距离仅辅助 |
| 红节点门禁 | `src/ci/gate.ts` + `gate` CLI | 当前树红节点集合 vs 基线：新增红节点即失败，消失即修复通过；退出码 0/1 供 CI 使用 |
| 会话启动前检查 | `src/ci/session-preflight.ts` + `preflight` CLI | 检查 SESSIONNAME 非 Services + 前台窗口可读；**不绕过锁屏/保活**（基础设施 owner 职责） |
| 复现 | `repro` CLI | 读 run.json 重建 scenario/persona/app/pacing 重跑，比对终态；默认复用原 `run_seed`，旧 run 回退到 `data.seed`/`pacing.seed`（`legacy`），`--seed` 可覆盖 |
| 运行种子 | `src/run/seed.ts` + `--seed` | §6.4 派生 `run_seed`；覆盖数据生成/运动层/prompt 数据种子；A/B 同 replicate 双臂同 seed |

## 2. 端到端验证（真实 run 数据）

用 F3 幂等场景的两条同 harness_version (`8b68…9911bb`) run 做对照：
- 基线：`functional-v1/f3-idempotent`（achieved，旧 goal 的 unexercised 假阴性）
- 当前：`functional-v2/f3-confirmed`（false_success，真缺陷，orders=2）

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 保存基线 | `baseline save --run-dir …/f3-idempotent` | key=harness_version，achieved，red_node_ids=[] |
| 最新通过基线 | `baseline latest --key …` | 返回该 achieved 记录 |
| 回归比对（缺陷） | `regress --run-dir …/f3-confirmed` | `consistent=false`，reason=`outcome achieved -> false_success`，exit **1** |
| 红节点门禁（缺陷） | `gate --run-dir …/f3-confirmed --key …` | `passed=false`，4 个新红节点，exit **1** |
| 回归比对（通过） | `regress --run-dir …/p-lowtech…-1`（F1，key=af3ac…） | `consistent=true`，`outcome_match=true` |
| 红节点门禁（通过） | `gate --run-dir …/p-lowtech…-1 --key af3ac…（完整）` | `passed=true`，baseline_red=0/current_red=0，exit **0** |
| finding fixed | `finding fix --findings <file> --finding F-70f734d3` | status=fixed |
| finding stable_id | 重新生成 F3 树 | 4/4 finding 带 `SF-` stable_id |
| 会话检查 | `preflight` | ok=true，SESSIONNAME=Console，前台窗口可读 |
| 复现 | `repro --run-dir …/f1-normal --out …/phase3-repro-check` | repro_outcome=achieved，match=true，exit **0** |

**种子复验（2026-11-27 00:05）**：对旧 run `functional-v1/f1-normal` 执行 `repro`。首次暴露一个回退缺口——旧 run 没有 `run_seed`，被重新派生为 `2090039222`，导致生成手机号从 `15720494939` 漂到 `15290322911`。已修正为回退旧 run 的 `data.seed`（`seed_source: legacy`）并重跑：`run_seed=20261125`、`repro_seed_source=legacy_data`、data/pacing seed 与原 run 一致、终态 achieved→achieved。

**关键结论**：门禁与回归的退出码（0/1）正确，可直接被 CI 串接；通过路径与回归路径都验证到位。

## 3. 一致率判据（对齐 plan §7）

- 终态不同 → 不一致（已验证：achieved→false_success）。
- 旧 stable_id 状态变化 → 不一致；已 resolved（fixed/not_seen）的 finding 消失 → 一致（修复生效）。
- 新 stable_id（元素 ref 变化产生的新 ID）→ 单独报告，不计不一致。
- 动作序列编辑距离 `sequenceSimilarity`（归一化 Levenshtein，[0,1]）只作辅助，永不翻转 consistent。

## 4. 测试

新增 5 个测试文件：`baseline.test.ts`（5）、`finding-stable.test.ts`（6）、`regress.test.ts`（8）、`gate.test.ts`（6）、`run-seed.test.ts`（6），加上原有共 **11 文件 / 60 tests 全通过**；typecheck 通过。测试须在 Windows 上从 `D:\agent\evaluation`（盘符大写）启动，避免 Vitest 5 在盘符大小写不一致的 cwd 下出现 "runner undefined" 批量收集失败。

## 5. 已知边界 / 待办

- **无 CI workflow 文件**：项目非 git 仓库、无 `.github`。CI 接入点已就绪：自托管 Windows runner 上依次执行 `npm run eval -- preflight` → `regress` → `gate`，退出码即门槛。会话保活/防锁屏由基础设施 owner 负责，代码侧只做启动前检查。
- **run_seed 已落地，run_id 仍非确定性**：`run_seed` 由 `hash(scenario.seed, persona.seed, run_index)` 派生并记录；`--seed` 覆盖数据/运动层/prompt。`repro` 优先复用原 `run_seed`；旧 run 无该字段时回退其 `data.seed`/`pacing.seed`（`seed_source: legacy`），避免重新派生导致数据漂移。run_id 仍含 `Date.now()` 仅用于唯一性，不作确定性承诺。同 seed 不保证 LLM 逐字一致（plan 已明确不把步骤序列相同当一致）。
- **显式输入路径注入未做**：配置路径仍固定为 `eval/config|personas|scenarios`；repro 只重建参数，不注入外部配置目录。
- **基线「模型升级重跑」靠 harness_version 自然分键**：model_fingerprint 已记录但未单独作为 key 维度；若仅模型变而 harness_version 不变，需手动指定 `--key`。
- **finding stable_id 依赖场景 id**：repro/回归跨场景 id 时 stable_id 不同（设计如此，按场景隔离）。

## 6. 复现命令

```bash
# PowerShell，从 D:\agent\evaluation（盘符大写）启动
npm run typecheck
npm test
npm run eval -- baseline save --run-dir eval/ab/functional-v1/f3-idempotent
npm run eval -- baseline latest --key <harness_version>
npm run eval -- regress --run-dir eval/ab/functional-v2/f3-confirmed
npm run eval -- gate --run-dir eval/ab/functional-v2/f3-confirmed --key <harness_version>
npm run eval -- finding fix --findings <file> --finding F-70f734d3
npm run eval -- preflight
npm run eval -- repro --run-dir eval/ab/functional-v1/f1-normal --out eval/ab/phase3-repro-check
# 显式覆盖 run_seed（数据生成 + 运动层，不改 LLM 采样）
npm run eval -- run --scenario desktop-order-create --seed 42
npm run eval -- repro --run-dir eval/ab/functional-v1/f1-normal --seed 42 --out eval/ab/phase3-repro-seed42
# 旧 run 无 run_seed → 回退 data.seed；实测 seed_source=legacy，手机号与原 run 一致
npm run eval -- repro --run-dir eval/ab/functional-v1/f1-normal --out eval/ab/phase3-repro-seedcheck-legacy
```

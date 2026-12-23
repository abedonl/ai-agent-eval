# 每步不变量与视觉门禁（P1-5 后半 / P1-2 后半）

这一篇讲两个「不看终态」的判定手段，它们补的是同一类盲区：**终态是对的，过程是错的**。

- **每步不变量**：断言在**每个动作之后**都成立，而不是只在最后一秒成立。
- **视觉门禁**：把「像素变了」从"看一眼的证据"升级成"可以拦发布"，但只在场景明确要求时才升级。

两件事都遵守同一条规则：**没生效必须说出来**。不变量声明了却一次没校验、视觉门禁开了却没有基线可比，报告里都要有对应字段，不能被读成"通过"。

---

## 每步不变量

### 为什么需要

一条终态断言只回答一个问题：现在对不对。它看不见「怎么走到这里的」：

- 第 3 步开了第二笔订单，第 7 步把它删掉 → 终态「恰好一笔」通过，中间那个屏幕是坏的，而用户看到的正是中间那个。
- 第 4 步弹出 `Internal Server Error`，第 5 步重试成功 → 终态通过，但产品确实白屏过一次。
- 第 2 步焦点跑丢、第 6 步又回来 → 终态断言完全无感。

这类缺陷的共同点：**会自愈**。只有逐步校验才能留下证据。

### 怎么开

```yaml
invariants:
  max_checks: 80                 # 硬上限，防止「每个动作都校验」变成上百次探测
  rules:
    - id: one-order
      expect: { type: http_delta, method: GET, url: /api/orders, json_path: $.length, lte: 1 }
      on_fail: fail              # fail=判产品失败；warn=只记一笔
    - id: no-server-error
      expect: { type: web_text, matches: "^(?![\\s\\S]*Internal Server Error)" }
    - id: no-console-error
      expect: { type: console_no_error }
      on_fail: warn
      every: 2                   # 每两个动作校验一次
    - id: form-still-there
      expect: { type: element_state, by: { role: "textbox", name: "手机号" }, state: "visible" }
      from_step: 3               # 前两步界面本来就是空的，从第 3 步开始算
```

| 字段 | 作用 |
|---|---|
| `expect` | 和终态断言**同一套 10 种断言**，只是换了个校验时机 |
| `every` | 每 N 个动作校验一次（默认 1）；网络类断言建议 ≥3 |
| `from_step` | 从第几步开始算（默认 1）；`from_step: 3, every: 2` 校验 3/5/7，不是 4/6/8 |
| `on_fail` | `fail` 把产品判定改成失败；`warn` 只记一笔 |
| `max_checks` | 全局上限（默认 80）；到顶会在报告里标 `exhausted` |

**`signal` 类型会被 schema 拒绝**：那类信号要等整轮结束才算得出来，逐步校验只会得到一堆"不可用"，而"不可用"很容易被读成"通过"。

**桌面场景只接受 `element_text` / `element_state` / `element_absent` / `http_*`**：窗口没有 DOM、没有 URL、没有 console，`web_text` 这类会在 schema 层被拒。

**`mode: api` 场景会被拒绝**：契约运行没有逐步界面状态，声明了也永远校验不了。

### 判定与产物

破坏（`on_fail: fail`）走的是和性能预算同一条路：**只把 `pass` 变成 `fail`**，并把原因写进 `product_reason`。

```
product_reason: 不变量 one-order 在第 4 步被破坏：orders_total=2（期望 1）
```

- 已经是 `fail` 的运行不会被再"加一条理由"；`unknown` 的运行也不会被强行判失败——不可判的运行没有可加固的结论。
- 运行**不会被打断**：停下来的代价是终态证据一并消失，而破坏本身已经把判定settle了。
- `run.json` 里落 `invariants`：`checks`（校验了几次）、`evaluated`（实际校了几条）、`violations[]`（**首次**破坏的步号 + `repeats` 次数）、`exhausted`、`error`。
- 每条规则只记**第一次**破坏：同一件事失败 40 次是一个缺陷，不是 40 行。

### 三种"没生效"都写在备注里

| 情况 | 报告表现 |
|---|---|
| 一次都没校验（运行没有动作） | `checks: 0` + 备注「这不等于不变量成立」 |
| 某条规则没轮到（`from_step` / `every` 或运行太短） | 备注「N 条不变量一次都没轮到」 |
| 达到 `max_checks` | `exhausted: true` + 备注「后续步骤没有校验」 |
| 探测本身失败 | `error` 字段 + 备注，不计入违规也不算通过 |

---

## 视觉门禁

### 默认不进

视觉差异默认只是**证据**：像素变了不等于目标没达成，它可能是产品坏了，也可能是一次有意改版。所以 `scenario.visual` 默认 `gate.enabled: false`，差异不改判定。

只有场景明确写了这一段，差异才会拦发布：

```yaml
visual:
  shots:
    - id: order-list
      scope: viewport
      masks: ["[data-testid=clock]"]      # 时钟/广告这种合法变化要先遮掉
  gate:
    enabled: true
    on: [diff, size_mismatch]             # 默认就是这两个
  max_baseline_age_days: 90               # 基线过旧会在备注里提示
```

### 三条防止"假门禁"的规则

1. **`new` 不在默认门槛里**：第一次运行必然新建基线，把它算作门槛，等于场景上线第一天必定失败。
2. **`gate.enabled: true` + `on_missing_baseline: skip` 直接在 schema 层报错**：没有基线的截图永远不判差异，这个组合声称有门禁却什么都拦不住。
3. **判定只看已经落定的 `status`**：门禁不重新读图片、不重新算差异。一个地方定状态，一个地方定门槛，不会出现两套答案。

`on` 可选 `diff` / `size_mismatch` / `config_changed` / `new` / `error`。

### 进入发布门禁的路径

门禁触发 → 产品判定 `fail`（`product_reason` 写明哪张截图、差多少）→ 行为树的终点节点变红 → **pipeline 的 red gate 拦下**，`pipeline.json` 的 gate 说明里带上节点名，不再只有一个哈希。

想让某次改版合法通过，走显式动作：`npm run visual -- --promote-from <runDir>`。

### 基线年龄

`age_days` 写进每张截图的结果里，超过 `max_baseline_age_days` 时运行备注会提示"基线偏旧，建议重新推进"。

> 旧基线仍会比对，仍然可能匹配。它的问题是**比的是历史页面**：一个半年前的基线详细到能判「今天这个像素变了」，但它早已不代表产品应该长什么样。这类"干净通过"是最容易骗人的一种绿。

---

## 已知边界

1. **每步不变量不覆盖固定步骤之间的等待**：校验发生在每个步骤完成后，步骤内部（如一次 3 秒的等待里）不采样。
2. **网络类不变量有成本**：`http_*` 每次校验是一次真实请求。`max_checks` 是唯一刹车，没有按耗时分摊。
3. **不变量不能中途改**：一次运行一份配置，运行中不重新加载场景文件。
4. **视觉门禁只覆盖 web**：`visual.desktop_capture` 可拍桌面窗口证据图，但 CUA 图像会缩放且 DPI 为 `null`，只能作证据（状态 `evidence`），与 `gate` 互斥。
5. **视觉基线按 浏览器+视口+缩放 分桶**：换浏览器等于换一套基线，跨浏览器基线仍未建立。
6. **`at: [terminal, step]` 已支持每步截图**（12-08）：固定步骤场景每步一图，落到 `visual/steps/`，只作证据、不建基线也不比对。
7. **过期基线可清理**（12-08）：`npm run visual -- --prune [--apply]`，或场景 `prune_stale: true` 开跑前自动清理；时间戳不可解析的条目保留。

---

## 相关命令

| 命令 | 用途 |
|---|---|
| `npm run visual` | 列全部视觉基线（含 `created_at`） |
| `npm run visual -- --promote-from <runDir>` | 把某次运行的截图推进为基线 |
| `npm run pipeline -- --run <runDir> --key <baseline>` | 红节点门禁（视觉门禁触发后在这里拦住） |
| `npm run reqs` / `npm run a11y` | 同一套"证据必须说清覆盖口径"的其他矩阵 |

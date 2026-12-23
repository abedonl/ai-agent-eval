# 视觉回归（P1-2）

界面场景能证明「数据对不对」，证明不了「界面还在不在」。`element_state: visible` 对「按钮被弹窗盖住」依然返回 true——元素在 DOM 里、可见性也是 visible，用户却看不到。视觉回归补的就是这一层：**把界面长什么样变成可比对的证据**。

## 怎么开

在场景里加 `visual`（`platform` 必须是 `web`）：

```yaml
visual:
  on_missing_baseline: record      # record（默认）首次运行写基线；skip 永不写
  max_height: 4000                 # 全页截图最多存多高
  at: [terminal, step]             # terminal=终态（默认）；step=固定步骤每步一图（仅证据）
  prune_stale: false               # 开跑前自动清理超过 max_baseline_age_days 的基线（默认关）
  shots:
    - id: page                     # 整屏
      scope: viewport
      threshold: 0.002             # 允许 0.2% 像素变化
      pixel_tolerance: 0.1         # 单通道差 ≤ 10% 视为抗锯齿
    - id: card                     # 单个元素
      scope: element
      selector: "#card"
    - id: full                     # 整个文档
      scope: full_page
      masks: ["#clock", ".banner"] # 会被涂掉的区域（时间、广告、轮播）
```

截图发生在**终态读完之后、浏览器关闭之前**：teardown 之后再去截图，只能拍到已经关掉的页面。

`at: step` 只对**固定步骤场景**生效：每个成功执行的步骤后，把同一组 `shots` 再拍一遍，落到 `runs/<NN>/visual/steps/003-page.png`。这些图**只做证据，不建基线、不比对、不过门禁**——中间态是路径上的一个路过点，不是谁签字认可的产品终态。出错也只记录在该图的 `status: error`，不会中断后续步骤。

## 判定字典

| 状态 | 含义 | 要不要人动作 |
|---|---|---|
| `match` | 差异在阈值内 | 不用 |
| `diff` | 差异超阈值，已存差异图 | 要看一眼，可能是缺陷也可能是改版 |
| `size_mismatch` | 图宽高与基线不同（元素变高、页面变长、视口变了） | 要看，通常是布局回归 |
| `config_changed` | 基线是用**另一份截图配置**（遮罩/阈值/范围）拍的 | 确认后用 `--promote-from` 推进基线 |
| `new` | 没有基线，本次写入基线 | 不用（但这次不判差异） |
| `evidence` | 桌面窗口证据图，已落盘但不做像素比对 | 不用（本来就没比） |
| `skipped` | 无基线且策略为 `skip` | 不用，但要知道没比 |
| `error` | 截图本身失败（页面没了、选择器找不到） | 看 `harness_notes` |

`config_changed` 是这个功能里最容易被省略、也最危险的一个状态。加一条 `masks` 会改变图片本身：如果照常按像素比，就会被报成「产品有差异」；如果静默重建基线，就等于把「我们改了比较方式」伪装成「产品变了」。所以它单独成一档，必须显式推进。

## 基线

- 存放：`eval/baselines/visual/<app>/<scenario>/<shot>__<key>.png`，同目录 `meta.json` 记尺寸、环境、配置指纹、来源运行。
- 键：`浏览器-视口宽x高@缩放比`，例如 `chromium-1440x1000@1x`。**元素截图也用视口键，不用元素自身尺寸**——用元素尺寸会让「元素变高」被归档成一次全新的 `new` 基线，这正是视觉回归该抓的布局回归。
- 同一场景不同视口各自一份基线，互不覆盖。

```bash
npm run visual                                   # 列出所有基线
npm run visual -- --promote-from eval/runs/<run>  # 把这次运行的截图推成基线
npm run visual -- --promote-from <run> --only page,card
npm run visual -- --prune                        # 预览过期基线，不删
npm run visual -- --prune --max-age-days 60       # 换阈值预览
npm run visual -- --prune --apply                 # 确认后真正删除
```

推进基线是**显式命令**，运行永远不会自动覆盖基线：会自我更新的基线等于没有基线。

基线过期也有独立命令：`--prune` 默认只列不删，`--apply` 才真正删 PNG 和 `meta.json` 条目；时间戳无法解析的条目**保留**（"不知道什么时候拍的"不等于"过期"）。想在每次开跑时自动做这件事，用 `prune_stale: true`——它沿用 `max_baseline_age_days`，结果写在 `run.json` 的 `visual.prune` 里。

## 稳定性措施

截图不可重复是这类测试最常见的死因，这里逐条压过：

- `scale: "css"`：即使在 2× 屏上也输出 1× CSS 像素，同一页面在不同机器上得到同一张图。
- `animations: "disabled"` + `caret: "hide"`：关掉过渡动画与输入光标。
- 遮罩：`masks` 里的元素在截图前被涂成纯色，时间戳/广告/轮播不会每天变成假缺陷。
- 每通道容差：字体抗锯齿与 GPU 光栅化会差几个灰阶，逐像素严格相等会让门禁天天红。
- 阈值：默认 0.2%，配合元素级截图（`scope: element`）比整页比对信噪比高得多。

实测：同一页面连续两次运行，1440×1000 全屏截图 `changed_pixels = 0`；改动一句文案后 `0.415%`，并且差异包围盒精确落在文案区域。

## 桌面证据图

需要看桌面窗口长什么样时，显式打开 `desktop_capture`：

```yaml
visual:
  desktop_capture:
    max_long_edge: 1280   # 64–4096，冻结后写进报告
    scale: 1              # 0.05–1
  shots:
    - id: window
  at: [terminal, step]    # 固定步骤场景可每步一张
```

它依赖运行中已有的 CUA 客户端和窗口地址，不额外开窗、不抢焦点。`run.json` 里每张图有 `evidence_capture`（实际参数）、`key`（含 `@0x` 的未知 DPI 标记）和 `current` 路径；`gate` 会被强制记为关闭。**不要拿这些图跨机器比像素**——那测到的是 CUA 的缩放管线，不是产品。

## 判定边界

视觉结果写在 `run.json` 的 `visual` 块里，**不参与 `product_verdict`**：布局变化是要人看的证据，不是「目标没达成」的证明。web 侧配置了 `gate` 时，差异可以进 `enforced[]` 把 `pass` 硬化成 `fail`；桌面证据图永远不会触发门禁。

## 已知限制

- **桌面只做证据，不做像素基线**：CUA 的窗口图像有长边缩放上限，且 DPI / devicePixelRatio 明确报告为 `null`（不能从缩放后的图像反推）。所以 `desktop_capture` 拍到的 PNG 只落盘给人看，状态固定为 `evidence`，`visual.evidence_only=true`，门禁强制关闭——schema 层直接拒绝 `desktop_capture` 与 `gate` 同时启用，运行层再挡一次旧配置。截图参数（`max_long_edge` / `scale`）冻结并记录，键用 `cua-desktop-evidence-…@0x`（0=未知 DPI），与 web 基线完全隔离。`masks` 对桌面图不生效（CUA 没有 DOM 选择器）。
- 单浏览器、单视口：换 `web.matrix` 会因键变化而新建基线，不会误报，但也没有跨浏览器比对。
- 字体与主题：系统字体、深浅色主题变化都会被当作差异；要么固定环境，要么把常变的区域遮掉。
- 基线是二进制文件：进仓库会变大，改版时会产生「一次提交一堆 PNG」的 review 噪音。过期清理见上面的 `--prune`。

## 成本

不开模型、不开新浏览器（复用运行中的页面），每张截图约 0.1–0.5s；主要成本是**基线的长期维护**，不是执行时间。

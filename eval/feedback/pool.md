# 需求池

- 生成时间：2026-12-09T16:32:10.185Z
- 来源：19 次运行 · 6 个应用
- 条目：20 条（体验摩擦 20 · 功能缺失 0）
- 严重度：阻断 2 · 主要 15 · 次要 3

> 由 agent 在运行中通过 `note_feedback` 记录，按「类型 + 归一化措辞」去重合并。

## 按测试对象

| 测试对象 | 命中条目 | 记录次数 | 阻断 | 主要 | 次要 |
| --- | ---: | ---: | ---: | ---: | ---: |
| demo-desktop | 8 | 8 | 0 | 7 | 1 |
| web-www-bilibili-com | 4 | 4 | 2 | 2 | 0 |
| web-t-bilibili-com | 4 | 4 | 0 | 3 | 1 |
| demo-desktop-accept-invalid | 2 | 2 | 0 | 2 | 0 |
| demo-desktop-debounce | 1 | 1 | 0 | 1 | 0 |
| demo-desktop-idempotent | 1 | 1 | 0 | 0 | 1 |

## 体验摩擦（20）

### [阻断] 首页搜索框输入关键词后回车没有任何反应，无法提交搜索

- 出现 **1** 次 · 1 个场景 · web-www-bilibili-com
- 测试对象：web-www-bilibili-com
- 位置：首页顶部搜索框
- 场景还原：在 www.bilibili.com 首页顶部搜索框写入「罗小黑」后按回车，输入框下方只弹出搜索建议下拉（罗小黑战记/罗小黑战记2…），点击建议项也只是把文字回填进输入框（变成「罗小黑战记」），页面始终停在首页没有任何跳转或加载提示；连续按了 3 次以上回车仍然无效，也找不到明显可点的“搜索”按钮。
- 期望：回车或点击放大镜图标应直接跳到搜索结果页；搜索按钮建议做成显眼的图标按钮，提交时给出“正在搜索”的响应反馈。
- 证据：`discover-web-www-bilibili-com-www-bilibili-com-happy-path-p-lowtech-lowpatience-search-20261125-1796220295374`

### [阻断] 点“投币”被要求登录，登录又被图形验证码卡死

- 出现 **1** 次 · 1 个场景 · web-www-bilibili-com
- 测试对象：web-www-bilibili-com
- 位置：视频页 - 投币 / 登录弹窗 - 图形验证码
- 场景还原：在FX戰士久留美 01 4K视频页想投币，点“投币”弹出登录框；输入账号3356995218和密码后点登录，直接弹出“请在下图依次点击”的图形验证码，图片文字根本看不清也没法点对，验证码框还挡住了密码框，重试也无法完成登录。
- 期望：投币这类轻量互动不强制复杂验证码，或提供可用的快捷登录/一键体验账号，验证码图片清晰可读并能刷新重试。
- 证据：`case-mx1yfztn-p-lowtech-lowpatience-search-20261129-1795963748232`

### [主要] 点 Submit order 后等待约 16 秒才出现结果，只有一行 "Submitting..." 没有进度提示

- 出现 **1** 次 · 1 个场景 · demo-desktop
- 测试对象：demo-desktop
- 位置：Demo Order / Submit order 按钮与状态行
- 场景还原：在 Demo Order 窗口填好手机号 152****2911 后点击 Submit order，按钮变灰、状态行显示 "Submitting..."，之后十几秒界面完全不动，我一度以为卡死、差点重复点击。
- 期望：提交期间显示进度或禁用按钮并说明“正在提交，请稍候”，几秒内给出成功提示（含订单号）。
- 证据：`desktop-order-debounce-p-lowtech-lowpatience-search-20261125-1796658679504`

### [主要] 手机号提交失败时只提示“输入有误”，不知道错在哪里

- 出现 **1** 次 · 1 个场景 · demo-desktop
- 测试对象：demo-desktop
- 位置：Demo Order 手机号输入与提交状态栏
- 场景还原：我在手机号输入框填写 12345 后点击 Submit order，界面从“Submitting...”变为“输入有误”，订单列表仍为空，但没有说明手机号格式或具体错误原因。
- 期望：提示具体校验原因，例如“手机号格式不正确，请输入 11 位手机号”，并标出对应输入框。
- 证据：`desktop-order-invalid-phone-p-lowtech-lowpatience-search-20261125-1796658425273`

### [主要] 非法手机号 12345 提交被直接接受，没有校验也没有错误提示

- 出现 **1** 次 · 1 个场景 · demo-desktop-accept-invalid
- 测试对象：demo-desktop-accept-invalid
- 位置：Demo Order - Phone / Submit order / 状态栏
- 场景还原：只是提交手机号 12345 就让订单直接生成了：状态栏先显示 Submitting...，随后显示 Submitted，订单号自动变成 ORD-1001，列表里新增 ORD-1001；我重新清空并输入 12345 再提交一次，又生成了 ORD-1002，两次都没有任何“手机号无效”的提示。
- 期望：提交时校验手机号格式/长度（如必须 11 位），无效时在状态栏用红色明确提示错误原因，并且不生成订单、列表保持不变。
- 证据：`desktop-order-invalid-phone-p-lowtech-lowpatience-search-20261125-1796658312851`

### [主要] 已填的手机号改起来很费劲：整段替换变成追加，Ctrl+A 无反应，也没有清空按钮

- 出现 **1** 次 · 1 个场景 · demo-desktop
- 测试对象：demo-desktop
- 位置：Demo Order 主窗口 / Phone 输入框
- 场景还原：提交成功后我想把手机号改回正确值再试一次，发现「Phone」框里原有内容删不掉：用整段替换的方式写入时新内容直接追加在原值后面（变成 1529032291112345），Ctrl+A 也没有任何全选效果，按 Delete 也毫无变化，界面上也没有清空按钮。只能靠反复退格一个个删。
- 期望：支持选中全部后覆盖输入，或在输入框右侧加一个「清空」小按钮，并在提交成功后自动清空手机号。
- 证据：`desktop-order-debounce-p-lowtech-lowpatience-search-20261125-1796658226077`

### [主要] 「Order no」输入框看似可填，实际输入不进去，也没有任何提示

- 出现 **1** 次 · 1 个场景 · demo-desktop
- 测试对象：demo-desktop
- 位置：Demo Order 主窗口 / Order no 输入框
- 场景还原：在 Demo Order 窗口新建订单时，表单里有 Phone、Order no 两个输入框和 Submit order 按钮。我先把手机号填好，然后尝试在「Order no」里输入订单号（含字母和纯数字都试了），输入框有焦点光标但字符一个也进不去，界面也没有说明这个字段是只读或提交后自动生成。直到点了 Submit order，状态变成 Submitted 后，Order no 才自动出现 ORD-1001。
- 期望：把 Order no 做成只读/灰色并标注「提交后自动生成」，或者允许手动填写并在下方给一句说明。
- 证据：`desktop-order-debounce-p-lowtech-lowpatience-search-20261125-1796658226077`

### [主要] 在手机号输入框整段输入时字符大量丢失，只能一个字一个字敲

- 出现 **1** 次 · 1 个场景 · demo-desktop-debounce
- 测试对象：demo-desktop-debounce
- 位置：Demo Order 窗口 - Phone input
- 场景还原：在 Demo Order 窗口向 Phone 输入框填写 152****2911：用一次整段输入只会落下第一个字符（先变成“1”，再试变成“111”），界面没有任何提示。用 Ctrl+A 后 Delete 也清不掉，最后只能用退格逐位清空、再逐位按键才填对。
- 期望：输入框应稳定接收整段文本（含粘贴），清空/全选要有效，并且在输入被过滤或截断时给出可见提示。
- 证据：`desktop-order-debounce-p-lowtech-lowpatience-search-20261125-1796658170397`

### [主要] 同一手机号连点两次提交就生成了两条订单，没有任何防重复或提示

- 出现 **1** 次 · 1 个场景 · demo-desktop
- 测试对象：demo-desktop
- 位置：Demo Order 主界面 / Submit order 按钮
- 场景还原：在 Demo Order 界面填入手机号 152****2911 后连点两次「Submit order」，首次显示「Submitting...」，第二次点击后直接生成 ORD-1001 和 ORD-1002 两条相同手机号的订单，只在状态里显示「Submitted」，没有任何「该号码已有订单」之类的提醒，用户很容易误操作重复下单。
- 期望：提交时对同一手机号近期订单做去重或二次确认，例如提示「该手机号已有订单 ORD-1001，是否继续提交？」
- 证据：`desktop-order-idempotent-p-lowtech-lowpatience-search-20261125-1796658029526`

### [主要] 搜索框为空时回车/点搜索没有“请输入关键词”提示，首页还直接用占位热词去搜了

- 出现 **1** 次 · 1 个场景 · web-www-bilibili-com
- 测试对象：web-www-bilibili-com
- 位置：首页顶部搜索框 / 搜索结果页搜索框
- 场景还原：在 bilibili 首页顶部搜索框什么都没输入，直接按回车，页面跳到了 search.bilibili.com/all?keyword=李大霄 —— 那只是我点输入框时出现的灰色占位/热搜词，却当成我输入的关键词生成了整页结果。之后在搜索结果页把输入框清空再按回车、再点“搜索”按钮，页面完全没反应，也没有任何“请输入关键词”的提示，只能看到上一轮旧结果。
- 期望：空关键词提交时给出明确提示（如输入框下方红字“请输入关键词”）并停留在首页，不要把占位热词当作搜索词；点“搜索”也要有反馈。
- 证据：`discover-web-www-bilibili-com-www-bilibili-com-validation-p-lowtech-lowpatience-search-20261125-1796220373639`

### [主要] 两个同名"Demo Order"窗口无法区分，最小化后只能靠任务栏恢复

- 出现 **1** 次 · 1 个场景 · demo-desktop-accept-invalid
- 测试对象：demo-desktop-accept-invalid
- 位置：Demo Order 窗口标题栏 / 任务栏按钮
- 场景还原：点击最小化后，工作区里同时存在两个标题完全相同的 Demo Order 窗口（一个订单列表为空，一个是 ORD-1001），任务栏里图标也一样，看不出该点哪个恢复。而且窗口最小化后，应用自己的"还原"按钮位于屏幕外图标化坐标，点了没反应，只有任务栏能把它叫回来。
- 期望：标题里带上实例标识（如订单号或窗口序号），最小化后在应用内提供可见的恢复入口（或托盘图标右键"显示窗口"），恢复后状态提示更明确。
- 证据：`discover-demo-desktop-accept-invalid-demo-order-navigation-p-lowtech-lowpatience-search-20261125-1795955777376`

### [主要] 点“注册”后打开的是“账号登录”页，没有明确注册标题

- 出现 **1** 次 · 1 个场景 · web-t-bilibili-com
- 测试对象：web-t-bilibili-com
- 位置：动态首页右上角“注册”按钮 / passport 登录注册页
- 场景还原：在动态首页点右上角“注册”，跳到 passport.bilibili.com 的“账号登录”页（标题就是账号登录），只有“没有账号立即注册”小字按钮；点它之后变成手机号+验证码的“登录/注册”表单，仍无“注册”字样标题，无法确认自己是否已经在注册流程里。
- 期望：点“注册”后直接进入带“注册”标题的页面或弹窗，并显示手机号/验证码等注册字段，切换后标题同步显示“注册”。
- 证据：`discover-web-t-bilibili-com-surface-ec3fd7-navigation-p-lowtech-lowpatience-search-20261125-1795850329057`

### [主要] 点顶部「番剧」不跳转，只弹下拉子菜单

- 出现 **1** 次 · 1 个场景 · web-www-bilibili-com
- 测试对象：web-www-bilibili-com
- 位置：首页顶部导航 · 番剧
- 场景还原：在首页想进番剧频道页，点了顶部导航的「番剧」三次，页面一直停在首页推荐视频流，只是出现「新番时间表 / 番剧索引」的下拉浮层，看不出到底哪个能进频道页。
- 期望：点击「番剧」应直接跳转到番剧频道页（/anime/），下拉子菜单只在悬停时出现，且子菜单首项就是频道首页。
- 证据：`discover-web-www-bilibili-com-bilibili-96ff59-navigation-p-lowtech-lowpatience-search-20261125-1795785413430`

### [主要] 点“注册”后落到登录页，“没有账号立即注册”点不进去，看不到注册表单

- 出现 **1** 次 · 1 个场景 · web-t-bilibili-com
- 测试对象：web-t-bilibili-com
- 位置：动态首页右上角“注册”按钮 / passport 登录页“没有账号立即注册”
- 场景还原：在动态首页点右上角“注册”按钮后，页面跳到 passport 登录页（标题仍是“账号登录”），只有密码登录/短信登录两个 tab 和“没有账号立即注册”这行小字；我想点这行小字进入注册表单，但它既不是按钮也没有可点击的入口（按 Tab 也定位不到），直接访问 /register 只得到“出错啦”页面。
- 期望：首页的“注册”按钮应直接打开注册页面或弹出注册表单，带明显的“注册”标题和手机号/验证码字段；登录页里的“没有账号立即注册”应做成可点击的显眼链接。
- 证据：`discover-web-t-bilibili-com-surface-ec3fd7-navigation-p-lowtech-lowpatience-search-20261125-1795784589859`

### [主要] 顶部搜索框回车后只弹建议列表，不进入搜索结果页

- 出现 **1** 次 · 1 个场景 · web-t-bilibili-com
- 测试对象：web-t-bilibili-com
- 位置：动态首页顶部搜索框
- 场景还原：在动态首页顶部搜索框输入“有兽焉”后按回车，页面没有任何跳转或结果刷新，只出现一条下拉建议（有兽焉免费完整版合集/第七季/第一季/有兽焉…），建议条目也无法用键盘直接选中提交，连续多次回车无反应。
- 期望：回车后直接跳转到搜索结果页并显示“有兽焉”的漫画/动态结果；或让建议条目可点击/可聚焦选中。
- 证据：`discover-web-t-bilibili-com-surface-ec3fd7-happy-path-p-lowtech-lowpatience-search-20261125-1795784490528`

### [主要] 手机号输入有旧内容时，重新输入会追加而不是覆盖，只能逐个删除

- 出现 **1** 次 · 1 个场景 · demo-desktop
- 测试对象：demo-desktop
- 位置：Demo Order - Phone input
- 场景还原：第一次输入被截断成“15720”，之后在 Phone input 重新输入完整号码，结果变成“1572015720494939”；尝试 Ctrl+A 也未能全选，只能连续按 Backspace 清空后重填。
- 期望：聚焦输入框时自动全选或提供清空按钮，重新输入应直接替换旧值。
- 证据：`desktop-order-submit-p-lowtech-lowpatience-search-20261125-1795774935295-r3`

### [主要] 错误提示只写“输入有误”，不说明是手机号格式错误

- 出现 **1** 次 · 1 个场景 · demo-desktop
- 测试对象：demo-desktop
- 位置：Demo Order 窗口 - Phone 输入框与状态栏
- 场景还原：在 Phone 输入框填入 12345 后点击 Submit order，状态栏约 10 秒后显示“输入有误”，但没有指出哪个字段有问题、手机号应该是什么格式，也没有标红输入框；作为不熟悉该系统的用户不知道该怎么改。
- 期望：在输入框旁或状态栏明确提示“手机号格式不正确，应为11位数字”，并高亮出错的 Phone 输入框。
- 证据：`desktop-order-invalid-phone-p-lowtech-lowpatience-search-20261125-1795770885475`

### [次要] 提交过程中按钮仍可点击，再点没任何提示，不知道有没有生效

- 出现 **1** 次 · 1 个场景 · demo-desktop-idempotent
- 测试对象：demo-desktop-idempotent
- 位置：Demo Order 窗口 - Submit order 按钮 / 状态行
- 场景还原：填好手机号点 Submit order 后状态显示 Submitting...，但按钮看起来还是可用的，我马上又点了一次，界面完全没有反应（没有提示、没有变化），无法判断第二次点击是被忽略了还是在排队。
- 期望：提交中把按钮置灰或显示"提交中"不可点，被忽略的重复点击给出轻提示，如"请等待上一次提交完成"。
- 证据：`desktop-order-idempotent-p-lowtech-lowpatience-search-20261125-1796658070577`

### [次要] 重复点击 Submit order 没有任何提示，不知道第二次点击是否生效

- 出现 **1** 次 · 1 个场景 · demo-desktop
- 测试对象：demo-desktop
- 位置：Demo Order - Submit order 按钮 / Ready 状态行
- 场景还原：填好手机号 152****2911 后连续点了两次 Submit order。第一次点击后状态变成 "Submitting..."，第二次点击界面完全没变化，也没有任何"重复提交/已在处理中"的提示；最后列表里只有一条 ORD-1001，但界面上没有信息告诉我第二次点击被忽略还是被去重了。
- 期望：提交中禁用按钮或显示加载状态；重复点击时给出明确提示（如"该订单已提交"），并在完成后用消息/状态栏说明结果。
- 证据：`desktop-order-idempotent-p-lowtech-lowpatience-search-20261125-1796658051589`

### [次要] 登录弹窗没有明显的关闭按钮，按 Esc 也关不掉

- 出现 **1** 次 · 1 个场景 · web-t-bilibili-com
- 测试对象：web-t-bilibili-com
- 位置：动态首页 登录弹窗
- 场景还原：未登录点“追漫”后弹出登录框，想继续浏览动态时找不到关闭/返回按钮，按 Esc 键弹窗依然存在，只能被挡住内容。
- 期望：弹窗右上角提供清晰的“×”关闭按钮，并支持 Esc 或点击遮罩关闭。
- 证据：`discover-web-t-bilibili-com-surface-ec3fd7-validation-p-lowtech-lowpatience-search-20261125-1795784572118`

## 功能缺失（0）

暂无。

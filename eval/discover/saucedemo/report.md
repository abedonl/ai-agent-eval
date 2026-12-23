# web-www-saucedemo-com 自主发现测试汇总

- 目标类型：Web 网站
- 入口：https://www.saucedemo.com/inventory.html
- 登录：登录成功，当前地址 https://www.saucedemo.com/inventory.html
- 识别界面：8，生成任务：2，achieved：2
- 未覆盖界面：7

## 覆盖矩阵

| 界面 | 路径 | 任务 | 通过 | 能力类型 |
|---|---|---:|---:|---|
| Swag Labs | 入口 | 2 | 2 | happy_path/search |
| Cart, empty | Cart, empty | 0 | 0 | — |
| View details for Sauce Labs Backpack | View details for Sauce Labs Backpack | 0 | 0 | — |
| View details for Sauce Labs Bike Light | View details for Sauce Labs Bike Light | 0 | 0 | — |
| View details for Sauce Labs Bolt T-Shirt | View details for Sauce Labs Bolt T-Shirt | 0 | 0 | — |
| View details for Sauce Labs Fleece Jacket | View details for Sauce Labs Fleece Jacket | 0 | 0 | — |
| View details for Sauce Labs Onesie | View details for Sauce Labs Onesie | 0 | 0 | — |
| Dynamic Catalog | Open Menu > Dynamic Catalog | 0 | 0 | — |

## 未纳入的入口

- Open Menu：展开式菜单，仅用于发现其中导航项
- All Items：点击后页面内容没有变化

## 任务明细

| # | 界面 | 类型 | 结果 | judge | 工具 | 错误 | 耗时(s) | 任务 |
|---:|---|---|---|---|---:|---:|---:|---|
| 1 | Swag Labs | happy_path | achieved | pass | 5 | 0 | 16.2 | 在 Swag Labs 商品列表页，点击 Sauce Labs Backpack 卡片上的 Add to cart 按钮，期望该商品被加入购物车：右上角购物车控件由「Cart, e… |
| 2 | Swag Labs | search | achieved | pass | 20 | 0 | 58.8 | 在 Swag Labs 商品列表页，操作顶部 Sort products 下拉框，从 Name (A to Z) 切换为 Price (low to high)，期望商品卡片按价格… |


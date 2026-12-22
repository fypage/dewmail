# 露水信箱 DewMail

> 基于 **Cloudflare Workers + D1 + Email Routing** 的临时域名邮箱。打开页面就拿到一个 10 分钟有效的临时地址，收验证码、复制、换一个，到期自动销毁。

- 前台：`https://<你的域名>/`；运营台：`https://<你的域名>/admin`（把 `<你的域名>` 换成自己的自定义域名）
- 本项目完全运行在 Cloudflare 免费额度内：1 个 Worker、1 个 D1 数据库、Email Routing（免费）。

## 功能

- **打开即用**：首次进入自动生成 `形容词-4位随机码@域名` 地址（如 `mint-7q4k@example.com`），10 分钟 TTL，倒计时实时显示，到期后地址与邮件一起销毁。
- **真实收信**：Cloudflare Email Routing 的 catch-all 规则把 `*@example.com` 投递给 Worker 的 `email()` 处理器；`postal-mime` 解析邮件正文/HTML，自动提取 `482 913` 这类验证码并放大展示。
- **实时收件箱**：每 4 秒轮询，未读圆点、发件人/主题/相对时间；邮件详情页提供验证码大框、一键复制验证码、复制地址、查看原始邮件。
- **「换一个」**：轮换当前地址（旧地址立即失效，记入「历史地址」）。
- **多域名 & 两种收信模式**：域名池由后台维护；多个域名时可切换「独立地址」（每个域名一个独立邮箱）与「共享收件箱 catch-all」（同一前缀在所有域名上生效，邮件汇总到一个收件箱并标注收件域名）。只有一个域名时自动隐藏相关 UI。
- **运营台**（`/admin`，令牌登录）：总览 KPI、24 小时每小时收信趋势（内联 SVG）、域名池状态、最近事件；域名池管理 —— 添加 / 启用停用 / 删除 / 角色、MX·SPF·DKIM·DMARC 标记、24h 收信数。
- **演示邮件**：`DEMO=1` 时收件箱空态会出现「收一封演示邮件」按钮（GitHub 验证码 / Figma 邀请 / Discourse 欢迎信），没有真实邮件时也能体验完整链路；设为 `DEMO=0` 可关闭该接口。
- **零依赖前端**：原生 HTML + CSS + JS，无框架、无外链、无构建步骤；移动端 / 桌面端响应式，沿用「暖白 + 深墨绿 + 露水绿」设计令牌。

## 架构

```text
                     ┌─────────────────────────────┐
 发任意邮件到         │  Cloudflare Email Routing   │
 <前缀>@example.com ─▶│  catch-all → Worker email() │
                     └──────────────┬──────────────┘
                                    ▼
 浏览器（public/ 静态资源）     ┌──────────────┐        ┌───────────┐
   │ fetch /api/*             │  Worker      │  SQL   │ D1        │
   └──────────────────────────▶│ src/index.js │◀──────▶│ dewmail.db│
                               │  + store.js  │        └───────────┘
                               └──────────────┘
```

- 静态资源通过 Workers **Static Assets** 绑定（`env.ASSETS`）同一 Worker 提供，无需单独托管。
- 所有时间戳为毫秒；过期邮箱在创建新邮箱时惰性清理（`cleanupExpired`），过期后接口直接返回 404。
- 没有可用的收信域名时，也可以调用 `POST /api/inbound`（HTTP 收信入口）或 `POST /api/demo/send` 联调。

## 目录结构

```text
.
├── public/            # 前端静态资源（Workers Assets）
│   ├── index.html     # 收件台 / 邮件详情 / 历史地址 / 域名 / 设置
│   ├── style.css
│   ├── app.js
│   ├── admin.html     # 运营台（/admin）
│   ├── admin.css
│   └── admin.js
├── src/
│   ├── index.js       # Worker 入口：HTTP API 路由 + email() 处理器
│   └── store.js       # D1 数据层：邮箱、邮件、域名池、事件、后台统计
├── schema.sql         # D1 建表语句
├── wrangler.toml      # Worker 配置（D1 绑定、静态资源、自定义域名、变量）
├── tests/
│   └── unit.test.mjs  # node --test：验证码提取 / 发件人解析 / 域名状态 / MIME 解析
├── LICENSE            # MIT
└── README.md
```

## 部署

前置：Cloudflare 账号、一个已接入 Cloudflare 的域名（下文以 `example.com` 为例，请替换成自己的域名）、Node.js 20+。

```bash
npm install

# 1) 建库：把返回的 database_id 填进 wrangler.toml 的 [[d1_databases]]
npx wrangler d1 create dewmail

# 2) 建表
npx wrangler d1 execute dewmail --remote --file=./schema.sql

# 3) 后台令牌（运营台登录用）
npx wrangler secret put ADMIN_TOKEN

# 4) 部署
npx wrangler deploy
```

`wrangler.toml` 里需要按自己的情况修改：

| 配置 | 说明 |
|---|---|
| `routes = [{ pattern = "dew.example.com", custom_domain = true }]` | 给 Worker 绑定的自定义域名；删掉则改设 `workers_dev = true` 走 `*.workers.dev` |
| `workers_dev = false` | 默认不开放 `*.workers.dev` 子域，只从自己的域名访问 |
| `[[d1_databases]] database_id` | 第 1 步返回的 D1 数据库 ID |
| `[vars] DEFAULT_DOMAIN` | 首次启动自动写入域名池的域名（只写一次，由 `meta` 表标记） |
| `[vars] DEFAULT_TTL` | 默认 TTL 秒数，默认 `600`（10 分钟） |
| `[vars] DEMO` | `1` 开启演示邮件 / `0` 关闭 |

> 提示：部分环境里 Wrangler 4 的自动配置探测（autoconfig）会卡住，可加 `--no-autoconfig`，例如 `npx wrangler deploy --no-autoconfig`。

### 接入 Email Routing（真实收信）

对每个要作为临时邮箱的域名，在 Cloudflare 控制台：

1. 域名 → **Email → Email Routing** → 启用（Cloudflare 会自动写入 MX / SPF / DKIM 记录）。
2. **Routing rules** → Catch-all address → Edit → Action 选 **Send to a Worker** → 选择 `dewmail` → 保存并启用。

之后发给 `<任意前缀>@example.com` 的邮件会进入 Worker 的 `email()`：

- 匹配到未过期的邮箱 → 入库；能识别验证码时自动提取；
- 没匹配到（前缀不存在或已过期）→ 调 `message.setReject('550 5.1.1 No such mailbox')` 拒收。

多域名时每个域名都要在自己的 zone 里做一次 Email Routing → Worker 规则；Worker 里的域名池在运营台「域名池」页面维护（`enabled` 的域名才会收信和出现在前台）。

## API

全部返回 JSON。除后台接口外无需鉴权（同源）。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 健康检查 |
| GET | `/api/config` | 启用域名、默认 TTL、demo 开关 |
| POST | `/api/mailboxes` | 创建邮箱 `{mode?: "separate"\|"shared", domain?, local?, ttl?}` |
| GET | `/api/mailboxes/:token` | 邮箱信息 + 邮件列表 |
| POST | `/api/mailboxes/:token/rotate` | 换一个地址（旧 token 立即失效） |
| DELETE | `/api/mailboxes/:token` | 立即销毁邮箱与邮件 |
| GET | `/api/mailboxes/:token/messages/:id` | 邮件详情（同时标记已读） |
| POST | `/api/inbound` | HTTP 收信入口 `{to, from, subject, text, html?, raw?}`；无邮箱返回 404 `no_mailbox` |
| POST | `/api/demo/send` | 演示邮件 `{to, kind?: "github"\|"figma"\|"discourse"}` |
| GET | `/api/admin/overview` | 后台总览（需 `X-Admin-Token`） |
| GET / POST | `/api/admin/domains` | 域名列表 / 添加域名 |
| PATCH / DELETE | `/api/admin/domains/:name` | 改角色·启用·DNS 标记 / 删除域名 |

后台鉴权：请求头 `X-Admin-Token: <ADMIN_TOKEN>`（或 `Authorization: Bearer <ADMIN_TOKEN>`）。

> `/api/inbound` 是免鉴权入口，方便本地联调和在其他邮件服务后转发；如果你的实例面向公网且不想暴露它，可以在 `src/index.js` 删除该路由，或在 Cloudflare 侧用 WAF 规则拦截 `/api/inbound`。

## 数据模型（D1 / SQLite）

| 表 | 字段 |
|---|---|
| `domains` | `name` PK、`role`（主力/备用/观察中）、`enabled`、`mx`、`spf`、`dkim`、`dmarc`、`created_at` |
| `mailboxes` | `id`、`token` UNIQUE、`mode`（separate/shared）、`local`、`domain`（shared 为 NULL）、`created_at`、`expires_at` |
| `messages` | `id`、`mailbox_id`、`sender_name`、`sender_addr`、`to_domain`、`subject`、`body_text`、`body_html`、`code`、`raw`、`received_at`、`read` |
| `events` | `id`、`kind`、`detail`、`domain`、`created_at`（后台「最近事件」） |
| `meta` | `key`、`value`（`seeded_domains` 标记，防止重复写入默认域名） |

收信寻址顺序：先找 `separate`（`local + domain` 精确匹配），再找 `shared`（`local` 匹配、任意启用域名）；`shared` 的邮件用 `to_domain` 记录实际收件域名。

## 本地开发与测试

```bash
npm run dev                 # wrangler dev，本地起 Worker（需要能运行 workerd 的环境）
npm test                    # node --test，纯函数与 MIME 解析单测
wrangler d1 execute dewmail --local --file=./schema.sql   # 本地 D1 建表（如用本地 D1）
```

没有公网 MX 时，可用 `POST /api/inbound` 或页面上的「收一封演示邮件」按钮验证整条链路；`ttl` 传 `5` 可以 5 秒后看到过期状态。

## 设计说明

界面来自同一套设计稿（暖白 `#F7F8F4`、深墨绿 `#12211B`、露水绿 `#0E9F76`；地址/验证码用等宽字体；水滴线框标志）。原型与 5 张 UI 效果图由 `image-prompt-forge` 提示词套装产出，本仓库是它的正式实现。

只接入一个收信域名时，前台不显示域名切换胶囊、设置页不出现「收信模式」；再加入第二个启用域名（并在该 zone 配好 Email Routing）后，相关 UI 会自动出现。

## 已知边界

- 这是演示性质的临时邮箱：没有验证码/人机校验、没有 rate limit，任何能访问页面的人都能创建地址。公网长期运行请自行加 Cloudflare WAF / Turnstile / 限速。
- `messages` 随邮箱过期一起删除；后台「现存邮件」只统计当前存在的邮件。
- 邮件正文以纯文本展示；`body_html` 有存储但前端未渲染 HTML（防 XSS），「查看原始邮件」可看原文。
- 邮件原文（`raw`）在 Email Routing 链路中截断到 200 KB。

## License

[MIT](./LICENSE) © 2026 fypage

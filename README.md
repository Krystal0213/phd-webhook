# PhD 群消息监听 webhook (V12, Cloudflare Workers)

Cloudflare Workers webhook handler for Feishu (Lark) **im.message.receive_v1** event. 替代 V11 Render 路径（Stripe 绑卡失败）+ V6 妙搭 NestJS WSS（9 天 0 接收）。

## 业务目标

- 监听 PhD 服务部所属飞书群的新消息
- LLM 5 类分类（智谱 GLM-4-Flash）：待办 / 情绪异常 / 套磁信 / 套磁回复 / 普通
- 写 14 字段台账（`GtaLbOHBca33sMs4TPwcaatnnlc` / `tblVJ4qLxGka1NA9`，跟 v3.8-merged cron 5min 扫描共用同一张表）
- Fire-and-forget DM 提醒专员（绕开 8/4 cron IM 禁令）
- 跟 v3.8-merged cron 兼容：同一 schema、同一 dedup 策略、同一 bitable v1 endpoint

## 为什么选 Cloudflare Workers

- ✅ **完全免费**：免费 plan 100,000 req/天 + 100 万 read/day KV + 不限 Node.js Workers
- ✅ **不要卡**：邮箱注册即可
- ✅ **全球边缘**：300+ PoP 自动就近响应，延迟 < 50ms
- ✅ **无 sleep**：Workers 不像 Render / Glitch 会 15 min idle sleep
- ✅ **V11 业务 80% 复用**：仅删 NestJS 框架，业务逻辑（14 字段台账 + 5 类分类 + 写前/写后 dedup + DM 专员）100% 保留

## 路由

- `GET  /` — 健康检查（返 `{status: 'ok', version: 'V12-CF-Workers-2026-08-24'}`）
- `GET  /webhook/feishu-event?challenge=xxx` — 飞书 URL 验证（返 `{challenge: 'xxx'}`）
- `POST /webhook/feishu-event` — 飞书事件订阅（im.message.receive_v1）

## 部署步骤

### 1. 注册 Cloudflare 账号（3 min）

- 访问 [https://dash.cloudflare.com/sign-up](https://dash.cloudflare.com/sign-up)
- 填邮箱 + 密码 → 邮箱验证
- **不要绑卡**（免费账号不让绑卡）

### 2. 配 wrangler CLI（1 min）

```bash
# 沙箱里
npm install
npx wrangler login
# 浏览器跳 Cloudflare 授权 → 完
```

### 3. 配 7 个 secret（3 min）

```bash
npx wrangler secret put FEISHU_APP_ID          # 飞书应用后台 → 凭证与基础信息 → App ID
npx wrangler secret put FEISHU_APP_SECRET      # App Secret
npx wrangler secret put FEISHU_BITABLE_APP_TOKEN    # GtaLbOHBca33sMs4TPwcaatnnlc
npx wrangler secret put FEISHU_BITABLE_TABLE_ID      # tblVJ4qLxGka1NA9
npx wrangler secret put FEISHU_CUSTOMER_BASE_TOKEN    # G2YbbYSLXaMugGsqojIc9LfUn8e
npx wrangler secret put FEISHU_CUSTOMER_TABLE_ID      # tbldqb1g6SN6bE42
npx wrangler secret put ZHIPU_API_KEY                # 智谱 GLM-4-Flash API key
```

### 4. Deploy（30 sec）

```bash
npx wrangler deploy
# 拿 URL: https://phd-webhook.<你的子域>.workers.dev
```

### 5. 飞书后台切 webhook 模式（5 min）

- 飞书应用后台：https://open.feishu.cn/app/cli_aaedd4afa3b8dbd3/event-subscriptions
- **订阅方式** 改 **Webhook 接收事件**（从「长连接」改）
- **请求 URL** 填 `https://phd-webhook.<你的子域>.workers.dev/webhook/feishu-event`
- 保存 → 飞书自动 GET `?challenge=xxx` 验证
- 验证通过后 → 订阅事件勾选 `im.message.receive_v1` v2.0
- 保存

### 6. 验证（5-10 min）

- 在 Krystal 监听的任一群发 1 条测试消息
- 查台账 base `GtaLbOHBca33sMs4TPwcaatnnlc` 表 `tblVJ4qLxGka1NA9`
- 应有 1 条新记录，备注含 `SOURCE-V12-CF-WORKERS-2026-08-24`

## V11 vs V12 差异

| 模块 | V11 Render NestJS | V12 Cloudflare Workers |
|------|-------------------|------------------------|
| 框架 | NestJS @10 + Express | Workers runtime（无框架） |
| 部署 | Docker + Render | wrangler deploy |
| 进程内 FIFO Set | JS Set | **caches.default** 1 天 TTL |
| 群成员缓存 | JS Map | **caches.default** 1h TTL |
| 调飞书 OpenAPI | lark-sdk | fetch 直接调 REST API |
| 调智谱 LLM | fetch | fetch（不变） |
| 写台账 | bitable v1 fetch | bitable v1 fetch（不变） |
| DM 专员 | lark-sdk | fetch 直接调 im.v1.messages |
| 业务代码量 | ~600 行 | ~250 行（删 NestJS 框架） |
| 免费 + 不要卡 | ❌ 绑卡 | ✅ |

## 7 诉求对齐

| # | 诉求 | 实现位置 |
|---|------|----------|
| 1 | 监听 5000 群消息 | 飞书 backend 推 webhook 不限群数 |
| 2 | 5 类分类 | `llm.ts` 智谱 GLM-4-Flash |
| 3 | 写台账 | `feishu-api.ts writeToBitable`（v1 endpoint） |
| 4 | DM 提醒专员 | `webhook.ts dmToSpecialistIfNeeded`（fire-and-forget） |
| 5 | 长期稳 | Cloudflare Workers 全球边缘 + 无 sleep + 无 init template sync 复发 |
| 6 | 跟 cron 兼容 | 同一 14 字段 schema + 同一 dedup 策略 + 同一 bitable endpoint |
| 7 | 不付费 / 不绑卡 | Cloudflare 免费账号 = 邮箱注册 |

## 关键文件

```
phd-webhook/
├── wrangler.toml                  # Cloudflare Workers 配置
├── package.json                   # 3 dev deps (wrangler + workers-types + typescript)
├── tsconfig.json                  # Cloudflare Workers preset
├── .gitignore
├── README.md                      # 本文件
└── src/
    ├── index.ts                   # Workers fetch handler (GET verify + POST event)
    ├── webhook.ts                 # 业务逻辑 (~200 行)
    ├── feishu-api.ts              # 飞书 OpenAPI 封装 (~150 行)
    └── llm.ts                     # 智谱 GLM-4-Flash 5 类分类 (~80 行)
```

## 历史背景

- 妙搭 NestJS WSS V6/V7/V8/V9 9 天 0 接收（init template sync 砸 import 复发）
- V11 Render 路径 Stripe 绑卡失败（AVS 校验 + 国内卡 + 拒卡）
- 2026 年「免费 + 不要卡 + 跑 Node.js 长服务」几乎绝迹
- **V12 Cloudflare Workers** = 唯一可行：免费 + 不要卡 + 全球边缘 + 30s CPU/次

## 风险点 + 解法

| 风险 | 解法 |
|------|------|
| Cold start 飞书 5xx | Workers 启动 < 100ms，飞书自动重试 3 次 |
| 进程内变量跨 PoP 不一致 | messageId dedup 用 caches.default（跨 PoP 共享） |
| 群成员缓存 1h 写超 KV 配额 | V12 不用 KV，用 caches.default（不计入任何配额） |
| bot 写台账权限 | 部署后第一时间跑 `lark-cli drive +member-list` 验证 |
| V12 webhook 跟 cron 5min DM 专员冲突 | 写台账时勾"提醒已发送"=true，cron 跳过已勾 |

# PhD 群消息监听 webhook (V11)

NestJS webhook handler for Feishu (Lark) **im.message.receive_v1** event. 替代妙搭 NestJS 长连接模式（WSS 9 天 0 接收历史包袱）。

## 业务目标

- 监听 PhD 服务部所属飞书群的新消息
- LLM 5 类分类（智谱 GLM-4-Flash）：待办 / 情绪异常 / 套磁信 / 套磁回复 / 普通
- 写 14 字段台账（`GtaLbOHBca33sMs4TPwcaatnnlc` / `tblVJ4qLxGka1NA9`，跟 v3.8-merged cron 5min 扫描共用同一张表）
- Fire-and-forget DM 提醒专员（绕开 8/4 cron IM 禁令）
- 跟 v3.8-merged cron 兼容：同一 schema、同一 dedup 策略、同一 endpoint（`bitable/v1`）

## 关键路由

- `GET  /webhook/feishu-event?challenge=xxx` — 飞书 URL 验证
- `POST /webhook/feishu-event` — 飞书事件订阅推送

## Render 部署步骤

### 1. 注册 Render 账号（3 min）

- 访问 [https://render.com](https://render.com)
- **Get Started for Free** → **Sign up with GitHub**（直接用 Krystal0213 GitHub 账号登录）
- 不需要绑卡（free tier 不用）

### 2. 创建 Web Service（5 min）

- Render Dashboard → **New +** → **Web Service**
- **Connect GitHub** → 选 `Krystal0213/phd-webhook` 仓
- **Runtime**: Docker（仓根目录有 `Dockerfile`，Render 自动检测）
- **Region**: Singapore（离国内近，飞书 webhook 延迟低）
- **Plan**: Free
- **Branch**: main
- **Health Check Path**: `/webhook/feishu-event?challenge=health`
- **Auto-Deploy**: Yes（git push 触发自动 build + deploy）

### 3. 配环境变量（5 min）

Render Web Service 页面 → **Environment** 标签 → **Add Environment Variable**：

| Key | Value 来源 |
|-----|-----------|
| `FEISHU_APP_ID` | 飞书应用后台 → 凭证与基础信息 → App ID |
| `FEISHU_APP_SECRET` | 飞书应用后台 → 凭证与基础信息 → App Secret |
| `FEISHU_BITABLE_APP_TOKEN` | `GtaLbOHBca33sMs4TPwcaatnnlc` |
| `FEISHU_BITABLE_TABLE_ID` | `tblVJ4qLxGka1NA9` |
| `FEISHU_CUSTOMER_BASE_TOKEN` | `G2YbbYSLXaMugGsqojIc9LfUn8e` |
| `FEISHU_CUSTOMER_TABLE_ID` | `tbldqb1g6SN6bE42` |
| `ZHIPU_API_KEY` | https://open.bigmodel.cn/usercenter/proj-mgmt/apikeys |

7 个 env 全配完 → **Save Changes** → Render 自动触发第一次 deploy（约 3-5 min）。

### 4. 拿 Render URL（deploy 完后出现）

deploy 完成后 Render 给一个 URL，形如 `https://phd-webhook-xxx.onrender.com`。这就是 webhook receiver URL。

### 5. 飞书后台切 webhook 模式（5 min）

- 飞书应用后台 → https://open.feishu.cn/app/cli_aaedd4afa3b8dbd3/event-subscriptions
- **订阅方式** 改 **Webhook 接收事件**（从「长连接」改）
- **请求 URL**: 填 `https://phd-webhook-xxx.onrender.com/webhook/feishu-event`
- 点击 **保存** → 飞书自动发 `GET ?challenge=xxx` 验证 URL
- 验证通过后 → 订阅事件列表勾选 `im.message.receive_v1` v2.0
- 点 **保存**

### 6. 配 UptimeRobot 防 15 min sleep（2 min）

Render free tier 15 min 无请求会 sleep。配 UptimeRobot 5 min ping 一次 keep-alive。

- 注册 [https://uptimerobot.com](https://uptimerobot.com)（免费）
- **Add New Monitor** → **HTTP(s)**
- **Friendly Name**: `phd-webhook-keepalive`
- **URL**: `https://phd-webhook-xxx.onrender.com/webhook/feishu-event?challenge=keepalive`
- **Monitoring Interval**: 5 minutes
- **Save**

## 本地开发

```bash
git clone https://github.com/Krystal0213/phd-webhook.git
cd phd-webhook
cp .env.example .env
# 填真实 env (Krystal 凭据)
npm install
npm run dev
```

服务跑在 `http://localhost:8080`，可以用 ngrok / localtunnel 暴露给飞书测试。

## 验证

```bash
# 健康检查
curl https://phd-webhook-xxx.onrender.com/webhook/feishu-event?challenge=test
# 返: {"challenge":"test"}

# 飞书后台 "重新验证" 按钮
# 飞书发 GET ?challenge=xxx → 服务返 {challenge:xxx} → 验证通过
```

## 7 诉求对齐

| # | 诉求 | 实现位置 |
|---|------|----------|
| 1 | 监听 5000 群消息 | 飞书 backend 推全企业群事件，不限群数 |
| 2 | 5 类分类 | `feishu-llm.service.ts` 智谱 GLM-4-Flash |
| 3 | 写台账 | `feishu-webhook.service.ts` writeToBitable（v1 endpoint） |
| 4 | DM 提醒专员 | `feishu-webhook.service.ts` dmToSpecialistIfNeeded（fire-and-forget） |
| 5 | 长期稳 | Render 维护，单实例 0 多 pod 竞争，删 PG/drizzle 依赖 |
| 6 | 跟 cron 兼容 | 同一 14 字段 schema + 同一 dedup 策略 + 同一 bitable endpoint |
| 7 | 不返工 | 干净仓 0 妙搭依赖，1 Render 实例，V11 业务代码 ~600 行全覆盖 |

## 7 步部署清单

1. Render 账号（3 min）
2. Render Web Service（5 min）
3. 配 7 个 env（5 min）
4. 拿 Render URL（3 min deploy）
5. 飞书后台切 webhook（5 min）
6. UptimeRobot keep-alive（2 min）
7. 验证：发 1 条测试消息 → 查台账

**预计 1-1.5h 上线**。

## 历史背景

- 妙搭 NestJS WSS V6/V7/V8/V9 9 天 0 接收（init template sync 砸 import 复发 + broker 静默断线）
- 妙搭 online_url 全部 302 OAuth redirect（不能作为 webhook receiver）
- 飞书 backend WSS vs Webhook 方向相反：WSS = 出站，webhook = 入站，妙搭两个都做不了
- 改 Render via GitHub，git push 自动 deploy，长期稳

## 关键文件

```
phd-webhook-clean/
├── Dockerfile                    # Render build (multi-stage, 30MB+)
├── render.yaml                   # Render Blueprint, auto-deploy
├── package.json                  # 干净 NestJS deps, 无妙搭依赖
├── tsconfig.json                 # TS 配置 + paths
├── .env.example                  # 7 个 env 模板
├── .gitignore
├── README.md                     # 本文件
└── server/
    ├── main.ts                   # NestJS bootstrap, port 8080
    ├── app.module.ts             # 引 FeishuWebhookModule
    └── modules/feishu-webhook/
        ├── feishu-webhook.module.ts
        ├── feishu-webhook.controller.ts   # GET URL verify + POST event
        ├── feishu-webhook.service.ts      # 14 字段台账 + dedup + DM
        └── feishu-llm.service.ts          # 智谱 GLM-4-Flash 5 类分类
```

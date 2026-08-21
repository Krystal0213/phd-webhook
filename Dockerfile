# ====================================================================
# PhD 群消息监听 webhook - Multi-stage Dockerfile (Render 优化)
# 替代妙搭 NestJS WSS 9 天 0 接收, Render 部署 webhook 模式
# 编译产物 30MB+, Render free tier 512MB 内存够
# ====================================================================

# ---- 阶段 1: deps + build ----
FROM node:20-alpine AS builder

WORKDIR /app

# 先装 deps (利用 Docker layer cache, package.json 改了才重装)
COPY package.json package-lock.json* ./
RUN npm install --no-audit --no-fund

# 复制源码 + build
COPY tsconfig.json ./
COPY server ./server
RUN npm run build

# 砍掉 dev deps 减小产物
RUN npm prune --production

# ---- 阶段 2: runtime ----
FROM node:20-alpine AS runtime

WORKDIR /app

# 只复制 runtime 需要的产物
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/package.json ./package.json

# Render 平台会自动设 PORT=10000 (默认), 我们 listen 8080 也兼容
ENV PORT=8080 \
    NODE_ENV=production

EXPOSE 8080

# 健康检查用 webhook GET ?challenge=health (V11 controller 已支持)
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD wget --quiet --tries=1 --spider "http://localhost:8080/webhook/feishu-event?challenge=health" || exit 1

# tsc 编译产物在 dist/main.js (rootDir=server/ 被 TS 自动算出, 输出 dist/main.js 跟 dist/modules/...)
CMD ["node", "dist/main.js"]

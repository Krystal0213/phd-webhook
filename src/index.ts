/**
 * Cloudflare Workers entry (V12, 8/24 19:08)
 *
 * 路由 (V12 修正, 8/24 19:50):
 * - POST /webhook/feishu-event (飞书 URL 验证 OR 事件订阅)
 *     1. 飞书 URL 验证: body={type: "url_verification", challenge: "xxx", token: "xxx"}
 *        → 1s 内返 {challenge: "xxx"} (不是 GET query)
 *     2. 飞书事件订阅: body={schema: "2.0", header: {event_type: "im.message.receive_v1"}, event: {...}}
 *        → 200 返 {code: 0, msg: "ok"}
 * - GET  /webhook/feishu-event                → "OK" 健康检查
 * - GET  /                                     → 健康检查 JSON
 *
 * 部署: npm run deploy
 * 配置 7 个 secret: wrangler secret put FEISHU_APP_ID (依次 7 个)
 */

import { handleMessageEvent } from './webhook';
import type { FeishuEnv } from './feishu-api';

export default {
  async fetch(request: Request, env: FeishuEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // 健康检查 (GET /)
    if (request.method === 'GET' && (path === '/' || path === '/health')) {
      return new Response(JSON.stringify({ status: 'ok', version: 'V12-CF-Workers-2026-08-24' }), {
        headers: { 'content-type': 'application/json' },
      });
    }

    // 飞书 webhook 路由
    if (path === '/webhook/feishu-event') {
      // GET: 健康检查 (飞书 URL 验证走 POST, 不是 GET query)
      if (request.method === 'GET') {
        return new Response('OK', { status: 200 });
      }

      // POST: 飞书 URL 验证 OR 事件订阅
      if (request.method === 'POST') {
        try {
          const payload: any = await request.json();

          // 飞书 URL 验证 (POST body {type: "url_verification", challenge: "xxx", token: "xxx"})
          // 必须在 1s 内返 {challenge: "xxx"} (不是 GET query 模式)
          if (payload?.type === 'url_verification' && payload?.challenge) {
            return new Response(JSON.stringify({ challenge: payload.challenge }), {
              headers: { 'content-type': 'application/json' },
            });
          }

          // 飞书事件订阅 (v2.0: payload.header.event_type; v1.0: payload.event.type)
          const eventType = payload?.header?.event_type ?? payload?.event?.type;
          if (eventType !== 'im.message.receive_v1') {
            return new Response(JSON.stringify({ code: 0, msg: 'ignored non-message event' }), {
              headers: { 'content-type': 'application/json' },
            });
          }
          const cache = caches.default;
          ctx.waitUntil(handleMessageEvent(payload, env, ctx, cache));
          return new Response(JSON.stringify({ code: 0, msg: 'ok' }), {
            headers: { 'content-type': 'application/json' },
          });
        } catch (e: any) {
          console.error(`V12 fetch handler error: ${e?.message ?? e}`);
          return new Response(JSON.stringify({ code: -1, msg: e?.message ?? 'unknown error' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          });
        }
      }

      return new Response('Method not allowed', { status: 405 });
    }

    return new Response('Not found', { status: 404 });
  },
};

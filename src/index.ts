/**
 * Cloudflare Workers entry (V12, 8/24 19:08)
 *
 * 路由:
 * - GET  /webhook/feishu-event?challenge=xxx → 飞书 URL 验证
 * - POST /webhook/feishu-event              → im.message.receive_v1 事件订阅
 * - GET  /                                  → 健康检查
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

    // 健康检查
    if (request.method === 'GET' && (path === '/' || path === '/health')) {
      return new Response(JSON.stringify({ status: 'ok', version: 'V12-CF-Workers-2026-08-24' }), {
        headers: { 'content-type': 'application/json' },
      });
    }

    // 飞书 webhook 路由
    if (path === '/webhook/feishu-event') {
      // GET: 飞书 URL 验证 (返 {challenge: 'xxx'})
      if (request.method === 'GET') {
        const challenge = url.searchParams.get('challenge');
        if (challenge) {
          return new Response(JSON.stringify({ challenge }), {
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('OK', { status: 200 });
      }

      // POST: 飞书事件订阅
      if (request.method === 'POST') {
        try {
          const payload: any = await request.json();
          // 飞书加密事件 (V12 不处理, 假设未加密; 如需加密需飞书后台配)
          const eventType = payload?.header?.event_type;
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

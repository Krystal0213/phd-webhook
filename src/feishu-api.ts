/**
 * 飞书 OpenAPI 封装 (V12 Cloudflare Workers, 8/24 19:08)
 *
 * 替代 V11 NestJS lark-sdk, 全部用 fetch 直接调 REST API
 * - tenant_access_token (2h 缓存, 进程内)
 * - bitable v1 endpoint (POST 写 / POST search 查 / DELETE 删)
 * - im.v1.message.create (DM 专员)
 * - im.v1.messages.get (拿 sender_i18n_names.zh_cn)
 * - im.chatMembers.get (群成员缓存, 1h TTL)
 *
 * Workers runtime 跟 Node.js 不一样, 没用 Buffer, 没用 lark-sdk (V8 isolate 跑 SDK 复杂)
 * 全部用 fetch + JSON, ~150 行
 */

let _tenantAccessToken = '';
let _tokenExpireAt = 0;

export interface FeishuEnv {
  FEISHU_APP_ID: string;
  FEISHU_APP_SECRET: string;
  FEISHU_BITABLE_APP_TOKEN: string;
  FEISHU_BITABLE_TABLE_ID: string;
  FEISHU_CUSTOMER_BASE_TOKEN: string;
  FEISHU_CUSTOMER_TABLE_ID: string;
  ZHIPU_API_KEY?: string;
}

/** 拿 tenant_access_token (进程内缓存 2h, 快过期前 1min 续) */
export async function getTenantAccessToken(env: FeishuEnv): Promise<string> {
  const now = Date.now();
  if (_tenantAccessToken && now < _tokenExpireAt - 60_000) {
    return _tenantAccessToken;
  }
  const resp = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app_id: env.FEISHU_APP_ID, app_secret: env.FEISHU_APP_SECRET }),
  });
  const data: any = await resp.json();
  if (data?.code !== 0) {
    throw new Error(`get tenant_access_token failed: ${data?.msg}`);
  }
  _tenantAccessToken = data.tenant_access_token;
  _tokenExpireAt = now + data.expire * 1000;
  return _tenantAccessToken;
}

/** bitable 写前 dedup: 查台账是否已有同 messageId */
export async function checkMessageExists(
  env: FeishuEnv,
  messageId: string,
): Promise<boolean> {
  const token = await getTenantAccessToken(env);
  const url = `https://open.feishu.cn/open-apis/bitable/v1/apps/${env.FEISHU_BITABLE_APP_TOKEN}/tables/${env.FEISHU_BITABLE_TABLE_ID}/records/search?page_size=1`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      filter: { logic: 'and', conditions: [[{ field_name: '消息ID', operator: 'is', value: [messageId] }]] },
      automatic_fields: false,
    }),
  });
  const data: any = await resp.json();
  if (data?.code !== 0) return false;
  return (data?.data?.items?.length ?? 0) > 0;
}

/** 写台账 (v1 endpoint), 返回新 record_id, 失败返 undefined */
export async function writeToBitable(
  env: FeishuEnv,
  fields: Record<string, any>,
): Promise<string | undefined> {
  const token = await getTenantAccessToken(env);
  const url = `https://open.feishu.cn/open-apis/bitable/v1/apps/${env.FEISHU_BITABLE_APP_TOKEN}/tables/${env.FEISHU_BITABLE_TABLE_ID}/records`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields }),
  });
  const data: any = await resp.json();
  if (data?.code !== 0) {
    console.error(`bitable write failed: code=${data?.code} msg=${data?.msg}`);
    return undefined;
  }
  return data?.data?.record?.record_id;
}

/** 写后 dedup: 200ms 后查 total, >1 删 record_id 较大者 */
export async function dedupAfterWrite(
  env: FeishuEnv,
  messageId: string,
  myRecordId: string,
): Promise<void> {
  await new Promise((r) => setTimeout(r, 200));
  const token = await getTenantAccessToken(env);
  const url = `https://open.feishu.cn/open-apis/bitable/v1/apps/${env.FEISHU_BITABLE_APP_TOKEN}/tables/${env.FEISHU_BITABLE_TABLE_ID}/records/search?page_size=10`;
  const queryResp = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      filter: { logic: 'and', conditions: [[{ field_name: '消息ID', operator: 'is', value: [messageId] }]] },
      automatic_fields: false,
    }),
  });
  const queryData: any = await queryResp.json();
  if (queryData?.code !== 0) return;
  const records: any[] = queryData?.data?.items || [];
  if (records.length <= 1) return;

  const sorted = records.map((r: any) => r?.record_id).filter(Boolean).sort();
  const largestRecordId = sorted[sorted.length - 1];
  if (!largestRecordId || largestRecordId === myRecordId) return;

  const delUrl = `https://open.feishu.cn/open-apis/bitable/v1/apps/${env.FEISHU_BITABLE_APP_TOKEN}/tables/${env.FEISHU_BITABLE_TABLE_ID}/records/${largestRecordId}`;
  const delResp = await fetch(delUrl, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
  const delData: any = await delResp.json();
  if (delData?.code === 0) {
    console.log(`V12 dedup deleted largest record ${largestRecordId} for message ${messageId} (had ${records.length} dups, kept ${sorted[0]})`);
  }
}

/** DM 专员私聊 */
export async function dmToSpecialist(
  env: FeishuEnv,
  specialistOpenId: string,
  text: string,
): Promise<{ ok: boolean; code?: number; msg?: string }> {
  const token = await getTenantAccessToken(env);
  const resp = await fetch('https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=open_id', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      receive_id: specialistOpenId,
      msg_type: 'text',
      content: JSON.stringify({ text }),
    }),
  });
  const data: any = await resp.json();
  if (data?.code !== 0) {
    return { ok: false, code: data?.code, msg: data?.msg };
  }
  return { ok: true };
}

/** 拿 message sender zh_cn (im.v1.messages.get) */
export async function getSenderZhCn(env: FeishuEnv, messageId: string): Promise<string | null> {
  const token = await getTenantAccessToken(env);
  const url = `https://open.feishu.cn/open-apis/im/v1/messages/${messageId}`;
  const resp = await fetch(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  const data: any = await resp.json();
  if (data?.code !== 0) return null;
  const items: any[] = data?.data?.items || [];
  const item = items[0];
  return item?.sender?.sender_i18n_names?.zh_cn || item?.sender?.name || null;
}

/** 查客户信息总表, 用 zh_cn 拿专员 open_id */
export async function lookupSpecialistByName(
  env: FeishuEnv,
  zhCn: string,
): Promise<string | null> {
  const token = await getTenantAccessToken(env);
  const filter = JSON.stringify({ logic: 'and', conditions: [['fldcl05IaS', '==', zhCn]] });
  const url = `https://open.feishu.cn/open-apis/base/v3/bases/${env.FEISHU_CUSTOMER_BASE_TOKEN}/tables/${env.FEISHU_CUSTOMER_TABLE_ID}/records?filter=${encodeURIComponent(filter)}&limit=1`;
  const resp = await fetch(url, { method: 'GET', headers: { Authorization: `Bearer ${token}` } });
  const data: any = await resp.json();
  if (data?.code !== 0) return null;
  const records: any[] = data?.data?.records || [];
  if (records.length === 0) return null;
  const fields: any = records[0]?.fields || {};
  const specialists: any[] = fields['fldhpeoxS2'] || [];
  return specialists[0]?.id || null;
}

/** 写回台账 (勾提醒已发送 + 追加备注) */
export async function appendDmNote(
  env: FeishuEnv,
  recordId: string,
  note: string,
  markSent: boolean,
): Promise<void> {
  const token = await getTenantAccessToken(env);
  const updateFields: Record<string, any> = {
    备注: note,
  };
  if (markSent) {
    updateFields['提醒已发送'] = true;
  }
  const url = `https://open.feishu.cn/open-apis/bitable/v1/apps/${env.FEISHU_BITABLE_APP_TOKEN}/tables/${env.FEISHU_BITABLE_TABLE_ID}/records/${recordId}`;
  const resp = await fetch(url, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: updateFields }),
  });
  const data: any = await resp.json();
  if (data?.code !== 0) {
    console.error(`V12 appendDmNote failed: code=${data?.code} msg=${data?.msg}`);
  }
}

/** 群成员缓存 (V12 用 caches.default 替代进程内 Map) */
export async function getChatMembers(
  env: FeishuEnv,
  ctx: ExecutionContext,
  cache: Cache,
  chatId: string,
): Promise<{ name: string; open_id: string }[]> {
  const cacheKey = `https://phd-webhook/cache/chatMembers/${chatId}`;
  const cached = await cache.match(cacheKey);
  if (cached) {
    return await cached.json() as any;
  }
  const token = await getTenantAccessToken(env);
  const url = `https://open.feishu.cn/open-apis/im/v1/chats/${chatId}/members?member_id_type=open_id&page_size=100`;
  const resp = await fetch(url, { method: 'GET', headers: { Authorization: `Bearer ${token}` } });
  const data: any = await resp.json();
  if (data?.code !== 0) {
    console.error(`im.chatMembers.get failed: code=${data?.code} msg=${data?.msg}`);
    return [];
  }
  const items = (data?.data?.items || [])
    .map((m: any) => ({ name: m.name || '', open_id: m.member_id || '' }))
    .filter((m: any) => m.name && m.open_id);

  // 1h TTL (用 Cache-Control max-age, 替代 expirationTtl 让 TS 通过)
  ctx.waitUntil(
    cache.put(
      cacheKey,
      new Response(JSON.stringify(items), {
        headers: {
          'content-type': 'application/json',
          'cache-control': 'public, max-age=3600',
        },
      }),
    ),
  );
  return items;
}

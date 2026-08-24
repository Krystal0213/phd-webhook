/**
 * 业务逻辑 (V12, 8/24 19:08 Krystal 拍板 Cloudflare Workers)
 *
 * 跟 V11 service.ts 业务 100% 一致:
 * 1. parseContent (text / image / file / etc 5 类)
 * 2. messageId dedup (caches.default 1 天 TTL, 替代 V11 进程内 FIFO Set)
 * 3. 群成员缓存 (caches.default 1h TTL, 替代 V11 进程内 Map)
 * 4. mentions → 提醒专员 (V4 群成员 name → open_id)
 * 5. LLM 5 类分类
 * 6. 14 字段台账 schema (跟 v3.8-merged cron 5min 扫描共用同一张表)
 * 7. 写后 dedup (V11 dedupAfterWrite 同样的 200ms 兜底)
 * 8. fire-and-forget DM 专员 (V11 业务)
 *
 * 跟 V11 差异 (V12 简化):
 * - 删 NestJS @Injectable 装饰器 (Workers 不用 DI)
 * - 删 ConfigService (V12 用 env 注入, 跟 Workers runtime 一致)
 * - 进程内 FIFO Set → caches.default (1 天 TTL, 跨 isolate 共享)
 * - 进程内 Map → caches.default (1h TTL, 跨 isolate 共享)
 */

import type { FeishuEnv } from './feishu-api';
import {
  getChatMembers,
  getSenderZhCn,
  lookupSpecialistByName,
  appendDmNote,
  checkMessageExists,
  writeToBitable,
  dedupAfterWrite,
  dmToSpecialist,
} from './feishu-api';
import { extractAndClassify } from './llm';

interface MessageEventPayload {
  schema: string;
  header: {
    event_id: string;
    event_type: string;
    create_time: string;
    app_id: string;
    tenant_key: string;
  };
  event: {
    sender: {
      sender_id: { open_id: string; union_id?: string; user_id?: string };
      sender_type: string;
    };
    message: {
      message_id: string;
      chat_id: string;
      chat_type: string;
      message_type: string;
      content: string;
      create_time: string;
    };
  };
}

function parseContent(content: string, type: string): string {
  if (type === 'text') {
    try {
      return JSON.parse(content).text || '';
    } catch {
      return content || '';
    }
  }
  if (type === 'image') return '[图片]';
  if (type === 'file') return '[文件]';
  if (type === 'audio') return '[音频]';
  if (type === 'video') return '[视频]';
  if (type === 'sticker') return '[表情包]';
  if (type === 'interactive') return '[卡片消息]';
  if (type === 'share_chat') return '[群名片]';
  if (type === 'share_user') return '[个人名片]';
  if (type === 'post') return '[富文本]';
  return `[${type || 'unknown'}]`;
}

/** 进程内 messageId dedup (caches.default 1 天 TTL, 跨 isolate 共享, 飞书 backend 重发也防住) */
async function checkAndMarkRecentMessage(
  cache: Cache,
  messageId: string,
): Promise<boolean> {
  const cacheKey = `https://phd-webhook/cache/recentMessageId/${messageId}`;
  const cached = await cache.match(cacheKey);
  if (cached) return true; // 已处理过, 跳过
  // 1 天 TTL
  await cache.put(
    cacheKey,
    new Response('1', {
      headers: { 'cache-control': 'public, max-age=86400' },
    }),
  );
  return false;
}

/** 主入口: 处理 im.message.receive_v1 事件 */
export async function handleMessageEvent(
  payload: MessageEventPayload,
  env: FeishuEnv,
  ctx: ExecutionContext,
  cache: Cache,
): Promise<void> {
  try {
    const message = payload.event.message;
    const sender = payload.event.sender;
    if (!message || !sender) return;

    const messageId = message.message_id;
    const chatId = message.chat_id;
    const chatType = message.chat_type;
    const messageType = message.message_type || 'unknown';

    // 第一层 dedup: caches.default (跨 isolate 共享, 飞书 backend 重发防住)
    const isRecent = await checkAndMarkRecentMessage(cache, messageId);
    if (isRecent) {
      console.log(`V12 message ${messageId} 已在 caches dedup, 跳过`);
      return;
    }

    // 第二层 dedup: bitable 写前 query
    const exists = await checkMessageExists(env, messageId);
    if (exists) {
      console.log(`V12 message ${messageId} 已在台账, 跳过`);
      return;
    }

    // 解析 sender
    const senderIdObj = sender.sender_id;
    let senderId = '';
    if (typeof senderIdObj === 'string') {
      senderId = senderIdObj;
    } else if (senderIdObj && typeof senderIdObj === 'object') {
      senderId = senderIdObj.open_id || senderIdObj.user_id || senderIdObj.union_id || '';
    }

    // 解析 content
    const contentText = parseContent(message.content, messageType);
    const createTimeMs = Number(message.create_time);

    // 解析 mentions → 提醒专员 (V4 群成员缓存)
    const mentionsArr: any[] = (message as any).mentions || [];
    const memberList = await getChatMembers(env, ctx, cache, chatId);
    const nameToOpenId = new Map(memberList.map((m) => [m.name, m.open_id] as const));
    const reminderUserIds = mentionsArr
      .map((m: any) => {
        if (m?.id?.open_id) return m.id.open_id;
        if (m?.name && nameToOpenId.has(m.name)) return nameToOpenId.get(m.name);
        return '';
      })
      .filter(Boolean)
      .filter((id: string, idx: number, arr: string[]) => arr.indexOf(id) === idx);

    const mentionsRaw = mentionsArr
      .map((m: any) => m?.name || m?.id?.open_id || m?.key || '')
      .filter(Boolean)
      .join(',');

    // LLM 分类
    const extraction = await extractAndClassify(contentText, env.ZHIPU_API_KEY);
    console.log(
      `V12 message ${messageId} chat=${chatId} category=${extraction.category} todo=${extraction.todo_content?.slice(0, 30) ?? ''}`,
    );

    // 14 字段台账 schema
    const fields: Record<string, any> = {
      消息ID: messageId,
      群chat_id: chatId,
      消息发送者: senderId ? [{ id: senderId }] : undefined,
      消息时间: createTimeMs,
      消息原文: contentText.slice(0, 5000),
      消息类型: [extraction.category],
      提醒专员: reminderUserIds.length > 0 ? reminderUserIds.map((id: string) => ({ id })) : undefined,
      备注: `[SOURCE-V12-CF-WORKERS-2026-08-24] chat_type=${chatType}; raw_type=${messageType}; mentions=${mentionsRaw}; llm_category=${extraction.category}; sender_parsed=${senderId}; reminders_parsed=${JSON.stringify(reminderUserIds)}`,
    };

    if (extraction.category === '待办') {
      if (extraction.todo_content) fields['待办内容'] = String(extraction.todo_content).slice(0, 500);
      if (extraction.ddl) {
        const d = new Date(extraction.ddl);
        if (!isNaN(d.getTime())) fields['ddl'] = d.getTime();
      }
    } else if (extraction.category === '情绪异常') {
      if (extraction.emotion_severity) fields['情绪严重度'] = [extraction.emotion_severity];
    } else if (extraction.category === '套磁信') {
      if (extraction.advisor_name) fields['关联导师'] = String(extraction.advisor_name).slice(0, 100);
      fields['套磁第N封'] = extraction.outreach_number ?? 1;
    } else if (extraction.category === '套磁回复') {
      if (extraction.advisor_name) fields['关联导师'] = String(extraction.advisor_name).slice(0, 100);
      fields['套磁第N封'] = extraction.outreach_number ?? 1;
      if (extraction.reply_signal) {
        fields['备注'] = (fields['备注'] as string) + `; reply_signal=${extraction.reply_signal}`;
      }
    }

    // 写台账 + 写后 dedup
    const newRecordId = await writeToBitable(env, fields);
    if (newRecordId) {
      console.log(`V12 wrote message ${messageId} recordId=${newRecordId}`);
      ctx.waitUntil(dedupAfterWrite(env, messageId, newRecordId).catch((e) =>
        console.error(`V12 dedupAfterWrite error: ${e?.message ?? e}`),
      ));
    }

    // fire-and-forget DM 专员
    ctx.waitUntil(
      dmToSpecialistIfNeeded(env, extraction, messageId, chatId, contentText, fields, newRecordId).catch((e) =>
        console.error(`V12 dm error: ${e?.message ?? e}`),
      ),
    );
  } catch (e: any) {
    console.error(`V12 handleMessageEvent error: ${e?.message ?? e}`);
  }
}

async function dmToSpecialistIfNeeded(
  env: FeishuEnv,
  extraction: { category: string; todo_content?: string | null; ddl?: string | null; emotion_severity?: string | null },
  messageId: string,
  chatId: string,
  contentText: string,
  fields: Record<string, any>,
  recordId: string | undefined,
): Promise<void> {
  try {
    const isTodoWithDdlSoon =
      extraction.category === '待办' &&
      typeof fields['ddl'] === 'number' &&
      fields['ddl'] > Date.now() &&
      fields['ddl'] - Date.now() < 24 * 60 * 60 * 1000;
    const isEmotionMidHigh =
      extraction.category === '情绪异常' &&
      Array.isArray(fields['情绪严重度']) &&
      (fields['情绪严重度'] as string[]).some((s) => s === '中' || s === '高');

    if (!isTodoWithDdlSoon && !isEmotionMidHigh) return;

    const senderZhCn = await getSenderZhCn(env, messageId);
    if (!senderZhCn) {
      await appendDmNote(env, recordId || '', `V12 DM 跳过 (拿不到 zh_cn)`, false).catch(() => {});
      return;
    }

    const specialistOpenId = await lookupSpecialistByName(env, senderZhCn);
    if (!specialistOpenId) {
      await appendDmNote(
        env,
        recordId || '',
        `V12 客户信息总表 0 命中 (群聊中文名=${senderZhCn}), 需手动派`,
        false,
      ).catch(() => {});
      return;
    }

    const dmText = formatDmText(extraction, senderZhCn, contentText, fields);
    const dmResult = await dmToSpecialist(env, specialistOpenId, dmText);
    if (!dmResult.ok) {
      await appendDmNote(
        env,
        recordId || '',
        `V12 DM 失败 code=${dmResult.code} msg=${dmResult.msg} specialist=${specialistOpenId}`,
        false,
      ).catch(() => {});
      return;
    }

    await appendDmNote(
      env,
      recordId || '',
      `V12 dm 成功 at ${new Date().toISOString()} specialist=${specialistOpenId} student_zh_cn=${senderZhCn}`,
      true,
    ).catch(() => {});
    console.log(`V12 dm 成功 messageId=${messageId} specialist=${specialistOpenId}`);
  } catch (e: any) {
    console.error(`V12 dmToSpecialistIfNeeded error: ${e?.message ?? e}`);
  }
}

function formatDmText(
  extraction: { category: string; todo_content?: string | null; ddl?: string | null; emotion_severity?: string | null },
  senderZhCn: string,
  contentText: string,
  fields: Record<string, any>,
): string {
  if (extraction.category === '待办') {
    const ddlStr = typeof fields['ddl'] === 'number' ? new Date(fields['ddl']).toISOString() : extraction.ddl || '未知';
    return `【5000 群监控-待办提醒】\n学生 ${senderZhCn} 在群里发了待办：${extraction.todo_content || contentText.slice(0, 100)}\nddl: ${ddlStr}\n请跟进。`;
  }
  if (extraction.category === '情绪异常') {
    return `【5000 群监控-情绪提醒】\n学生 ${senderZhCn} 在群里情绪异常（${extraction.emotion_severity || '?'}）：${contentText.slice(0, 100)}\n请关注。`;
  }
  return `【5000 群监控】${senderZhCn}: ${contentText.slice(0, 100)}`;
}

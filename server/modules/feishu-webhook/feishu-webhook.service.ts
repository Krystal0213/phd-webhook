import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as Lark from '@larksuiteoapi/node-sdk';
import { FeishuLlmService } from './feishu-llm.service';

/**
 * 飞书 webhook service (V11, 8/21 22:08 Krystal 拍板 B 长期 - 立即起飞)
 *
 * 业务: 飞书 backend 推 im.message.receive_v1 → 写群消息动态台账 (14 字段) + 5 类分类 + DM 专员
 *
 * 相比 V6 (妙搭 WSS 9 天 0 接收) 的简化:
 * - 删 DRIZZLE_DATABASE / PG wss_dedup / @lark-apaas/fullstack-nestjs-core (妙搭特有)
 * - 删 WSS broker 静默检测 / _restartForV9 / setInterval ALIVE (webhook 模式由 Render 维护)
 * - 保留 14 字段台账 + LLM 5 类分类 + 写前 dedup + 写后 dedup + DM 专员 + 群成员缓存
 *
 * 跟 v3.8-merged cron 5min 扫描 的兼容性:
 * - 同一张表 (GtaLbOHBca33sMs4TPwcaatnnlc / tblVJ4qLxGka1NA9) + 同一 14 字段 schema
 * - dedup 策略: 写前 query by 消息ID + 写后 200ms query 删最大 record_id (跟 cron 不冲突, cron 不按消息ID dedup)
 * - 跟 cron 写台账用相同 v1 endpoint: /open-apis/bitable/v1/apps/.../records
 */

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

@Injectable()
export class FeishuWebhookService {
  private readonly logger = new Logger(FeishuWebhookService.name);
  private larkClient: any = null;
  private tenantAccessToken = '';
  private tokenExpireAt = 0;

  // V4: 群成员缓存 (chatId -> List<{name, open_id}>), 1h 过期
  private memberCache: Map<string, { name: string; open_id: string }[]> = new Map();
  private memberCacheExpire: Map<string, number> = new Map();
  private static readonly MEMBER_CACHE_TTL_MS = 60 * 60 * 1000;

  // 进程内 FIFO Set (挡 webhook 短时间重发), 1000 上限
  private static readonly RECENT_MAX = 1000;
  private readonly recentMessageIds = new Set<string>();

  constructor(
    private readonly configService: ConfigService,
    private readonly llmService: FeishuLlmService,
  ) {
    const appId = this.configService.get<string>('FEISHU_APP_ID');
    const appSecret = this.configService.get<string>('FEISHU_APP_SECRET');
    if (appId && appSecret) {
      try {
        this.larkClient = new Lark.Client({ appId, appSecret });
        this.logger.log('Lark.Client 已创建 (用于 im.chatMembers 缓存 + DM)');
      } catch (e: any) {
        this.logger.error(`Lark.Client 创建失败: ${e?.message ?? e}`);
      }
    } else {
      this.logger.warn('FEISHU_APP_ID / FEISHU_APP_SECRET 未配置, Lark.Client 不可用');
    }
  }

  // ==================== 事件处理主入口 ====================

  /**
   * 处理 im.message.receive_v1 事件
   * V11 完整流程: parse → dedup (FIFO + bitable pre-query) → LLM 5 类分类 → 写台账 → 写后 dedup → DM 专员 (fire-and-forget)
   */
  async handleMessageEvent(payload: MessageEventPayload): Promise<void> {
    try {
      const message = payload.event.message;
      const sender = payload.event.sender;
      if (!message || !sender) {
        this.logger.warn('message 或 sender 字段缺失');
        return;
      }

      const messageId = message.message_id;
      const chatId = message.chat_id;
      const chatType = message.chat_type;
      const messageType = message.message_type || 'unknown';

      // 第一层去重: 进程内 FIFO Set
      if (this.recentMessageIds.has(messageId)) {
        this.logger.log(`message ${messageId} 已在去重集, 跳过重传`);
        return;
      }

      // 第二层去重: bitable 写前 query
      const exists = await this.checkMessageExists(messageId);
      if (exists) {
        this.logger.log(`message ${messageId} 已在台账, 跳过`);
        this.recentMessageIds.add(messageId);
        this.evictOldestIfNeeded();
        return;
      }

      this.recentMessageIds.add(messageId);
      this.evictOldestIfNeeded();

      // 解析 sender open_id (兼容不同 SDK 版本, V6 兼容过妙搭增强版 string)
      const senderIdObj = sender.sender_id;
      let senderId = '';
      if (typeof senderIdObj === 'string') {
        senderId = senderIdObj;
      } else if (senderIdObj && typeof senderIdObj === 'object') {
        senderId = senderIdObj.open_id || senderIdObj.user_id || senderIdObj.union_id || '';
      }

      // 解析 content
      const contentText = this.parseContent(message.content, messageType);
      const createTimeMs = Number(message.create_time);

      // 解析 mentions → 提醒专员 (V4 群成员缓存, WSS 1.72 mentions 只有 key+name 没 id)
      const mentionsArr: any[] = (message as any).mentions || [];
      await this.ensureMemberCache(chatId);
      const memberList = this.memberCache.get(chatId) || [];
      const nameToOpenId = new Map(memberList.map((m) => [m.name, m.open_id] as const));
      const reminderUserIds = mentionsArr
        .map((m: any) => {
          if (m?.id?.open_id) return m.id.open_id;
          if (m?.name && nameToOpenId.has(m.name)) return nameToOpenId.get(m.name);
          return '';
        })
        .filter(Boolean)
        .filter((id: string, idx: number, arr: string[]) => arr.indexOf(id) === idx);

      const mentionsRaw = (mentionsArr as any[])
        .map((m: any) => m?.name || m?.id?.open_id || m?.key || '')
        .filter(Boolean)
        .join(',');

      // 调 LLM 分类 + 字段提取
      const extraction = await this.llmService.extractAndClassify(contentText);
      this.logger.log(
        `message ${messageId} chat=${chatId} category=${extraction.category} todo=${extraction.todo_content?.slice(0, 30) ?? ''} severity=${extraction.emotion_severity ?? ''}`,
      );

      // 14 字段台账 schema (跟 v3.8-merged cron 写的字段完全一致)
      const fields: Record<string, any> = {
        消息ID: messageId,
        群chat_id: chatId,
        消息发送者: senderId ? [{ id: senderId }] : undefined,
        消息时间: createTimeMs,
        消息原文: contentText.slice(0, 5000),
        消息类型: [extraction.category],
        提醒专员: reminderUserIds.length > 0 ? reminderUserIds.map((id: string) => ({ id })) : undefined,
        备注: `[SOURCE-V11-WEBHOOK-2026-08-21] first_seen_via_webhook; chat_type=${chatType}; raw_type=${messageType}; mentions=${mentionsRaw}; llm_category=${extraction.category}; sender_parsed=${senderId}; reminders_parsed=${JSON.stringify(reminderUserIds)}`,
      };

      // 按 category 填额外字段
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
      const newRecordId = await this.writeToBitable(fields, messageId);
      this.logger.log(`wrote message ${messageId} chat=${chatId} to bitable recordId=${newRecordId}`);

      // fire-and-forget DM 专员 (绕开 5min 扫描 cron 8/4 IM 禁令)
      void this.dmToSpecialistIfNeeded(extraction, messageId, chatId, contentText, fields, newRecordId);
    } catch (e: any) {
      this.logger.error(`handleMessageEvent error: ${e?.message ?? e}`);
    }
  }

  // ==================== 解析 + 缓存 ====================

  private parseContent(content: string, type: string): string {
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

  /** V4: 加载群成员到缓存 (chatId -> List<{name, open_id}>) */
  private async ensureMemberCache(chatId: string): Promise<void> {
    const now = Date.now();
    const expire = this.memberCacheExpire.get(chatId) || 0;
    if (expire > now && this.memberCache.has(chatId)) {
      return;
    }
    if (!this.larkClient) {
      this.logger.warn(`larkClient 未初始化, 跳过群成员缓存 chatId=${chatId}`);
      return;
    }
    try {
      const resp = await this.larkClient.im.chatMembers.get({
        path: { chat_id: chatId },
        params: { member_id_type: 'open_id' },
      });
      const items = (resp?.data?.items || [])
        .map((m: any) => ({ name: m.name || '', open_id: m.member_id || '' }))
        .filter((m: any) => m.name && m.open_id);
      this.memberCache.set(chatId, items);
      this.memberCacheExpire.set(chatId, now + FeishuWebhookService.MEMBER_CACHE_TTL_MS);
      this.logger.log(`群成员缓存已更新 chatId=${chatId} size=${items.length}`);
    } catch (e: any) {
      this.logger.error(`im.chatMembers.get 失败 chatId=${chatId}: ${e?.message ?? e}`);
    }
  }

  private evictOldestIfNeeded(): void {
    if (this.recentMessageIds.size > FeishuWebhookService.RECENT_MAX) {
      const oldest = this.recentMessageIds.values().next().value;
      if (oldest) this.recentMessageIds.delete(oldest);
    }
  }

  // ==================== Bitable 去重 + 写入 ====================

  /** 写前 dedup: 查台账是否已有同 messageId */
  private async checkMessageExists(messageId: string): Promise<boolean> {
    const appToken = this.configService.get<string>('FEISHU_BITABLE_APP_TOKEN');
    const tableId = this.configService.get<string>('FEISHU_BITABLE_TABLE_ID');
    if (!appToken || !tableId) {
      this.logger.error('checkMessageExists: missing config');
      return false;
    }

    const token = await this.getTenantAccessToken();
    const url = `https://open.feishu.cn/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/records/search?page_size=1`;
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          filter: {
            logic: 'and',
            conditions: [[{ field_name: '消息ID', operator: 'is', value: [messageId] }]],
          },
          automatic_fields: false,
        }),
      });
      const data: any = await resp.json();
      if (data?.code !== 0) {
        this.logger.warn(`checkMessageExists failed: code=${data?.code} msg=${data?.msg}`);
        return false;
      }
      return (data?.data?.items?.length ?? 0) > 0;
    } catch (e: any) {
      this.logger.warn(`checkMessageExists error: ${e?.message ?? e}`);
      return false;
    }
  }

  /** 写台账 (v1 endpoint + 写后 dedup) */
  private async writeToBitable(fields: Record<string, any>, messageId?: string): Promise<string | undefined> {
    const appToken = this.configService.get<string>('FEISHU_BITABLE_APP_TOKEN');
    const tableId = this.configService.get<string>('FEISHU_BITABLE_TABLE_ID');
    if (!appToken || !tableId) {
      this.logger.error('FEISHU_BITABLE_APP_TOKEN or FEISHU_BITABLE_TABLE_ID not configured');
      return undefined;
    }

    const token = await this.getTenantAccessToken();
    const url = `https://open.feishu.cn/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/records`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fields }),
    });

    const data: any = await resp.json();
    if (data?.code !== 0) {
      this.logger.error(`bitable write failed: code=${data?.code} msg=${data?.msg} fields=${JSON.stringify(fields).slice(0, 200)}`);
      return undefined;
    }
    const newRecordId = data?.data?.record?.record_id;
    this.logger.log(`bitable record_id=${newRecordId}`);

    // 写后 dedup (200ms 后查 total, >1 删 record_id 较大者)
    if (messageId && newRecordId) {
      this.dedupAfterWrite(appToken, tableId, token, messageId, newRecordId).catch((e: any) =>
        this.logger.error(`dedupAfterWrite error: ${e?.message ?? e}`),
      );
    }
    return newRecordId;
  }

  /**
   * 写后去重: 200ms 后查该 messageId 的所有记录, >1 则删 record_id 较大者(后到者)
   * webhook 模式单 Render 实例不存在多 pod 竞争, 但 V11 跟 v3.8-merged cron 共用同一张表,
   * cron 不会按 messageId dedup, 故保留 post-write dedup 作多层防御
   */
  private async dedupAfterWrite(
    appToken: string,
    tableId: string,
    token: string,
    messageId: string,
    myRecordId: string,
  ): Promise<void> {
    await new Promise((r) => setTimeout(r, 200));

    const url = `https://open.feishu.cn/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/records/search?page_size=10`;
    const queryResp = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        filter: {
          logic: 'and',
          conditions: [[{ field_name: '消息ID', operator: 'is', value: [messageId] }]],
        },
        automatic_fields: false,
      }),
    });
    const queryData: any = await queryResp.json();
    if (queryData?.code !== 0) {
      this.logger.error(`dedup query failed: code=${queryData?.code} msg=${queryData?.msg}`);
      return;
    }

    const records: any[] = queryData?.data?.items || [];
    if (records.length <= 1) return;

    // 删 record_id 较大者(后到者)
    const sorted = records.map((r: any) => r?.record_id).filter(Boolean).sort();
    const largestRecordId = sorted[sorted.length - 1];
    if (!largestRecordId) return;

    const delUrl = `https://open.feishu.cn/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/records/${largestRecordId}`;
    const delResp = await fetch(delUrl, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    const delData: any = await delResp.json();
    if (delData?.code === 0) {
      this.logger.warn(
        `dedup deleted largest record ${largestRecordId} for message ${messageId} (had ${records.length} duplicates, kept ${sorted[0]})`,
      );
    } else {
      this.logger.error(`dedup delete failed: code=${delData?.code} msg=${delData?.msg}`);
    }
  }

  // ==================== tenant_access_token ====================

  private async getTenantAccessToken(): Promise<string> {
    const now = Date.now();
    if (this.tenantAccessToken && now < this.tokenExpireAt - 60_000) {
      return this.tenantAccessToken;
    }

    const appId = this.configService.get<string>('FEISHU_APP_ID');
    const appSecret = this.configService.get<string>('FEISHU_APP_SECRET');
    if (!appId || !appSecret) {
      throw new Error('FEISHU_APP_ID or FEISHU_APP_SECRET not configured');
    }

    const resp = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    });

    const data: any = await resp.json();
    if (data?.code !== 0) {
      throw new Error(`get tenant_access_token failed: ${data?.msg}`);
    }
    this.tenantAccessToken = data.tenant_access_token;
    this.tokenExpireAt = now + data.expire * 1000;
    return this.tenantAccessToken;
  }

  // ==================== DM 专员 (V6 业务) ====================

  /**
   * fire-and-forget DM 专员
   * 条件: 待办 ddl 在 24h 内 OR 情绪异常 (中+高严重度)
   * 流程: 拿 sender zh_cn → 查客户信息总表 拿专员 open_id → DM 私聊 → 勾 提醒已发送
   * 边界: 任何异常都不挡主流程, 失败时备注追加 + 不勾 提醒已发送
   */
  private async dmToSpecialistIfNeeded(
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

      if (!isTodoWithDdlSoon && !isEmotionMidHigh) {
        this.logger.log(
          `DM 跳过 (不满足条件) messageId=${messageId} category=${extraction.category} severity=${extraction.emotion_severity} ddl=${extraction.ddl}`,
        );
        return;
      }

      if (!this.larkClient) {
        this.logger.warn(`DM 跳过 (larkClient 未初始化) messageId=${messageId}`);
        return;
      }

      const senderZhCn = await this.getSenderZhCn(messageId);
      if (!senderZhCn) {
        await this.appendDmNote(fields, recordId, `V11 DM 跳过 (拿不到 zh_cn)`, false);
        return;
      }

      const specialistOpenId = await this.lookupSpecialistByName(senderZhCn);
      if (!specialistOpenId) {
        await this.appendDmNote(
          fields,
          recordId,
          `V11 客户信息总表 0 命中 (群聊中文名=${senderZhCn}), 需手动派`,
          false,
        );
        return;
      }

      const dmText = this.formatDmText(extraction, senderZhCn, contentText, fields);
      const dmResp = await this.larkClient.im.v1.message.create({
        params: { receive_id_type: 'open_id' },
        data: {
          receive_id: specialistOpenId,
          msg_type: 'text',
          content: JSON.stringify({ text: dmText }),
        },
      });
      const dmData: any = dmResp as any;
      if (dmData?.code !== 0) {
        await this.appendDmNote(
          fields,
          recordId,
          `V11 DM 失败 code=${dmData?.code} msg=${dmData?.msg} specialist=${specialistOpenId}`,
          false,
        );
        return;
      }

      await this.appendDmNote(
        fields,
        recordId,
        `V11 dm 成功 at ${new Date().toISOString()} specialist=${specialistOpenId} student_zh_cn=${senderZhCn}`,
        true,
      );
      this.logger.log(`V11 dm 成功 messageId=${messageId} specialist=${specialistOpenId}`);
    } catch (e: any) {
      this.logger.error(`V11 dmToSpecialistIfNeeded error: ${e?.message ?? e}`);
    }
  }

  /** 调 im.v1.messages.get 拿 sender.sender_i18n_names.zh_cn */
  private async getSenderZhCn(messageId: string): Promise<string | null> {
    if (!this.larkClient) return null;
    try {
      const resp: any = await this.larkClient.im.v1.messages.get({
        path: { message_id: messageId },
      });
      const items: any[] = resp?.data?.items || [];
      const item = items[0];
      const zhCn = item?.sender?.sender_i18n_names?.zh_cn || item?.sender?.name || null;
      return zhCn || null;
    } catch (e: any) {
      this.logger.error(`V11 getSenderZhCn error: ${e?.message ?? e}`);
      return null;
    }
  }

  /** 查客户信息总表 fldcl05IaS == zh_cn, 拿专员 open_id (fldhpeoxS2[0].id) */
  private async lookupSpecialistByName(zhCn: string): Promise<string | null> {
    const appToken = this.configService.get<string>('FEISHU_CUSTOMER_BASE_TOKEN');
    const tableId = this.configService.get<string>('FEISHU_CUSTOMER_TABLE_ID');
    if (!appToken || !tableId) {
      this.logger.error('V11 lookupSpecialistByName: missing FEISHU_CUSTOMER_BASE_TOKEN or FEISHU_CUSTOMER_TABLE_ID');
      return null;
    }
    try {
      const token = await this.getTenantAccessToken();
      const filter = JSON.stringify({ logic: 'and', conditions: [['fldcl05IaS', '==', zhCn]] });
      const url = `https://open.feishu.cn/open-apis/base/v3/bases/${appToken}/tables/${tableId}/records?filter=${encodeURIComponent(filter)}&limit=1`;
      const resp = await fetch(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data: any = await resp.json();
      if (data?.code !== 0) {
        this.logger.error(`V11 lookupSpecialistByName failed: code=${data?.code} msg=${data?.msg}`);
        return null;
      }
      const records: any[] = data?.data?.records || [];
      if (records.length === 0) return null;
      const fields: any = records[0]?.fields || {};
      const specialists: any[] = fields['fldhpeoxS2'] || [];
      const openId = specialists[0]?.id || null;
      return typeof openId === 'string' ? openId : null;
    } catch (e: any) {
      this.logger.error(`V11 lookupSpecialistByName error: ${e?.message ?? e}`);
      return null;
    }
  }

  private formatDmText(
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

  /** 写回台账 (勾提醒已发送 + 追加备注) */
  private async appendDmNote(
    fields: Record<string, any>,
    recordId: string | undefined,
    note: string,
    markSent: boolean,
  ): Promise<void> {
    if (!recordId) {
      this.logger.warn(`V11 appendDmNote: no recordId, 备注: ${note}`);
      return;
    }
    const appToken = this.configService.get<string>('FEISHU_BITABLE_APP_TOKEN');
    const tableId = this.configService.get<string>('FEISHU_BITABLE_TABLE_ID');
    if (!appToken || !tableId) {
      this.logger.error('V11 appendDmNote: missing FEISHU_BITABLE_APP_TOKEN or FEISHU_BITABLE_TABLE_ID');
      return;
    }
    try {
      const token = await this.getTenantAccessToken();
      const updateFields: Record<string, any> = {
        备注: ((fields['备注'] as string) || '') + `; ${note}`,
      };
      if (markSent) {
        updateFields['提醒已发送'] = true;
      }
      const url = `https://open.feishu.cn/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/records/${recordId}`;
      const resp = await fetch(url, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ fields: updateFields }),
      });
      const data: any = await resp.json();
      if (data?.code !== 0) {
        this.logger.error(`V11 appendDmNote failed: code=${data?.code} msg=${data?.msg} note=${note}`);
      }
    } catch (e: any) {
      this.logger.error(`V11 appendDmNote error: ${e?.message ?? e}`);
    }
  }
}

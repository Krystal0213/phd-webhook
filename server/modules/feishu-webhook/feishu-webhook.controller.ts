import { Controller, Post, Get, Body, Query, HttpCode, HttpStatus, Logger } from '@nestjs/common';
import { FeishuWebhookService } from './feishu-webhook.service';

/**
 * 飞书事件订阅 Webhook Controller (V10, 8/21 20:30 Krystal 拍板 B 长期 启动 webhook 模式)
 *
 * 之前 7/28 V1 webhook 写过同款 controller (commit 6b45e14 + 05b1c67),
 * 8/11 整体 refactor 到 WSS v2.0 (commit 49732cd), WSS 9 天 0 接收 (V6 V7 V8 V9 全失败).
 * 8/21 18:09 Krystal 拍板 B 长期 = 重新走 webhook 模式替代 WSS.
 *
 * 路由:
 * - GET  /webhook/feishu-event  飞书 URL 验证 challenge
 * - POST /webhook/feishu-event  飞书事件订阅推送 (明文模式, AES 加密模式 Krystal 周末切 webhook 时再加)
 */
@Controller('webhook')
export class FeishuWebhookController {
  private readonly logger = new Logger(FeishuWebhookController.name);

  constructor(private readonly feishuWebhookService: FeishuWebhookService) {}

  /**
   * 飞书事件订阅 URL 验证 — GET 请求
   * 飞书发: GET /webhook/feishu-event?challenge=xxx&token=xxx&type=url_verification
   * 必须直接返回 {"challenge": "xxx"}，飞书才能完成 URL 验证
   */
  @Get('feishu-event')
  @HttpCode(HttpStatus.OK)
  async handleGet(
    @Query('challenge') challenge?: string,
    @Query('type') type?: string,
    @Query('token') token?: string,
  ) {
    this.logger.log(`GET /webhook/feishu-event challenge=${challenge} type=${type}`);
    if (type === 'url_verification' && challenge) {
      return { challenge };
    }
    return { code: 0, msg: 'ok' };
  }

  /**
   * 飞书事件订阅 — POST 请求
   * 飞书发: POST /webhook/feishu-event  body = {schema, header, event, ...}
   * 业务事件 im.message.receive_v1 → FeishuWebhookService.handleMessageEvent
   */
  @Post('feishu-event')
  @HttpCode(HttpStatus.OK)
  async handle(@Body() body: any) {
    // URL verification challenge (POST 形式, 部分版本飞书会同时发 POST 验证)
    if (body?.type === 'url_verification') {
      this.logger.log('POST URL verification challenge received');
      return { challenge: body.challenge };
    }

    // 加密模式: body = { encrypt: "base64..." }, 暂未实现, Krystal 周末切 webhook 时加
    if (body?.encrypt && !body?.header) {
      this.logger.warn('encrypted payload received but not implemented yet');
      return { code: 0, msg: 'encrypted mode not implemented' };
    }

    // 业务事件
    const eventType = body?.header?.event_type;
    if (eventType === 'im.message.receive_v1') {
      this.logger.log(`im.message.receive_v1 event_id=${body.header.event_id} chat_id=${body?.event?.message?.chat_id}`);
      try {
        await this.feishuWebhookService.handleMessageEvent(body);
      } catch (e: any) {
        this.logger.error(`handleMessageEvent failed: ${e?.message ?? e}`);
        // 不抛错，避免飞书重试
      }
    } else {
      this.logger.log(`unhandled event_type: ${eventType}`);
    }

    return { code: 0, msg: 'ok' };
  }
}

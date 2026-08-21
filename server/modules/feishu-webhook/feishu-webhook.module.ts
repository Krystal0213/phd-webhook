import { Module } from '@nestjs/common';
import { FeishuWebhookController } from './feishu-webhook.controller';
import { FeishuWebhookService } from './feishu-webhook.service';
import { FeishuLlmService } from './feishu-llm.service';

@Module({
  controllers: [FeishuWebhookController],
  providers: [FeishuWebhookService, FeishuLlmService],
  exports: [FeishuWebhookService],
})
export class FeishuWebhookModule {}

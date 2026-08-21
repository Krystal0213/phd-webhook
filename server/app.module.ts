import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { FeishuWebhookModule } from './modules/feishu-webhook/feishu-webhook.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env', '.env.local'],
    }),
    FeishuWebhookModule,
  ],
})
export class AppModule {}

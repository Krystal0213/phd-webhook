import { NestFactory } from '@nestjs/core';
import { Logger, ValidationPipe } from '@nestjs/common';
import { AppModule } from './app.module';

async function bootstrap() {
  const logger = new Logger('Bootstrap');
  const app = await NestFactory.create(AppModule, {
    logger: ['log', 'error', 'warn', 'debug'],
  });
  app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));

  const port = parseInt(process.env.PORT || '8080', 10);
  await app.listen(port, '0.0.0.0');
  logger.log(`🎓 phd-webhook V11 listening on port ${port} (Render deploy, 替代妙搭 WSS)`);
  logger.log(`📨 Webhook endpoint: POST /webhook/feishu-event`);
  logger.log(`💓 Health check: GET /webhook/feishu-event?challenge=health`);
}

bootstrap().catch((err) => {
  console.error('Bootstrap failed:', err);
  process.exit(1);
});

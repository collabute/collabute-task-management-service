import { NestFactory } from '@nestjs/core';
import { Logger } from '@nestjs/common';
import { AppModule } from './app.module';
import { HttpExceptionFilter, LoggingInterceptor } from './common';
import helmet from 'helmet';

async function bootstrap() {
  const logger = new Logger('Bootstrap');
  const app = await NestFactory.create(AppModule);

  app.use(helmet());
  app.useGlobalInterceptors(new LoggingInterceptor());
  app.useGlobalFilters(new HttpExceptionFilter());
  const corsOrigins = process.env.CORS_ORIGINS?.split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  if (process.env.NODE_ENV === 'production' && !corsOrigins?.length) {
    throw new Error('CORS_ORIGINS is required in production');
  }
  app.enableCors({
    origin: corsOrigins ?? ['http://localhost:3000'],
    credentials: true,
  });

  const port = process.env.PORT ?? 3004;
  await app.listen(port);
  logger.log(`Task Management Service running on port ${port}`);
}

bootstrap();

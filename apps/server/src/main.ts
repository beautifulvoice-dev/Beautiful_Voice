import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { useImportBodyLimit } from './common/import-body-limit';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();
  useImportBodyLimit(app);
  await app.listen(3000, process.env.BV_API_HOST ?? '127.0.0.1');
}

void bootstrap();

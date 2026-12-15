import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';

async function bootstrap() {
  process.env.DOTENV_CONFIG_PATH = '/dev/null';
  const { ShortsPublisherCheckModule, ShortsPublisherCheckService } =
    await import('./shorts-publisher-check.module');
  const app = await NestFactory.createApplicationContext(
    ShortsPublisherCheckModule,
    { logger: false, abortOnError: false },
  );
  try {
    const status = await app.get(ShortsPublisherCheckService).check();
    console.log(JSON.stringify(status));
    if (!status.ready) process.exitCode = 2;
  } finally {
    await app.close();
  }
}
void bootstrap().catch(() => {
  console.error(
    'Publisher check failed. Check the deployment, isolated login, signing-key identity and node connection.',
  );
  process.exitCode = 1;
});

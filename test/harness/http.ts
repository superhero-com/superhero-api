import {
  INestApplication,
  ModuleMetadata,
  Provider,
  ValidationPipe,
} from '@nestjs/common';
import { Test, TestingModuleBuilder } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, EntityTarget } from 'typeorm';

/** The repositories a controller or service injects, on a test database. */
export const repositories = (
  dataSource: DataSource,
  ...entities: EntityTarget<any>[]
): Provider[] =>
  entities.map((entity) => ({
    provide: getRepositoryToken(entity as any),
    useValue: dataSource.getRepository(entity),
  }));

/** Serves some controllers, validating requests the way `main.ts` does. */
export async function startHttpApp(
  metadata: ModuleMetadata,
  override = (builder: TestingModuleBuilder) => builder,
): Promise<INestApplication> {
  const module = await override(Test.createTestingModule(metadata)).compile();
  const app = module.createNestApplication({ logger: false });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  return app.init();
}

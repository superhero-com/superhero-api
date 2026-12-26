import { Module } from '@nestjs/common';
import { ProfileMediaCoreModule } from '@/profile-media/profile-media-core.module';
import { shortsHostedConfigured } from '@/shorts/shorts-hosted.config';
import { ShortsServiceModule } from '@/shorts/shorts-service.module';
import { ArticleDocuments } from './article-documents.service';
import {
  ARTICLE_STORAGE_CONFIG,
  ArticleStorage,
  articleStorageConfig,
} from './article-storage.service';
import { ArticlesController } from './articles.controller';
import { ArticlesReader } from './articles-reader.service';

/**
 * `/api/articles`: long-form posts. The text is an IPFS document and the
 * article is a Tipping post carrying its reference; this module stores
 * nothing of its own.
 */
@Module({
  imports: [
    ProfileMediaCoreModule,
    ...(shortsHostedConfigured() ? [ShortsServiceModule] : []),
  ],
  controllers: [ArticlesController],
  exports: [ArticlesReader],
  providers: [
    {
      provide: ARTICLE_STORAGE_CONFIG,
      useFactory: () => articleStorageConfig(),
    },
    ArticleStorage,
    ArticleDocuments,
    ArticlesReader,
  ],
})
export class ArticlesModule {}

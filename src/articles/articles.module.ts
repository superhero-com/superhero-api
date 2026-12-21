import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ProfileCache } from '@/profile/entities/profile-cache.entity';
import { ProfileMediaCoreModule } from '@/profile-media/profile-media-core.module';
import { ArticleAuthService } from './article-auth.service';
import { ARTICLES_CONFIG, articlesConfig } from './articles.config';
import { ArticlesController } from './articles.controller';
import { ArticlesService } from './articles.service';
import { ArticleAuth } from './entities/article-auth.entity';
import { Article } from './entities/article.entity';

/** `/api/articles`: long-form posts written and read on superhero.com. */
@Module({
  imports: [
    TypeOrmModule.forFeature([Article, ArticleAuth, ProfileCache]),
    // Its config tells whether the image catalog passed its startup checks.
    ProfileMediaCoreModule,
  ],
  controllers: [ArticlesController],
  providers: [
    { provide: ARTICLES_CONFIG, useFactory: () => articlesConfig() },
    ArticleAuthService,
    ArticlesService,
  ],
})
export class ArticlesModule {}

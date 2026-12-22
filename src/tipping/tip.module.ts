import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Tip } from './entities/tip.entity';
import { TipsController } from './controllers/tips.controller';
import { PostModule } from '@/social/post.module';

@Module({
  imports: [PostModule, TypeOrmModule.forFeature([Tip])],
  controllers: [TipsController],
})
export class TipModule {
  //
}

import { ApiProperty } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsISO8601,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import { MAX_TITLE_BYTES } from './scheduled-posts.config';

class PostTextDto {
  @ApiProperty() @IsString() @MaxLength(MAX_TITLE_BYTES) title: string;
  @ApiProperty({ type: [String], maxItems: 8 })
  @IsArray()
  @ArrayMaxSize(8)
  @IsString({ each: true })
  @MaxLength(300, { each: true })
  media: string[];
}
export class QuoteDto extends PostTextDto {
  @ApiProperty() @IsString() @MaxLength(100) author: string;
  @ApiProperty() @IsISO8601({ strict: true }) publishAt: string;
}
export class ApproveDto {
  @ApiProperty({ description: 'Signature of the post digest, sg_ or hex' })
  @IsString()
  @MaxLength(200)
  signature: string;
  @ApiProperty({ required: false, description: 'Signed payment, not sent yet' })
  @IsOptional()
  @Matches(/^tx_[A-Za-z0-9+/=]{1,4000}$/)
  payment?: string;
}
export class TimeDto {
  @ApiProperty() @IsISO8601({ strict: true }) publishAt: string;
}
export class TextDto extends PostTextDto {
  @ApiProperty() @IsString() @MaxLength(200) signature: string;
}
export class ScheduleChallengeDto {
  @ApiProperty() @IsString() @MaxLength(100) address: string;
}
export class ScheduleVerifyDto {
  @ApiProperty() @Matches(/^[a-f0-9]{48}$/) id: string;
  @ApiProperty() @IsString() @MaxLength(256) signature: string;
}

import {
  BadRequestException,
  Controller,
  Get,
  HttpCode,
  Post,
  Query,
  Render,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiExcludeEndpoint,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { Request } from 'express';
import { AffiliationAnalyticsGuard } from '@/affiliation/guards/affiliation-analytics.guard';
import { JourneyIngestBuffer } from './journey-ingest.buffer';
import { parseJourneyPayload } from './journey-payload';
import { JourneyRateLimiter } from './journey-rate-limiter';
import {
  findJourneyFunnel,
  JourneyQueryService,
  listJourneyFunnels,
} from './journey-query.service';
import { resolveJourneyRange } from './journey-range';
import {
  resolveEntryPage,
  resolvePathDepth,
  resolveSkipOnePage,
} from './journey-paths';
import { DEFAULT_JOURNEY_FUNNEL_ID, JOURNEY_LIMITS } from './journey.constants';

/**
 * Public, anonymous ingest for the web app's journey events.
 *
 * Always 204 with an empty body, whatever arrives: malformed input is dropped
 * silently, and the handler only queues rows in memory, so it never waits on
 * the database. It reads only the body and the client IP, which the rate caps
 * hold only in memory and never store or log; no cookies, UA string or
 * referrer. The raw body is read by `journeyIngestBodyHandlers` (see main.ts).
 */
@Controller('analytics/journey')
@ApiTags('Analytics')
export class JourneyIngestController {
  constructor(
    private readonly buffer: JourneyIngestBuffer,
    private readonly limiter: JourneyRateLimiter,
  ) {}

  @Post('events')
  @HttpCode(204)
  @ApiOperation({
    operationId: 'ingestJourneyEvents',
    summary:
      'Anonymous journey events: {"v":1,"a":"<uuid>","e":[{"n","p","t"}]}. Always 204.',
  })
  ingest(@Req() request: Request): void {
    try {
      const rows = parseJourneyPayload(request.body);
      const allowed = this.limiter.take(request.ip ?? '', rows.length);
      this.buffer.push(rows.slice(0, allowed));
    } catch {
      // Never surface anything to the client.
    }
  }
}

function checkFunnel(id?: string) {
  const funnel = findJourneyFunnel(id);
  if (!funnel) {
    throw new BadRequestException(
      `funnel must be one of: ${listJourneyFunnels()
        .map((f) => f.id)
        .join(', ')}`,
    );
  }
  return funnel;
}

/**
 * Operator dashboard over the journey events. A separate class from the
 * public ingest on purpose: the login is enforced for the whole controller, so
 * a route added here later cannot arrive unguarded by omission.
 */
@Controller('analytics/journey')
@ApiTags('Analytics')
@UseGuards(AffiliationAnalyticsGuard)
export class JourneyDashboardController {
  constructor(
    private readonly queries: JourneyQueryService,
    private readonly buffer: JourneyIngestBuffer,
  ) {}

  /**
   * The last hour: active sessions (a count), events per minute, top pages
   * and the latest events (name, route pattern, age). No journey ids.
   */
  @Get('live')
  @ApiOperation({ operationId: 'getJourneyLive' })
  async live() {
    return this.queries.getLive(this.buffer.pending());
  }

  @Get('insights')
  @ApiQuery({ name: 'start_date', type: 'string', required: false })
  @ApiQuery({ name: 'end_date', type: 'string', required: false })
  @ApiOperation({ operationId: 'getJourneyInsights' })
  async insights(
    @Query('start_date') startDate?: string,
    @Query('end_date') endDate?: string,
  ) {
    return this.queries.getInsights(resolveJourneyRange(startDate, endDate));
  }

  @Get('funnel')
  @ApiQuery({ name: 'funnel', type: 'string', required: false })
  @ApiQuery({ name: 'start_date', type: 'string', required: false })
  @ApiQuery({ name: 'end_date', type: 'string', required: false })
  @ApiOperation({ operationId: 'getJourneyFunnel' })
  async funnel(
    @Query('funnel') funnelId?: string,
    @Query('start_date') startDate?: string,
    @Query('end_date') endDate?: string,
  ) {
    const funnel = checkFunnel(funnelId || DEFAULT_JOURNEY_FUNNEL_ID);
    const range = resolveJourneyRange(startDate, endDate);
    return this.queries.getFunnel(funnel, range);
  }

  @Get('pages')
  @ApiQuery({ name: 'start_date', type: 'string', required: false })
  @ApiQuery({ name: 'end_date', type: 'string', required: false })
  @ApiOperation({ operationId: 'getJourneyPageFlow' })
  async pages(
    @Query('start_date') startDate?: string,
    @Query('end_date') endDate?: string,
  ) {
    return this.queries.getPageFlow(resolveJourneyRange(startDate, endDate));
  }

  @Get('paths')
  @ApiQuery({ name: 'start_date', type: 'string', required: false })
  @ApiQuery({ name: 'end_date', type: 'string', required: false })
  @ApiQuery({ name: 'depth', type: 'number', required: false })
  @ApiQuery({ name: 'entry', type: 'string', required: false })
  @ApiQuery({ name: 'skip_one_page', type: 'boolean', required: false })
  @ApiOperation({ operationId: 'getJourneyPaths' })
  async paths(
    @Query('start_date') startDate?: string,
    @Query('end_date') endDate?: string,
    @Query('depth') depth?: string,
    @Query('entry') entry?: string,
    @Query('skip_one_page') skipOnePage?: string,
  ) {
    return this.queries.getPaths(
      resolveJourneyRange(startDate, endDate),
      resolvePathDepth(depth),
      resolveEntryPage(entry),
      resolveSkipOnePage(skipOnePage),
    );
  }

  @Get('preview')
  @ApiExcludeEndpoint()
  @Render('user-journey')
  preview() {
    return {
      title: 'User journey',
      active: 'user-journey',
      funnels: JSON.stringify(listJourneyFunnels()),
      defaultDays: JOURNEY_LIMITS.DEFAULT_RANGE_DAYS,
    };
  }
}

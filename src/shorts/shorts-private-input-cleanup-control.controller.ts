import { ShortsAvailabilityService } from './shorts-availability.service';
import { serviceKeys } from './shorts-service-protocol';
import {
  Body,
  CanActivate,
  Controller,
  ExecutionContext,
  HttpCode,
  Injectable,
  Optional,
  NotFoundException,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ShortsServiceTransport } from './shorts-service-transport';
import { ShortsPrivateInputCleanupVerifierService } from './shorts-private-input-cleanup-verifier.service';
import { privateCleanupVerifications } from './shorts-private-cleanup-batch';

@Injectable()
export class ShortsPrivateInputCleanupControlGuard implements CanActivate {
  private readonly enabled =
    process.env.SHORTS_PRIVATE_INPUT_CLEANUP_ENABLED === 'true';
  constructor(
    private readonly transport: ShortsServiceTransport,
    @Optional() private readonly availability?: ShortsAvailabilityService,
  ) {
    if (this.enabled) serviceKeys();
  }
  async canActivate(context: ExecutionContext) {
    if (!this.enabled) throw new NotFoundException();
    await this.transport.authenticate(context.switchToHttp().getRequest());
    this.availability?.assertAvailable();
    return true;
  }
}

/** Service-only durability verification; this controller receives no deletion credentials. */
@Controller('shorts/internal/private-input-cleanup')
@UseGuards(ShortsPrivateInputCleanupControlGuard)
export class ShortsPrivateInputCleanupControlController {
  constructor(
    private readonly verifier: ShortsPrivateInputCleanupVerifierService,
  ) {}
  @Post('verify-batch')
  @HttpCode(200)
  async verifyBatch(@Body() body: Record<string, unknown>) {
    let requests: ReturnType<typeof privateCleanupVerifications>;
    try {
      if (!body || Array.isArray(body) || Object.keys(body).length !== 1)
        throw new Error();
      requests = privateCleanupVerifications(body.operations);
    } catch {
      throw new NotFoundException();
    }
    return { proofs: await this.verifier.verifyMany(requests) };
  }
  @Post(':operation/verify')
  @HttpCode(200)
  verify(
    @Param('operation') operation: string,
    @Body() body: Record<string, unknown>,
  ) {
    const uuid =
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
    if (
      !uuid.test(operation) ||
      !body ||
      Array.isArray(body) ||
      Object.keys(body).length !== 1 ||
      typeof body.verificationId !== 'string' ||
      !uuid.test(body.verificationId)
    )
      throw new NotFoundException();
    return this.verifier.verify(operation, body.verificationId);
  }
}

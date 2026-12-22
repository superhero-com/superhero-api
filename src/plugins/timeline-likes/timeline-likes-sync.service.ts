import { Injectable, Logger } from '@nestjs/common';
import { AeSdkService } from '@/ae/ae-sdk.service';
import { Tx } from '../plugin.interface';
import { BasePluginSyncService } from '../base-plugin-sync.service';
import { TimelineLikesStore } from './timeline-likes.store';
import { isGeneralizedCall, receiptEvents } from './timeline-likes.events';

@Injectable()
export class TimelineLikesSync extends BasePluginSyncService {
  protected readonly logger = new Logger(TimelineLikesSync.name);

  constructor(
    ae: AeSdkService,
    private readonly store: TimelineLikesStore,
  ) {
    super(ae);
  }

  async processTransaction(tx: Tx) {
    const { deployment } = this.store;
    if (!deployment) return;
    // The middleware reports neither a receipt nor log rows for these calls.
    if (isGeneralizedCall(tx)) {
      this.logger.warn(
        `Cannot read timeline likes of generalized account transaction ${tx.hash}`,
      );
      return;
    }
    await this.store.replace(tx, receiptEvents(tx, deployment.contract));
  }
}

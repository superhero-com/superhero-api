import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PluginSyncState } from '@/mdw-sync/entities/plugin-sync-state.entity';
import { Tx, PluginFilter } from '../plugin.interface';
import { BasePlugin } from '../base-plugin';
import { TimelineLikesSync, matchesLikes } from './timeline-likes-sync.service';
import { TimelineLikesStore } from './timeline-likes.store';
import { TimelineLikesBackfill } from './timeline-likes-backfill.service';

@Injectable()
export class TimelineLikesPlugin extends BasePlugin {
  protected readonly logger = new Logger(TimelineLikesPlugin.name);
  readonly name = 'timeline-likes';
  readonly version = 1;
  constructor(
    @InjectRepository(Tx) protected readonly txRepository: Repository<Tx>,
    @InjectRepository(PluginSyncState)
    protected readonly pluginSyncStateRepository: Repository<PluginSyncState>,
    private readonly sync: TimelineLikesSync,
    private readonly store: TimelineLikesStore,
    private readonly backfill: TimelineLikesBackfill,
  ) {
    super();
  }

  startFromHeight() {
    return this.store.deployment?.height ?? 0;
  }
  filters(): PluginFilter[] {
    if (!this.store.deployment) return [];
    const { contract } = this.store.deployment;
    return [
      {
        type: 'contract_call',
        contractIds: [contract],
        predicate: (tx) => matchesLikes(tx, contract),
      },
    ];
  }
  protected getSyncService() {
    return this.sync;
  }
  onReorg(hashes: string[]) {
    return this.store.remove(hashes);
  }
  catchUpToHeight(tip: number) {
    return this.backfill.run(tip);
  }
}

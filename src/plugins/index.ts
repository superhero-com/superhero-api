import { shortsHostedConfigured } from '../shorts/shorts-hosted.config';
import 'dotenv/config';
import { Provider, ModuleMetadata } from '@nestjs/common';
import type { Plugin } from './plugin.interface';
import { SocialGraphPluginModule } from './social-graph/social-graph-plugin.module';
import { SocialGraphPlugin } from './social-graph/social-graph.plugin';
import { MDW_PLUGIN, POPULAR_RANKING_CONTRIBUTOR } from './plugin.tokens';
import { BclPlugin } from './bcl/bcl.plugin';
import { BclPluginModule } from './bcl/bcl-plugin.module';
import { SocialPlugin } from './social/social.plugin';
import { TimelineLikesModule } from './timeline-likes/timeline-likes.module';
import { TimelineLikesPlugin } from './timeline-likes/timeline-likes.plugin';
import { SocialPluginModule } from './social/social-plugin.module';
import { DexPlugin } from './dex/dex.plugin';
import { DexPluginModule } from './dex/dex-plugin.module';
import { SocialTippingPlugin } from './social-tipping/social-tipping.plugin';
import { SocialTippingPluginModule } from './social-tipping/social-tipping-plugin.module';
import { BclAffiliationPlugin } from './bcl-affiliation/bcl-affiliation.plugin';
import { BclAffiliationPluginModule } from './bcl-affiliation/bcl-affiliation-plugin.module';
import { GovernancePlugin } from './governance/governance.plugin';
import { GovernancePluginModule } from './governance/governance-plugin.module';
import { GovernancePopularRankingService } from './governance/services/governance-popular-ranking.service';
import { PopularRankingContributor } from './popular-ranking.interface';
import { AddressLinksPlugin } from './address-links/address-links.plugin';
import { AddressLinksPluginModule } from './address-links/address-links-plugin.module';
import { Aex9TransferPlugin } from '@/token-gated-rooms/plugins/aex9-transfer.plugin';
import { Aex9TransferPluginModule } from '@/token-gated-rooms/plugins/aex9-transfer-plugin.module';
import { CommunityRoomStatePlugin } from '@/token-gated-rooms/plugins/community-room-state.plugin';
import { CommunityRoomStatePluginModule } from '@/token-gated-rooms/plugins/community-room-state-plugin.module';

/**
 * Export all plugin modules
 * Add new plugin modules here when registering a new plugin
 */
export const PLUGIN_MODULES: ModuleMetadata['imports'] = [
  ...(shortsHostedConfigured()
    ? [
        import('./shorts/shorts-plugin.module').then((m) => ({
          module: m.ShortsPluginModule,
        })),
      ]
    : []),
  SocialGraphPluginModule,
  BclPluginModule,
  SocialPluginModule,
  TimelineLikesModule,
  DexPluginModule,
  SocialTippingPluginModule,
  BclAffiliationPluginModule,
  GovernancePluginModule,
  AddressLinksPluginModule,
  Aex9TransferPluginModule,
  CommunityRoomStatePluginModule,
];

/**
 * Plugin registration provider factory
 * This exports the provider configuration for registering all plugins
 * Add new plugins to the useFactory and inject arrays when registering a new plugin
 */
export const getPluginProvider = (): Provider => ({
  provide: MDW_PLUGIN,
  useFactory: (
    bclPlugin: BclPlugin,
    socialPlugin: SocialPlugin,
    dexPlugin: DexPlugin,
    socialTippingPlugin: SocialTippingPlugin,
    bclAffiliationPlugin: BclAffiliationPlugin,
    governancePlugin: GovernancePlugin,
    addressLinksPlugin: AddressLinksPlugin,
    aex9TransferPlugin: Aex9TransferPlugin,
    communityRoomStatePlugin: CommunityRoomStatePlugin,
    socialGraphPlugin: SocialGraphPlugin,
    timelineLikesPlugin: TimelineLikesPlugin,
    shortsPlugin?: Plugin,
  ) => {
    return [
      bclPlugin,
      socialPlugin,
      dexPlugin,
      socialTippingPlugin,
      bclAffiliationPlugin,
      governancePlugin,
      addressLinksPlugin,
      aex9TransferPlugin,
      communityRoomStatePlugin,
      socialGraphPlugin,
      timelineLikesPlugin,
      ...(shortsPlugin ? [shortsPlugin] : []),
    ];
  },
  inject: [
    BclPlugin,
    SocialPlugin,
    DexPlugin,
    SocialTippingPlugin,
    BclAffiliationPlugin,
    GovernancePlugin,
    AddressLinksPlugin,
    Aex9TransferPlugin,
    CommunityRoomStatePlugin,
    SocialGraphPlugin,
    TimelineLikesPlugin,
    { token: 'SHORTS_MDW_PLUGIN', optional: true },
  ],
});

/**
 * Provider factory for popular ranking contributors
 * Collects all plugins that implement PopularRankingContributor
 */
export const getPopularRankingContributorProvider = (): Provider => ({
  provide: POPULAR_RANKING_CONTRIBUTOR,
  useFactory: (
    governanceRankingService: GovernancePopularRankingService,
  ): PopularRankingContributor[] => {
    return [governanceRankingService];
  },
  inject: [GovernancePopularRankingService],
});

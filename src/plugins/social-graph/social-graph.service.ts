import {
  Injectable,
  Logger,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Encoded, Node } from '@aeternity/aepp-sdk';
import { AeSdkService } from '@/ae/ae-sdk.service';
import { createSocialGraphNode } from './social-graph-node';
import { SocialGraphReader, decimal } from './social-graph-reader';
import { SocialGraphQueryService } from './social-graph-query.service';

export function safeGraphNumber(value: unknown): number {
  const number = Number(decimal(value));
  if (!Number.isSafeInteger(number))
    throw new ServiceUnavailableException(
      'Graph integer exceeds the supported client range',
    );
  return number;
}

@Injectable()
export class SocialGraphService implements OnModuleInit {
  private readonly logger = new Logger(SocialGraphService.name);
  private node?: Node;
  private reader?: SocialGraphReader;
  constructor(
    private readonly ae: AeSdkService,
    private readonly queries: SocialGraphQueryService,
  ) {}

  isConfigured(): boolean {
    return Boolean(
      process.env.SOCIAL_GRAPH_CONTRACT_ADDRESS?.trim() &&
      process.env.SOCIAL_GRAPH_NETWORK_ID?.trim(),
    );
  }

  async onModuleInit(): Promise<void> {
    if (!this.isConfigured()) {
      if (
        process.env.SOCIAL_GRAPH_CONTRACT_ADDRESS?.trim() ||
        process.env.SOCIAL_GRAPH_NETWORK_ID?.trim()
      )
        this.logger.warn(
          'Social graph disabled: configure both SOCIAL_GRAPH_CONTRACT_ADDRESS and SOCIAL_GRAPH_NETWORK_ID to enable it; the API will continue without social graph',
        );
      return;
    }
    await this.getReader().verifyIdentity();
  }

  getNode(): Node {
    this.node ??= createSocialGraphNode(this.ae.sdk.getContext().onNode.$host);
    return this.node;
  }

  getReader(): SocialGraphReader {
    if (this.reader) return this.reader;
    const contract = process.env.SOCIAL_GRAPH_CONTRACT_ADDRESS?.trim();
    const network = process.env.SOCIAL_GRAPH_NETWORK_ID?.trim();
    if (!contract || !network)
      throw new ServiceUnavailableException(
        'Social graph contract and network are not configured',
      );
    if (!/^ct_[1-9A-HJ-NP-Za-km-z]+$/.test(contract))
      throw new ServiceUnavailableException(
        'Invalid social contract configuration',
      );
    this.reader = new SocialGraphReader(this.getNode(), {
      contract: contract as Encoded.ContractAddress,
      network,
    });
    return this.reader;
  }

  private async readyScope() {
    const reader = this.getReader();
    await reader.verifyIdentity();
    const { network, contract } = reader.identity;
    return this.queries.ready(network, contract);
  }

  async getFollowCounts(address: string) {
    const counts = await this.queries.counts(await this.readyScope(), address);
    return {
      followers_count: safeGraphNumber(counts.followers),
      following_count: safeGraphNumber(counts.following),
    };
  }

  async followingSubquery(address: string) {
    return this.queries.followingSubquery(await this.readyScope(), address);
  }

  async getConfig() {
    const policy = await this.getReader().policy('top');
    return {
      max_following: safeGraphNumber(policy.config.max_following),
      max_blocked: safeGraphNumber(policy.config.max_blocked),
      follow_cooldown: safeGraphNumber(policy.config.follow_cooldown),
      contract_address: policy.contract,
    };
  }
}

import { assertShortsNetwork, shortsJsonValue } from './shorts-environment';
import { publishingPolicy } from './shorts-publication-transaction';
import { shortsPublicConfig } from './shorts-public-config';
import type { PublishingDeployment } from './shorts-publication-boundary.service';
import {
  ShortsRelease,
  ShortsArtifact,
  shortsConfigJson,
  loadShortsRelease,
  loadShortsArtifact,
} from './shorts-release';

export const publisherJson = shortsConfigJson;

export const SHORTS_PUBLISHER_CONFIG = Symbol('SHORTS_PUBLISHER_CONFIG');
export interface ShortsPublisherConfig extends PublishingDeployment {
  artifact: ShortsArtifact;
  release: ShortsRelease;
  nodeUrl: string;
  keyJson: string;
  pollMs: number;
}

export async function publishingDeployment(
  env: NodeJS.ProcessEnv = process.env,
): Promise<PublishingDeployment> {
  const release = await loadShortsRelease(env);
  return deploymentForRelease(release, env);
}

async function deploymentForRelease(
  release: ShortsRelease,
  env: NodeJS.ProcessEnv,
): Promise<PublishingDeployment> {
  return {
    scope: { network: release.network, contract: release.contract },
    sourceHash: release.sourceHash,
    ...(release.storage ? { storage: release.storage } : {}),
    operator: release.operator,
    policy: publishingPolicy(await shortsPublicConfig('publishingPolicy', env)),
  };
}

export async function shortsPublisherConfig(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ShortsPublisherConfig> {
  if (
    !['ae_uat', 'ae_mainnet'].includes(env.AE_NETWORK_ID || '') ||
    env.SHORTS_DEMO_AUTO_APPROVE === '1' ||
    env.SHORTS_DEMO_CONNECTED_WALLET === '1'
  )
    throw new Error(
      'Publisher requires an explicit network without demo settings',
    );
  assertShortsNetwork(env);
  if (
    Object.keys(env).some(
      (key) =>
        env[key] &&
        (/^SHORTS_(S3_|PRIVATE_|IPFS_|STREAM_|SERVICE_)/.test(key) ||
          key === 'SUPERHERO_API_URL' ||
          key === 'SHORTS_APIS_JSON' ||
          key === 'SHORTS_DATA_DIR' ||
          key === 'SHORTS_MODERATION_TOKEN' ||
          key.startsWith('AWS_')),
    )
  )
    throw new Error(
      'Do not provide media, storage or delivery credentials to the publisher',
    );
  const release = await loadShortsRelease(env);
  const deployment = await deploymentForRelease(release, env);
  const artifact = await loadShortsArtifact(release, env);
  shortsJsonValue(
    env.SHORTS_OPERATOR_KEY_JSON,
    'SHORTS_OPERATOR_KEY_JSON',
    4096,
  );
  if (
    env.SHORTS_PUBLISHER_NODE_URL &&
    env.SHORTS_PUBLISHER_NODE_URL !== release.node
  )
    throw new Error(
      'Publisher node override does not match the release manifest',
    );
  const pollMs = Number(env.SHORTS_PUBLISHER_POLL_MS || 5000);
  if (!Number.isSafeInteger(pollMs) || pollMs < 1000 || pollMs > 60000)
    throw new Error('Invalid publisher poll interval');
  return {
    ...deployment,
    artifact,
    release,
    nodeUrl: release.node,
    keyJson: env.SHORTS_OPERATOR_KEY_JSON,
    pollMs,
  };
}

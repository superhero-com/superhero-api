import production from './releases/mainnet/production.json';
import successor from './releases/mainnet/successor.json';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import {
  assertNoLegacyShortsConfiguration,
  shortsJsonValue,
} from './shorts-environment';

const overrides = {
  deployment: 'SHORTS_DEPLOYMENT_JSON',
  artifact: 'SHORTS_CONTRACT_ARTIFACT_JSON',
  publishingPolicy: 'SHORTS_PUBLISHING_POLICY_JSON',
} as const;

/** Public releases ship in the image; overrides are JSON values, never paths. */
export async function shortsPublicConfig(
  kind: keyof typeof overrides,
  env: NodeJS.ProcessEnv = process.env,
): Promise<any> {
  assertNoLegacyShortsConfiguration(env);
  // Explicit cutover only. Do not mix an address selector with a JSON
  // override or accidentally load mainnet artifacts on testnet.
  const selected = env.SHORTS_MAINNET_CONTRACT;
  if (
    selected &&
    (env.AE_NETWORK_ID !== 'ae_mainnet' ||
      ![
        successor.previousContract,
        successor.contract,
        production.contract,
      ].includes(selected) ||
      env.SHORTS_DEPLOYMENT_JSON !== undefined ||
      env.SHORTS_CONTRACT_ARTIFACT_JSON !== undefined)
  )
    throw new Error('Invalid or conflicting SHORTS_MAINNET_CONTRACT');
  const migrated = selected === successor.contract;
  const fresh = selected === production.contract;
  const override = env[overrides[kind]];
  if (override !== undefined)
    return shortsJsonValue(override, overrides[kind], 1048576);
  const network =
    env.AE_NETWORK_ID === 'ae_mainnet'
      ? 'mainnet'
      : env.AE_NETWORK_ID === 'ae_uat'
        ? 'testnet'
        : undefined;
  if (!network)
    throw new Error(
      'Set AE_NETWORK_ID=ae_mainnet or ae_uat to select bundled Shorts configuration',
    );
  if (fresh && kind === 'deployment') return { ...production };
  const path =
    kind === 'artifact'
      ? join(
          __dirname,
          'releases',
          'artifacts',
          migrated || fresh ? 'ShortsSuccessor.json' : 'Shorts.json',
        )
      : join(
          __dirname,
          'releases',
          network,
          kind === 'deployment'
            ? migrated
              ? 'successor.json'
              : 'release.json'
            : 'publishing-policy.json',
        );
  return shortsJsonValue(
    await readFile(path, 'utf8'),
    `Bundled Shorts ${kind}`,
    1048576,
  );
}

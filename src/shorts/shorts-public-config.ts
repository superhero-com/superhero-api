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
  const path =
    kind === 'artifact'
      ? join(__dirname, 'releases', 'artifacts', 'Shorts.json')
      : join(
          __dirname,
          'releases',
          network,
          kind === 'deployment' ? 'release.json' : 'publishing-policy.json',
        );
  return shortsJsonValue(
    await readFile(path, 'utf8'),
    `Bundled Shorts ${kind}`,
    1048576,
  );
}

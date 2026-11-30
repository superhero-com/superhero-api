import { join } from 'node:path';

const overrides = {
  deployment: 'SHORTS_DEPLOYMENT_FILE',
  artifact: 'SHORTS_CONTRACT_ARTIFACT',
  publishingPolicy: 'SHORTS_PUBLISHING_POLICY_FILE',
} as const;

/** Public configuration ships with the API; explicit files remain supported. */
export function shortsPublicConfigFile(
  kind: keyof typeof overrides,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env[overrides[kind]];
  if (override) return override;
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
  if (kind === 'artifact')
    return join(__dirname, 'releases', 'artifacts', 'Shorts.json');
  return join(
    __dirname,
    'releases',
    network,
    kind === 'deployment' ? 'release.json' : 'publishing-policy.json',
  );
}

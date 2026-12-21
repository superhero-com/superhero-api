import {
  deploymentOrigins,
  profileImagesUrl,
  trustedOrigin,
} from '@/configs/deployment-origins';

export const ARTICLES_CONFIG = Symbol('ARTICLES_CONFIG');

export interface ArticlesConfig {
  /** Web origins allowed in the sign-in message. The first one is the default. */
  webOrigins: string[];
  /** Covers are images uploaded through profile media and served from here. */
  coverBaseUrl: string;
}

const PRODUCTION_WEB = 'https://superhero.com';
const PRODUCTION_ALIASES = ['https://www.superhero.com'];

function list(value: string | undefined): string[] {
  return (value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * `ARTICLES_WEB_ORIGINS` (comma list) replaces the deployment's website
 * origin, e.g. for a local web app. Covers follow `SUPERHERO_API_URL`, like
 * profile media, whether or not profile media is enabled here.
 */
export function articlesConfig(
  env: NodeJS.ProcessEnv = process.env,
): ArticlesConfig {
  const network = env.AE_NETWORK_ID || 'ae_mainnet';
  const configured = list(env.ARTICLES_WEB_ORIGINS).map((value) =>
    trustedOrigin(value, 'articles', env),
  );
  const { web } = deploymentOrigins(network, env);
  return {
    webOrigins: configured.length
      ? configured
      : web === PRODUCTION_WEB
        ? [web, ...PRODUCTION_ALIASES]
        : [web],
    coverBaseUrl: profileImagesUrl(network, env),
  };
}

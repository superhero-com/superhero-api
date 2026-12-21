export interface DeploymentOrigins {
  web: string;
  api: string;
}

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

// The wallet signs the website origin. Never derive it from request headers.
export function deploymentOrigins(
  network: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): DeploymentOrigins {
  if (network === 'ae_uat')
    return { web: 'https://superhero.stream', api: 'https://superhero.stream' };
  if (env.SHORTS_SERVICE_ENVIRONMENT === 'mainnet-development')
    return {
      web: 'https://dev.superhero.chat',
      api: 'https://api.dev.superhero.chat',
    };
  return { web: 'https://superhero.com', api: 'https://api.superhero.com' };
}

/** A bare https origin; plain http only for a local host outside production. */
export function trustedOrigin(
  value: string,
  label: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const url = URL.canParse(value) ? new URL(value) : null;
  const localHttp =
    url?.protocol === 'http:' &&
    LOCAL_HOSTS.includes(url.hostname) &&
    env.NODE_ENV !== 'production';
  if (
    !url ||
    (url.protocol !== 'https:' && !localHttp) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    // The value is not echoed: a malformed one may carry credentials.
    throw new Error(`Invalid ${label} endpoint`);
  return url.origin;
}

/** Where uploaded images are served: profile pictures and article covers. */
export function profileImagesUrl(
  network: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const api = env.SUPERHERO_API_URL || deploymentOrigins(network, env).api;
  return `${trustedOrigin(api, 'profile media', env)}/profile-images`;
}

import { articlesConfig } from './articles.config';

describe('articles config', () => {
  it.each([
    [
      'production mainnet',
      {
        AE_NETWORK_ID: 'ae_mainnet',
        SHORTS_SERVICE_ENVIRONMENT: 'mainnet-production',
      },
      ['https://superhero.com', 'https://www.superhero.com'],
      'https://api.superhero.com/profile-images',
    ],
    [
      'development mainnet',
      {
        AE_NETWORK_ID: 'ae_mainnet',
        SHORTS_SERVICE_ENVIRONMENT: 'mainnet-development',
      },
      ['https://dev.superhero.chat'],
      'https://api.dev.superhero.chat/profile-images',
    ],
    [
      'testnet',
      {
        AE_NETWORK_ID: 'ae_uat',
        SHORTS_SERVICE_ENVIRONMENT: 'testnet-development',
      },
      ['https://superhero.stream'],
      'https://superhero.stream/profile-images',
    ],
    [
      'an unconfigured deployment',
      {},
      ['https://superhero.com', 'https://www.superhero.com'],
      'https://api.superhero.com/profile-images',
    ],
  ])(
    'signs in from and takes covers of %s',
    (_name, env, webOrigins, coverBaseUrl) => {
      expect(articlesConfig({ NODE_ENV: 'production', ...env })).toEqual({
        webOrigins,
        coverBaseUrl,
      });
    },
  );

  it('needs no profile media settings', () => {
    expect(() =>
      articlesConfig({
        NODE_ENV: 'production',
        PROFILE_MEDIA_ENABLED: 'false',
      }),
    ).not.toThrow();
  });

  it('keeps configured origins, local ones outside production only', () => {
    const local = {
      ARTICLES_WEB_ORIGINS: 'http://localhost:5173, https://web.example/',
      SUPERHERO_API_URL: 'http://127.0.0.1:3000',
    };
    expect(articlesConfig(local)).toEqual({
      webOrigins: ['http://localhost:5173', 'https://web.example'],
      coverBaseUrl: 'http://127.0.0.1:3000/profile-images',
    });
    expect(() => articlesConfig({ ...local, NODE_ENV: 'production' })).toThrow(
      /endpoint/,
    );
  });

  it.each([
    'http://superhero.com',
    'https://superhero.com/path',
    'https://user:secret@superhero.com',
    'https://superhero.com/?q=1',
    'superhero.com',
  ])('refuses the web origin %s without echoing it', (origin) => {
    expect(() => articlesConfig({ ARTICLES_WEB_ORIGINS: origin })).toThrow(
      'Invalid articles endpoint',
    );
  });

  it('refuses an API address that is not a bare https origin', () => {
    expect(() =>
      articlesConfig({ SUPERHERO_API_URL: 'https://api.example/base' }),
    ).toThrow(/endpoint/);
  });
});

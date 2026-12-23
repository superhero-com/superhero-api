import { encode, Encoding } from '@aeternity/aepp-sdk';
import { timelineDeployment } from './timeline-likes.config';

describe('timeline likes deployment', () => {
  it('scopes the default contract and creation height to mainnet', () => {
    expect(timelineDeployment('ae_mainnet', {})).toEqual({
      network: 'ae_mainnet',
      contract: 'ct_SvvMLP9zU9bCcwjWAG1JnwnzePDbC33fba21hVAQfv5yzy8QF',
      height: 1399632,
    });
    expect(timelineDeployment('ae_uat', {})).toBeNull();
    expect(timelineDeployment('ae_dev', {})).toBeNull();
    expect(
      timelineDeployment('ae_mainnet', { TIMELINE_LIKES_CONTRACT: 'off' }),
    ).toBeNull();
  });

  it('requires a matching pair of overrides without borrowing a mainnet default', () => {
    const contract = encode(Buffer.alloc(32, 7), Encoding.ContractAddress);
    const override = {
      TIMELINE_LIKES_CONTRACT: contract,
      TIMELINE_LIKES_HEIGHT: '200',
    };
    expect(timelineDeployment('ae_uat', override)).toEqual({
      network: 'ae_uat',
      contract,
      height: 200,
    });
    for (const env of [
      { TIMELINE_LIKES_CONTRACT: contract },
      { TIMELINE_LIKES_HEIGHT: '200' },
      { ...override, TIMELINE_LIKES_HEIGHT: '0' },
      { ...override, TIMELINE_LIKES_CONTRACT: 'ct_invalid' },
    ]) {
      expect(() => timelineDeployment('ae_mainnet', env)).toThrow('Invalid');
    }
  });
});

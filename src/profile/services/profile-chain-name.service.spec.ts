import { SponsorAccountBusyError } from './profile-spend-queue.service';
jest.mock('../profile.constants', () => ({
  PROFILE_CHAIN_NAME_PRIVATE_KEY:
    '1111111111111111111111111111111111111111111111111111111111111111',
  PROFILE_CHAIN_NAME_CHALLENGE_TTL_SECONDS: 300,
  PROFILE_CHAIN_NAME_RETRY_BASE_SECONDS: 30,
  PROFILE_CHAIN_NAME_RETRY_MAX_SECONDS: 3600,
  PROFILE_CHAIN_NAME_MAX_RETRIES: 10,
  PROFILE_CHAIN_NAME_MAX_WALLETS_PER_IP_PER_DAY: 2,
  PROFILE_CHAIN_NAME_DAILY_CLAIMS_ALERT: 20,
  PROFILE_CHAIN_NAME_SPONSOR_PAUSED: false,
}));

jest.mock('@aeternity/aepp-sdk', () => {
  const actual = jest.requireActual('@aeternity/aepp-sdk');
  return {
    ...actual,
    buildTxAsync: jest.fn(),
    sendTransaction: jest.fn(),
    verifyMessageSignature: jest.fn().mockReturnValue(true),
    decode: jest.fn(),
    isEncoded: jest.fn().mockReturnValue(true),
  };
});

import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  buildTxAsync,
  getMinimumNameFee,
  sendTransaction,
  Tag,
  TxTimedOutError,
  verifyMessageSignature,
} from '@aeternity/aepp-sdk';
import { PROFILE_CHAIN_NAME_PRIVATE_KEY } from '../profile.constants';
import { ProfileChainNameService } from './profile-chain-name.service';
import * as profileSignatureUtil from './profile-signature.util';
import { ProfileChainNameClaim } from '../entities/profile-chain-name-claim.entity';
import { ProfileChainNameChallenge } from '../entities/profile-chain-name-challenge.entity';
import { Account } from '@/account/entities/account.entity';

describe('ProfileChainNameService', () => {
  const validAddress = 'ak_2A9A8vXrX3tQzN5xW1TfFjBgfDkJtN2gQq7mB7cDgY7xT2R9s';
  const clientIp = '203.0.113.7';

  const getService = () => {
    const claimRepository = {
      findOne: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
      save: jest.fn().mockImplementation(async (value) => value),
      create: jest.fn().mockImplementation((value) => value),
    } as any;
    const challengeRepository = {
      save: jest.fn().mockImplementation(async (value) => value),
      create: jest.fn().mockImplementation((value) => value),
    } as any;
    const lockedClaimRepository = {
      createQueryBuilder: jest.fn().mockReturnValue({
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(null),
      }),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
      save: jest.fn().mockImplementation(async (value) => value),
    } as any;
    const lockedChallengeRepository = {
      createQueryBuilder: jest.fn().mockReturnValue({
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(null),
      }),
      save: jest.fn().mockImplementation(async (value) => value),
    } as any;
    const accountRepository = {
      upsert: jest.fn().mockResolvedValue(undefined),
    };
    const manager = {
      getRepository: jest.fn().mockImplementation((entity) => {
        if (entity === ProfileChainNameChallenge)
          return lockedChallengeRepository;
        if (entity === ProfileChainNameClaim) return lockedClaimRepository;
        if (entity === Account) return accountRepository;
        return null;
      }),
    };
    lockedClaimRepository.manager = manager;
    const dataSource = {
      transaction: jest.fn().mockImplementation(async (cb) => cb(manager)),
    } as any;
    const aeSdkService = {
      sdk: {
        getContext: jest.fn().mockReturnValue({ onNode: {} }),
        getHeight: jest.fn().mockResolvedValue(100),
        getBalance: jest.fn().mockResolvedValue('100000000000000000000'),
      },
    } as any;
    const profileSpendQueueService = {
      enqueueSpend: jest.fn().mockImplementation(async (_key, work) => work()),
      getRewardAccount: jest.fn().mockReturnValue({ address: validAddress }),
    } as any;

    const service = new ProfileChainNameService(
      claimRepository,
      challengeRepository,
      dataSource,
      aeSdkService,
      profileSpendQueueService,
    );

    return {
      service,
      claimRepository,
      challengeRepository,
      lockedClaimRepository,
      lockedChallengeRepository,
      accountRepository,
      dataSource,
      aeSdkService,
      profileSpendQueueService,
    };
  };

  afterEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  it('creates a wallet challenge with a signed message payload', async () => {
    const { service, challengeRepository } = getService();

    const result = await service.createChallenge(validAddress);

    expect(result.nonce).toBeTruthy();
    expect(result.message).toContain(
      `profile_chain_name_claim:${validAddress}:`,
    );
    expect(challengeRepository.save).toHaveBeenCalledTimes(1);
  });

  it('reports sponsorable when the sponsor balance covers the claim cost', async () => {
    const { service, aeSdkService } = getService();
    jest.spyOn(service as any, 'estimateTotalClaimCost').mockReturnValue(1000n);
    aeSdkService.sdk.getBalance.mockResolvedValue('5000');

    const result = await service.checkNameSponsorship('myuniquename123');

    expect(result).toEqual({
      name: 'myuniquename123.chain',
      sponsorable: true,
      sponsor_configured: true,
      sponsor_balance_aettos: '5000',
      required_balance_aettos: '1000',
      reason: null,
    });
  });

  it('reports not sponsorable when the sponsor balance is too low', async () => {
    const { service, aeSdkService } = getService();
    jest.spyOn(service as any, 'estimateTotalClaimCost').mockReturnValue(1000n);
    aeSdkService.sdk.getBalance.mockResolvedValue('500');

    const result = await service.checkNameSponsorship('myuniquename123');

    expect(result.sponsorable).toBe(false);
    expect(result.reason).toBe('Insufficient sponsor funds');
    expect(result.sponsor_balance_aettos).toBe('500');
    expect(result.required_balance_aettos).toBe('1000');
  });

  it('reports not sponsorable when the sponsor balance cannot be fetched', async () => {
    const { service, aeSdkService } = getService();
    jest.spyOn(service as any, 'estimateTotalClaimCost').mockReturnValue(1000n);
    aeSdkService.sdk.getBalance.mockRejectedValue(new Error('node down'));

    const result = await service.checkNameSponsorship('myuniquename123');

    expect(result.sponsorable).toBe(false);
    expect(result.sponsor_balance_aettos).toBeNull();
    expect(result.reason).toBe('Unable to verify sponsor balance');
  });

  it('treats the same in-flight name request as idempotent', async () => {
    const { service, claimRepository } = getService();
    jest
      .spyOn(service as any, 'verifyAndConsumeChallenge')
      .mockResolvedValue(undefined);
    const fundsSpy = jest
      .spyOn(service as any, 'assertSponsorHasFunds')
      .mockRejectedValue(new ServiceUnavailableException('no funds'));
    const processSpy = jest
      .spyOn(service as any, 'processClaimWithGuard')
      .mockResolvedValue(undefined);
    claimRepository.findOne.mockResolvedValueOnce({
      address: validAddress,
      name: 'myuniquename123.chain',
      status: 'pending',
    });

    const result = await service.requestChainName({
      address: validAddress,
      name: 'myuniquename123',
      challengeNonce: 'a'.repeat(24),
      challengeExpiresAt: Date.now() + 10_000,
      signatureHex: 'b'.repeat(128),
      clientIp,
    });

    expect(result.status).toBe('pending');
    expect(claimRepository.save).not.toHaveBeenCalled();
    expect(fundsSpy).not.toHaveBeenCalled();
    expect(processSpy).toHaveBeenCalledWith(validAddress);
  });

  it('does not consume the challenge when sponsor funds are insufficient', async () => {
    const { service } = getService();
    const verifySpy = jest.spyOn(service as any, 'verifyAndConsumeChallenge');
    jest
      .spyOn(service as any, 'assertSponsorHasFunds')
      .mockRejectedValue(
        new ServiceUnavailableException(
          'Chain name claiming is temporarily unavailable due to insufficient sponsor funds',
        ),
      );

    await expect(
      service.requestChainName({
        address: validAddress,
        name: 'myuniquename123',
        challengeNonce: 'a'.repeat(24),
        challengeExpiresAt: Date.now() + 10_000,
        signatureHex: 'b'.repeat(128),
        clientIp,
      }),
    ).rejects.toThrow(ServiceUnavailableException);

    expect(verifySpy).not.toHaveBeenCalled();
  });

  it('rejects a second completed sponsored name for the same address', async () => {
    const { service, claimRepository } = getService();
    const verifySpy = jest.spyOn(service as any, 'verifyAndConsumeChallenge');
    jest
      .spyOn(service as any, 'assertSponsorHasFunds')
      .mockResolvedValue(undefined);
    claimRepository.findOne.mockResolvedValueOnce({
      address: validAddress,
      name: 'claimedname123.chain',
      status: 'completed',
    });

    await expect(
      service.requestChainName({
        address: validAddress,
        name: 'myuniquename123',
        challengeNonce: 'a'.repeat(24),
        challengeExpiresAt: Date.now() + 10_000,
        signatureHex: 'b'.repeat(128),
        clientIp,
      }),
    ).rejects.toThrow(ConflictException);

    expect(verifySpy).not.toHaveBeenCalled();
  });

  it('rejects a different in-progress name for the same address', async () => {
    const { service, claimRepository } = getService();
    jest
      .spyOn(service as any, 'verifyAndConsumeChallenge')
      .mockResolvedValue(undefined);
    jest
      .spyOn(service as any, 'assertSponsorHasFunds')
      .mockResolvedValue(undefined);
    claimRepository.findOne.mockResolvedValueOnce({
      address: validAddress,
      name: 'anothername123.chain',
      status: 'preclaimed',
    });

    await expect(
      service.requestChainName({
        address: validAddress,
        name: 'myuniquename123',
        challengeNonce: 'a'.repeat(24),
        challengeExpiresAt: Date.now() + 10_000,
        signatureHex: 'b'.repeat(128),
        clientIp,
      }),
    ).rejects.toThrow('Address already has an in-progress chain name claim');
  });

  it('rejects a name already being actively claimed by another address', async () => {
    const { service, claimRepository } = getService();
    const verifySpy = jest.spyOn(service as any, 'verifyAndConsumeChallenge');
    jest
      .spyOn(service as any, 'assertSponsorHasFunds')
      .mockResolvedValue(undefined);
    claimRepository.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce({
      address: 'ak_other',
      name: 'myuniquename123.chain',
      status: 'preclaimed',
    });

    await expect(
      service.requestChainName({
        address: validAddress,
        name: 'myuniquename123',
        challengeNonce: 'a'.repeat(24),
        challengeExpiresAt: Date.now() + 10_000,
        signatureHex: 'b'.repeat(128),
        clientIp,
      }),
    ).rejects.toThrow('This name is already being claimed by another address');

    expect(verifySpy).not.toHaveBeenCalled();
  });

  it('allows reusing a name from another address when its old claim failed', async () => {
    const {
      service,
      claimRepository,
      lockedClaimRepository,
      lockedChallengeRepository,
      dataSource,
    } = getService();
    jest
      .spyOn(service as any, 'assertSponsorHasFunds')
      .mockResolvedValue(undefined);
    jest.spyOn(service as any, 'getNameStateIfPresent').mockResolvedValue(null);
    jest
      .spyOn(service as any, 'processClaimWithGuard')
      .mockResolvedValue(undefined);
    (service as any).claimRepository.findOne
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        address: 'ak_other',
        name: 'myuniquename123.chain',
        status: 'failed',
      });
    const futureExpiry = Date.now() + 10_000;
    lockedChallengeRepository.createQueryBuilder.mockReturnValue({
      setLock: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue({
        nonce: 'a'.repeat(24),
        address: validAddress,
        expires_at: new Date(futureExpiry),
        consumed_at: null,
      }),
    });

    const result = await service.requestChainName({
      address: validAddress,
      name: 'myuniquename123',
      challengeNonce: 'a'.repeat(24),
      challengeExpiresAt: futureExpiry,
      signatureHex: 'b'.repeat(128),
      clientIp,
    });

    expect(result.status).toBe('ok');
    expect(lockedClaimRepository.delete).toHaveBeenCalledWith({
      address: 'ak_other',
      name: 'myuniquename123.chain',
      status: 'failed',
    });
    expect(lockedClaimRepository.save).toHaveBeenCalled();
    expect(claimRepository.delete).not.toHaveBeenCalled();
    expect(claimRepository.save).not.toHaveBeenCalled();
    expect(dataSource.transaction).toHaveBeenCalled();
  });

  it('does not delete another address revived in-progress claim during failed-claim replacement race', async () => {
    const {
      service,
      claimRepository,
      lockedClaimRepository,
      lockedChallengeRepository,
    } = getService();
    jest
      .spyOn(service as any, 'assertSponsorHasFunds')
      .mockResolvedValue(undefined);
    jest.spyOn(service as any, 'getNameStateIfPresent').mockResolvedValue(null);
    claimRepository.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce({
      address: 'ak_other',
      name: 'myuniquename123.chain',
      status: 'failed',
    });
    const futureExpiry = Date.now() + 10_000;
    lockedChallengeRepository.createQueryBuilder.mockReturnValue({
      setLock: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue({
        nonce: 'a'.repeat(24),
        address: validAddress,
        expires_at: new Date(futureExpiry),
        consumed_at: null,
      }),
    });
    lockedClaimRepository.delete.mockResolvedValueOnce({ affected: 0 });
    lockedClaimRepository.save.mockRejectedValueOnce({
      driverError: { code: '23505' },
    });

    await expect(
      service.requestChainName({
        address: validAddress,
        name: 'myuniquename123',
        challengeNonce: 'a'.repeat(24),
        challengeExpiresAt: futureExpiry,
        signatureHex: 'b'.repeat(128),
        clientIp,
      }),
    ).rejects.toThrow('This name is already being claimed by another address');

    expect(lockedClaimRepository.delete).toHaveBeenCalledWith({
      address: 'ak_other',
      name: 'myuniquename123.chain',
      status: 'failed',
    });
  });

  it('rejects a name already taken on-chain by someone else', async () => {
    const { service, claimRepository } = getService();
    const verifySpy = jest.spyOn(service as any, 'verifyAndConsumeChallenge');
    jest
      .spyOn(service as any, 'assertSponsorHasFunds')
      .mockResolvedValue(undefined);
    jest
      .spyOn(service as any, 'getNameStateIfPresent')
      .mockResolvedValue({ owner: 'ak_someone_else' });
    claimRepository.findOne
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);

    await expect(
      service.requestChainName({
        address: validAddress,
        name: 'myuniquename123',
        challengeNonce: 'a'.repeat(24),
        challengeExpiresAt: Date.now() + 10_000,
        signatureHex: 'b'.repeat(128),
        clientIp,
      }),
    ).rejects.toThrow('This name is already taken on-chain');

    expect(verifySpy).not.toHaveBeenCalled();
  });

  it('does not treat a sponsor-owned on-chain name as this flow when the existing failed claim is for another name', async () => {
    const { service, claimRepository } = getService();
    const verifySpy = jest.spyOn(service as any, 'verifyAndConsumeChallenge');
    jest
      .spyOn(service as any, 'assertSponsorHasFunds')
      .mockResolvedValue(undefined);
    claimRepository.findOne
      .mockResolvedValueOnce({
        address: validAddress,
        name: 'differentfailedname123.chain',
        status: 'failed',
      })
      .mockResolvedValueOnce(null);
    jest
      .spyOn(service as any, 'getNameStateIfPresent')
      .mockResolvedValue({ owner: validAddress });
    jest
      .spyOn(service as any, 'getSponsorAccount')
      .mockReturnValue({ address: validAddress });

    await expect(
      service.requestChainName({
        address: validAddress,
        name: 'myuniquename123',
        challengeNonce: 'a'.repeat(24),
        challengeExpiresAt: Date.now() + 10_000,
        signatureHex: 'b'.repeat(128),
        clientIp,
      }),
    ).rejects.toThrow(BadRequestException);

    expect(verifySpy).not.toHaveBeenCalled();
  });

  it('converts unique constraint races into a conflict error', async () => {
    const { service, claimRepository, lockedClaimRepository } = getService();
    jest
      .spyOn(service as any, 'verifyAndConsumeChallenge')
      .mockResolvedValue(undefined);
    jest
      .spyOn(service as any, 'assertSponsorHasFunds')
      .mockResolvedValue(undefined);
    jest.spyOn(service as any, 'getNameStateIfPresent').mockResolvedValue(null);
    claimRepository.findOne
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);
    lockedClaimRepository.save.mockRejectedValueOnce({
      driverError: { code: '23505' },
    });

    await expect(
      service.requestChainName({
        address: validAddress,
        name: 'myuniquename123',
        challengeNonce: 'a'.repeat(24),
        challengeExpiresAt: Date.now() + 10_000,
        signatureHex: 'b'.repeat(128),
        clientIp,
      }),
    ).rejects.toThrow('This name is already being claimed by another address');
  });

  it('builds a name claim tx using the persisted salt value', async () => {
    const { service } = getService();
    (buildTxAsync as jest.Mock).mockResolvedValue('tx_unsigned');
    (sendTransaction as jest.Mock).mockResolvedValue({ hash: 'th_claim_1' });

    await (service as any).submitClaimTransaction(
      'myuniquename123.chain',
      '123456789',
    );

    expect(buildTxAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        tag: Tag.NameClaimTx,
        name: 'myuniquename123.chain',
        nameSalt: 123456789,
      }),
    );
    expect(sendTransaction).toHaveBeenCalledWith(
      'tx_unsigned',
      expect.objectContaining({
        onAccount: expect.any(Object),
      }),
    );
  });

  it('rejects an invalid persisted salt before building the claim tx', async () => {
    const { service } = getService();

    await expect(
      (service as any).submitClaimTransaction(
        'myuniquename123.chain',
        'not-a-number',
      ),
    ).rejects.toThrow('Invalid persisted name salt');

    expect(buildTxAsync).not.toHaveBeenCalled();
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  it('consumes a matching signature challenge', async () => {
    const { service, dataSource } = getService();
    const challenge = {
      nonce: 'a'.repeat(24),
      address: validAddress,
      expires_at: new Date(Date.now() + 10_000),
      consumed_at: null,
    };
    const challengeRepo = {
      createQueryBuilder: jest.fn().mockReturnValue({
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(challenge),
      }),
      save: jest.fn().mockImplementation(async (value) => value),
    };
    dataSource.transaction.mockImplementation(async (cb) =>
      cb({
        getRepository: jest.fn().mockReturnValue(challengeRepo),
      }),
    );

    await (service as any).verifyAndConsumeChallenge({
      address: validAddress,
      nonce: challenge.nonce,
      expiresAt: challenge.expires_at.getTime(),
      signatureHex: 'b'.repeat(128),
    });

    expect(verifyMessageSignature).toHaveBeenCalled();
    expect(challengeRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        consumed_at: expect.any(Date),
      }),
    );
  });

  it('rejects challenge verification when proof fields are missing', async () => {
    const { service } = getService();

    await expect(
      (service as any).verifyAndConsumeChallenge({
        address: validAddress,
        nonce: '',
        expiresAt: 0,
        signatureHex: '',
      }),
    ).rejects.toThrow('Challenge proof is required');
  });

  it('rejects challenge verification when challenge is not found', async () => {
    const { service, dataSource } = getService();
    const challengeRepo = {
      createQueryBuilder: jest.fn().mockReturnValue({
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(null),
      }),
    };
    dataSource.transaction.mockImplementation(async (cb) =>
      cb({
        getRepository: jest.fn().mockReturnValue(challengeRepo),
      }),
    );

    await expect(
      (service as any).verifyAndConsumeChallenge({
        address: validAddress,
        nonce: 'a'.repeat(24),
        expiresAt: Date.now() + 10_000,
        signatureHex: 'b'.repeat(128),
      }),
    ).rejects.toThrow('Challenge not found');
  });

  it('rejects challenge verification on expiry mismatch', async () => {
    const { service, dataSource } = getService();
    const challenge = {
      nonce: 'a'.repeat(24),
      address: validAddress,
      expires_at: new Date(Date.now() + 20_000),
      consumed_at: null,
    };
    const challengeRepo = {
      createQueryBuilder: jest.fn().mockReturnValue({
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(challenge),
      }),
    };
    dataSource.transaction.mockImplementation(async (cb) =>
      cb({
        getRepository: jest.fn().mockReturnValue(challengeRepo),
      }),
    );

    await expect(
      (service as any).verifyAndConsumeChallenge({
        address: validAddress,
        nonce: challenge.nonce,
        expiresAt: challenge.expires_at.getTime() - 1,
        signatureHex: 'b'.repeat(128),
      }),
    ).rejects.toThrow('Challenge expiry mismatch');
  });

  it('rejects challenge verification on invalid signature', async () => {
    const { service, dataSource } = getService();
    const challenge = {
      nonce: 'a'.repeat(24),
      address: validAddress,
      expires_at: new Date(Date.now() + 10_000),
      consumed_at: null,
    };
    const challengeRepo = {
      createQueryBuilder: jest.fn().mockReturnValue({
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(challenge),
      }),
    };
    dataSource.transaction.mockImplementation(async (cb) =>
      cb({
        getRepository: jest.fn().mockReturnValue(challengeRepo),
      }),
    );
    jest
      .spyOn(profileSignatureUtil, 'verifyAeAddressSignature')
      .mockReturnValue(false);

    await expect(
      (service as any).verifyAndConsumeChallenge({
        address: validAddress,
        nonce: challenge.nonce,
        expiresAt: challenge.expires_at.getTime(),
        signatureHex: 'b'.repeat(128),
      }),
    ).rejects.toThrow('Invalid challenge signature');
  });

  it('marks retry when processing cannot continue because sponsor funds are unavailable', async () => {
    const { service } = getService();
    const markRetrySpy = jest
      .spyOn(service as any, 'markRetry')
      .mockResolvedValue(undefined);
    jest.spyOn(service as any, 'withLockedClaim').mockResolvedValue({
      address: validAddress,
      name: 'myuniquename123.chain',
      status: 'pending',
    });
    jest
      .spyOn(service as any, 'assertSponsorHasFunds')
      .mockRejectedValue(new ServiceUnavailableException('no funds'));

    await (service as any).processClaimInternal(validAddress);

    expect(markRetrySpy).toHaveBeenCalledWith(
      validAddress,
      'Sponsor account has insufficient funds',
    );
  });

  it('resets an expired preclaim back to pending', async () => {
    const { service, claimRepository, aeSdkService } = getService();
    const save = jest.fn().mockResolvedValue(undefined);
    const entry = {
      address: validAddress,
      name: 'myuniquename123.chain',
      status: 'preclaimed',
      salt: '123',
      preclaim_height: 1,
      preclaim_tx_hash: 'th_preclaim',
      error: 'old',
      retry_count: 5,
      next_retry_at: null,
    };
    claimRepository.findOne.mockResolvedValue(entry);
    aeSdkService.sdk.getHeight.mockResolvedValue(1000);
    jest.spyOn(service as any, 'getNameStateIfPresent').mockResolvedValue(null);
    jest
      .spyOn(service as any, 'withLockedClaim')
      .mockImplementation(async (_address, work) =>
        (work as any)({ save } as any, entry),
      );

    await (service as any).stepClaim(validAddress);

    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'pending',
        salt: null,
        preclaim_height: null,
        preclaim_tx_hash: null,
        retry_count: 0,
      }),
    );
  });

  it('waits for the next height before claiming after preclaim', async () => {
    const { service, claimRepository, aeSdkService, profileSpendQueueService } =
      getService();
    const save = jest.fn().mockResolvedValue(undefined);
    const entry = {
      address: validAddress,
      name: 'myuniquename123.chain',
      status: 'preclaimed',
      salt: '123',
      preclaim_height: 100,
      next_retry_at: null,
    };
    claimRepository.findOne.mockResolvedValue(entry);
    aeSdkService.sdk.getHeight.mockResolvedValue(100);
    jest.spyOn(service as any, 'getNameStateIfPresent').mockResolvedValue(null);
    jest
      .spyOn(service as any, 'withLockedClaim')
      .mockImplementation(async (_address, work) =>
        (work as any)({ save } as any, entry),
      );

    await (service as any).stepClaim(validAddress);

    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        next_retry_at: expect.any(Date),
      }),
    );
    expect(profileSpendQueueService.enqueueSpend).not.toHaveBeenCalled();
  });

  it.each(['preclaimed', 'claimed'])(
    'recovers a %s claim and projects its account without submitting another transaction',
    async (status) => {
      const {
        service,
        claimRepository,
        lockedClaimRepository,
        accountRepository,
        profileSpendQueueService,
      } = getService();
      // The sponsor must differ from the new name owner.
      profileSpendQueueService.getRewardAccount.mockReturnValue({
        address: 'ak_sponsor',
      });
      const entry = {
        address: validAddress,
        name: 'myuniquename123.chain',
        status,
        salt: '123',
        next_retry_at: new Date(),
      };
      claimRepository.findOne.mockResolvedValue(entry);
      lockedClaimRepository
        .createQueryBuilder()
        .getOne.mockResolvedValue(entry);
      jest.spyOn(service as any, 'getNameStateIfPresent').mockResolvedValue({
        owner: validAddress,
        pointers: [{ key: 'account_pubkey', id: validAddress }],
      });

      if (status === 'preclaimed')
        await (service as any).stepClaim(validAddress);
      else await (service as any).stepUpdatePointer(validAddress);

      expect(accountRepository.upsert).toHaveBeenCalledWith(
        {
          address: validAddress,
          chain_name: entry.name,
          chain_name_updated_at: expect.any(Date),
          chain_name_checked_at: expect.any(Date),
        },
        { conflictPaths: ['address'] },
      );
      expect(lockedClaimRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'completed', next_retry_at: null }),
      );
      expect(profileSpendQueueService.enqueueSpend).not.toHaveBeenCalled();
    },
  );

  it('does not project or complete a recovered name with a different account pointer', async () => {
    const {
      service,
      claimRepository,
      lockedClaimRepository,
      accountRepository,
      profileSpendQueueService,
    } = getService();
    profileSpendQueueService.getRewardAccount.mockReturnValue({
      address: 'ak_sponsor',
    });
    const entry = {
      address: validAddress,
      name: 'myuniquename123.chain',
      status: 'claimed',
      retry_count: 0,
    };
    claimRepository.findOne.mockResolvedValue(entry);
    lockedClaimRepository.createQueryBuilder().getOne.mockResolvedValue(entry);
    jest.spyOn(service as any, 'getNameStateIfPresent').mockResolvedValue({
      owner: validAddress,
      pointers: [{ key: 'account_pubkey', id: 'ak_other' }],
    });

    await (service as any).stepUpdatePointer(validAddress);

    expect(accountRepository.upsert).not.toHaveBeenCalled();
    expect(entry.status).toBe('claimed');
    expect(entry.retry_count).toBe(1);
    expect(profileSpendQueueService.enqueueSpend).not.toHaveBeenCalled();
  });

  it('marks a claim failed once max retries is reached', async () => {
    const { service } = getService();
    const save = jest.fn().mockResolvedValue(undefined);
    const entry = {
      address: validAddress,
      status: 'pending',
      retry_count: 9,
      next_retry_at: new Date(),
      error: null,
    };
    jest
      .spyOn(service as any, 'withLockedClaim')
      .mockImplementation(async (_address, work) =>
        (work as any)({ save } as any, entry),
      );

    await (service as any).markRetry(validAddress, 'boom');

    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        retry_count: 10,
        error: 'boom',
        next_retry_at: null,
      }),
    );
  });

  describe('processDueClaims', () => {
    it('processes due claims concurrently instead of one at a time', async () => {
      const { service, claimRepository } = getService();
      const dueClaims = Array.from({ length: 8 }, (_, i) => ({
        address: `ak_claim_${i}`,
      }));
      claimRepository.find.mockResolvedValue(dueClaims);

      let active = 0;
      let maxActive = 0;
      const processSpy = jest
        .spyOn(service as any, 'processClaimWithGuard')
        .mockImplementation(async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => setTimeout(resolve, 5));
          active--;
        });

      await service.processDueClaims();

      expect(processSpy).toHaveBeenCalledTimes(8);
      dueClaims.forEach((claim) => {
        expect(processSpy).toHaveBeenCalledWith(claim.address);
      });
      // Bounded concurrency (5), not one sequential await at a time.
      expect(maxActive).toBeGreaterThan(1);
      expect(maxActive).toBeLessThanOrEqual(5);
    });

    it('does not run a second pass while one is already in flight', async () => {
      const { service, claimRepository } = getService();
      claimRepository.find.mockResolvedValue([{ address: 'ak_claim_0' }]);
      let resolveGuard: () => void;
      jest.spyOn(service as any, 'processClaimWithGuard').mockReturnValue(
        new Promise<void>((resolve) => {
          resolveGuard = resolve;
        }),
      );

      const first = service.processDueClaims();
      await service.processDueClaims(); // should return immediately (isCronRunning guard)

      expect(claimRepository.find).toHaveBeenCalledTimes(1);
      resolveGuard!();
      await first;
    });
  });

  describe('on-chain sends', () => {
    const sponsorAddress = 'ak_sponsor';
    const chainName = 'myuniquename123.chain';
    // The SDK's real fee, not the estimator, so a wrong estimate fails the funds tests.
    const nameFee = BigInt(getMinimumNameFee(chainName).toFixed());

    // Stateful claim row and on-chain owner, so a test can run several cron
    // ticks and count what each one sends.
    const setupSends = (initial: Record<string, unknown>) => {
      const ctx = getService();
      const row: any = {
        address: validAddress,
        name: chainName,
        salt: null,
        preclaim_height: null,
        retry_count: 0,
        error: null,
        ...initial,
      };
      const chain: { owner: string | null } = { owner: null };
      const lostWrites: Array<(entry: any) => boolean> = [];

      ctx.claimRepository.findOne.mockImplementation(async () => ({ ...row }));
      ctx.lockedClaimRepository.createQueryBuilder.mockImplementation(() => ({
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockImplementation(async () => ({ ...row })),
      }));
      ctx.lockedClaimRepository.save.mockImplementation(async (entry) => {
        const lost = lostWrites.findIndex((matches) => matches(entry));
        if (lost !== -1) {
          lostWrites.splice(lost, 1);
          throw new Error('db down');
        }
        Object.assign(row, entry);
        return entry;
      });
      ctx.profileSpendQueueService.getRewardAccount.mockReturnValue({
        address: sponsorAddress,
      });
      const wallet = { balance: 100n * 10n ** 18n };
      ctx.aeSdkService.sdk.getBalance.mockImplementation(async () =>
        wallet.balance.toString(),
      );

      const name = {
        preclaim: jest.fn().mockResolvedValue({
          hash: 'th_preclaim',
          nameSalt: 42,
          blockHeight: 99,
        }),
        update: jest.fn().mockResolvedValue({ hash: 'th_update' }),
        transfer: jest.fn().mockImplementation(async () => {
          chain.owner = validAddress;
          return { hash: 'th_transfer' };
        }),
      };
      jest
        .spyOn(ctx.service as any, 'createNameInstance')
        .mockReturnValue(name);
      jest
        .spyOn(ctx.service as any, 'getNameStateIfPresent')
        .mockImplementation(async () =>
          chain.owner
            ? {
                owner: chain.owner,
                pointers: [{ key: 'account_pubkey', id: validAddress }],
              }
            : null,
        );
      (buildTxAsync as jest.Mock).mockReset().mockResolvedValue('tx_claim');
      (sendTransaction as jest.Mock)
        .mockReset()
        .mockImplementation(async () => {
          chain.owner = sponsorAddress;
          return { hash: 'th_claim' };
        });

      return {
        ...ctx,
        row,
        chain,
        name,
        wallet,
        remainingCost: (status: string): bigint =>
          (ctx.service as any).estimateRemainingClaimCost(chainName, status),
        loseWriteWhere: (matches: (entry: any) => boolean) =>
          lostWrites.push(matches),
        tick: () => (ctx.service as any).processClaimInternal(validAddress),
      };
    };
    const preclaimed = {
      status: 'preclaimed',
      salt: '42',
      preclaim_height: 99,
    };

    it.each(['pending', 'preclaimed', 'claimed'])(
      'defers a busy shared sponsor without exhausting %s claims',
      async (status) => {
        const { tick, row, chain, name, profileSpendQueueService } = setupSends(
          { ...preclaimed, status },
        );
        if (status === 'claimed') chain.owner = sponsorAddress;
        profileSpendQueueService.enqueueSpend.mockRejectedValue(
          new SponsorAccountBusyError(),
        );
        for (let n = 0; n < 12; n++) await tick();
        expect(row.status).toBe(status);
        expect(row.retry_count).toBe(0);
        expect(row.next_retry_at.getTime()).toBeGreaterThan(Date.now());
        expect(name.preclaim).not.toHaveBeenCalled();
        expect(name.update).not.toHaveBeenCalled();
        expect(sendTransaction).not.toHaveBeenCalled();
      },
    );

    it('preclaims through the sponsor spend queue and stores the salt', async () => {
      const { tick, row, name, service, profileSpendQueueService } = setupSends(
        { status: 'pending' },
      );

      await tick();

      expect(profileSpendQueueService.enqueueSpend).toHaveBeenCalledWith(
        PROFILE_CHAIN_NAME_PRIVATE_KEY,
        expect.any(Function),
      );
      expect((service as any).createNameInstance).toHaveBeenCalledWith(
        chainName,
      );
      expect(name.preclaim).toHaveBeenCalledTimes(1);
      expect(row).toMatchObject({
        status: 'preclaimed',
        salt: '42',
        preclaim_tx_hash: 'th_preclaim',
        preclaim_height: 99,
        error: null,
      });
    });

    it('claims from the sponsor account with the persisted salt', async () => {
      const { tick, row } = setupSends(preclaimed);

      await tick();

      expect(buildTxAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          tag: Tag.NameClaimTx,
          accountId: sponsorAddress,
          name: chainName,
          nameSalt: 42,
        }),
      );
      expect(sendTransaction).toHaveBeenCalledTimes(1);
      expect(row).toMatchObject({
        status: 'claimed',
        claim_tx_hash: 'th_claim',
        error: null,
      });
    });

    it('points the name at the user before transferring it', async () => {
      const { tick, row, chain, name } = setupSends({ status: 'claimed' });
      chain.owner = sponsorAddress;

      await tick();

      expect(name.update).toHaveBeenCalledWith({
        account_pubkey: validAddress,
      });
      expect(name.transfer).toHaveBeenCalledWith(validAddress);
      expect(name.update.mock.invocationCallOrder[0]).toBeLessThan(
        name.transfer.mock.invocationCallOrder[0],
      );
      expect(row).toMatchObject({
        status: 'completed',
        update_tx_hash: 'th_update',
        transfer_tx_hash: 'th_transfer',
        next_retry_at: null,
      });
    });

    it('sends each transaction once across the full flow', async () => {
      const { tick, row, name } = setupSends({ status: 'pending' });

      await tick();
      await tick();
      await tick();

      expect(row.status).toBe('completed');
      expect(name.preclaim).toHaveBeenCalledTimes(1);
      expect(sendTransaction).toHaveBeenCalledTimes(1);
      expect(name.update).toHaveBeenCalledTimes(1);
      expect(name.transfer).toHaveBeenCalledTimes(1);
    });

    it('does not resend the claim when the claimed write is lost', async () => {
      const { tick, row, loseWriteWhere } = setupSends(preclaimed);
      loseWriteWhere((entry) => entry.status === 'claimed');

      await tick();
      expect(row).toMatchObject({
        status: 'preclaimed',
        retry_count: 1,
        error: 'db down',
      });

      await tick();
      expect(row.status).toBe('claimed');
      expect(sendTransaction).toHaveBeenCalledTimes(1);
    });

    it('does not resend the update or transfer when the completed write is lost', async () => {
      const { tick, row, chain, name, loseWriteWhere } = setupSends({
        status: 'claimed',
      });
      chain.owner = sponsorAddress;
      loseWriteWhere((entry) => entry.status === 'completed');

      await tick();
      expect(row).toMatchObject({ status: 'claimed', error: 'db down' });

      await tick();
      expect(row.status).toBe('completed');
      expect(name.update).toHaveBeenCalledTimes(1);
      expect(name.transfer).toHaveBeenCalledTimes(1);
    });

    // The salt is gone with the write, so the orphaned commitment (one preclaim
    // fee) is the accepted cost.
    it('preclaims again when the preclaimed write is lost', async () => {
      const { tick, row, name, loseWriteWhere } = setupSends({
        status: 'pending',
      });
      loseWriteWhere((entry) => entry.status === 'preclaimed');
      name.preclaim.mockResolvedValueOnce({
        hash: 'th_preclaim_lost',
        nameSalt: 41,
        blockHeight: 99,
      });

      await tick();
      expect(row).toMatchObject({
        status: 'pending',
        salt: null,
        error: 'db down',
      });

      await tick();
      expect(name.preclaim).toHaveBeenCalledTimes(2);
      expect(row).toMatchObject({ status: 'preclaimed', salt: '42' });
      expect(sendTransaction).not.toHaveBeenCalled();
    });

    it('logs instead of throwing when the retry bookkeeping is lost too', async () => {
      const { tick, row, service, loseWriteWhere } = setupSends(preclaimed);
      loseWriteWhere((entry) => entry.status === 'claimed');
      loseWriteWhere((entry) => entry.retry_count === 1);
      const logError = jest
        .spyOn((service as any).logger, 'error')
        .mockImplementation(() => undefined);

      await expect(
        (service as any).processClaimWithGuard(validAddress),
      ).resolves.toBeUndefined();
      expect(logError).toHaveBeenCalled();
      expect(row).toMatchObject({ status: 'preclaimed', retry_count: 0 });

      await tick();
      expect(row.status).toBe('claimed');
      expect(sendTransaction).toHaveBeenCalledTimes(1);
    });

    it('marks a claim that lands after a send timeout as claimed without resending', async () => {
      const { tick, row, chain } = setupSends(preclaimed);
      (sendTransaction as jest.Mock).mockImplementationOnce(async () => {
        chain.owner = sponsorAddress;
        throw new TxTimedOutError(5, 'th_claim');
      });

      await tick();
      expect(row).toMatchObject({ status: 'preclaimed', retry_count: 1 });

      await tick();
      expect(row.status).toBe('claimed');
      expect(sendTransaction).toHaveBeenCalledTimes(1);
    });

    // Only one claim of a name can succeed, so the resend cannot pay twice.
    it('resubmits a timed-out claim that has not landed with the same salt', async () => {
      const { tick, row } = setupSends(preclaimed);
      (sendTransaction as jest.Mock).mockRejectedValueOnce(
        new TxTimedOutError(5, 'th_claim'),
      );

      await tick();
      await tick();

      expect(row.status).toBe('claimed');
      expect(
        (buildTxAsync as jest.Mock).mock.calls.map(([tx]) => tx.nameSalt),
      ).toEqual([42, 42]);
    });

    it('resends the update and transfer when the transfer fails', async () => {
      const { tick, row, chain, name } = setupSends({ status: 'claimed' });
      chain.owner = sponsorAddress;
      name.transfer.mockRejectedValueOnce(new Error('node unavailable'));

      await tick();
      expect(row).toMatchObject({
        status: 'claimed',
        error: 'node unavailable',
      });

      await tick();
      expect(row.status).toBe('completed');
      expect(name.update).toHaveBeenCalledTimes(2);
      expect(name.transfer).toHaveBeenCalledTimes(2);
    });

    it('keeps the claim pending without a salt when the preclaim fails', async () => {
      const { tick, row, name } = setupSends({ status: 'pending' });
      name.preclaim.mockRejectedValueOnce(new Error('node unavailable'));

      await tick();

      expect(row).toMatchObject({
        status: 'pending',
        salt: null,
        retry_count: 1,
        error: 'node unavailable',
      });
    });

    it.each([
      { status: 'pending', movedTo: 'preclaimed', fields: {}, owner: null },
      {
        status: 'preclaimed',
        movedTo: 'claimed',
        fields: preclaimed,
        owner: null,
      },
      {
        status: 'claimed',
        movedTo: 'completed',
        fields: {},
        owner: sponsorAddress,
      },
    ])(
      'does not send when a $status claim moves on while queued',
      async ({ status, movedTo, fields, owner }) => {
        const { tick, row, chain, name, profileSpendQueueService } = setupSends(
          { ...fields, status },
        );
        chain.owner = owner;
        profileSpendQueueService.enqueueSpend.mockImplementationOnce(
          async (_key, work) => {
            row.status = movedTo;
            return work();
          },
        );

        await tick();

        expect(name.preclaim).not.toHaveBeenCalled();
        expect(sendTransaction).not.toHaveBeenCalled();
        expect(name.update).not.toHaveBeenCalled();
        expect(name.transfer).not.toHaveBeenCalled();
        expect(row.status).toBe(movedTo);
      },
    );

    it('does not update or transfer a name owned by an unexpected address', async () => {
      const { tick, row, chain, name } = setupSends({ status: 'claimed' });
      chain.owner = 'ak_stranger';

      await tick();

      expect(name.update).not.toHaveBeenCalled();
      expect(name.transfer).not.toHaveBeenCalled();
      expect(row).toMatchObject({
        status: 'claimed',
        retry_count: 1,
        error: `Chain name ${chainName} is owned by an unexpected address`,
      });
    });

    it('completes without claiming when the user already owns the name', async () => {
      const { tick, row, chain } = setupSends(preclaimed);
      chain.owner = validAddress;

      await tick();

      expect(row.status).toBe('completed');
      expect(sendTransaction).not.toHaveBeenCalled();
    });

    it('finishes a claim whose name fee drops the wallet below a whole claim', async () => {
      const { tick, row, chain, wallet, remainingCost } = setupSends({
        status: 'pending',
      });
      wallet.balance = remainingCost('pending');
      (sendTransaction as jest.Mock).mockImplementationOnce(async () => {
        wallet.balance -= nameFee;
        chain.owner = sponsorAddress;
        return { hash: 'th_claim' };
      });

      await tick();
      await tick();
      await tick();

      expect(row).toMatchObject({ status: 'completed', error: null });
    });

    it.each([
      { status: 'pending', next: 'preclaimed', fields: {}, owner: null },
      {
        status: 'preclaimed',
        next: 'claimed',
        fields: preclaimed,
        owner: null,
      },
      {
        status: 'claimed',
        next: 'completed',
        fields: {},
        owner: sponsorAddress,
      },
    ])(
      'holds a $status claim until the wallet covers the steps left',
      async ({ status, next, fields, owner }) => {
        const { tick, row, chain, name, wallet, remainingCost } = setupSends({
          ...fields,
          status,
        });
        chain.owner = owner;
        wallet.balance = remainingCost(status) - 1n;

        await tick();
        expect(row).toMatchObject({
          status,
          error: 'Sponsor account has insufficient funds',
        });
        expect(name.preclaim).not.toHaveBeenCalled();
        expect(sendTransaction).not.toHaveBeenCalled();
        expect(name.update).not.toHaveBeenCalled();

        wallet.balance = remainingCost(status);
        await tick();
        expect(row.status).toBe(next);
      },
    );

    it.each([
      {
        status: 'preclaimed',
        fields: preclaimed,
        owner: sponsorAddress,
        next: 'claimed',
      },
      { status: 'claimed', fields: {}, owner: validAddress, next: 'completed' },
    ])(
      'syncs a $status claim that already landed even with an empty wallet',
      async ({ status, fields, owner, next }) => {
        const { tick, row, chain, name, wallet } = setupSends({
          ...fields,
          status,
        });
        chain.owner = owner;
        wallet.balance = 0n;

        await tick();

        expect(row).toMatchObject({ status: next, error: null });
        expect(sendTransaction).not.toHaveBeenCalled();
        expect(name.update).not.toHaveBeenCalled();
        expect(name.transfer).not.toHaveBeenCalled();
      },
    );

    it('still requires the cost of a whole claim to start one', async () => {
      const { service, aeSdkService } = getService();
      aeSdkService.sdk.getBalance.mockResolvedValue(nameFee.toString());

      await expect(
        service.requestChainName({
          address: validAddress,
          name: 'myuniquename123',
          challengeNonce: 'a'.repeat(24),
          challengeExpiresAt: Date.now() + 10_000,
          signatureHex: 'b'.repeat(128),
          clientIp,
        }),
      ).rejects.toThrow('insufficient sponsor funds');
    });
  });

  describe('abuse limits', () => {
    const constants = jest.requireMock('../profile.constants');
    const defaults = { ...constants };
    const nameFee = BigInt(
      getMinimumNameFee('myuniquename123.chain').toFixed(),
    );
    const aettos = (ae: number) => BigInt(ae * 1e6) * 10n ** 12n;

    afterEach(() => Object.assign(constants, defaults));

    // A new wallet asking for a free name, with a valid proof and a free name.
    const setupClaims = () => {
      const ctx = getService();
      const consume = jest
        .spyOn(ctx.service as any, 'verifyAndConsumeChallenge')
        .mockResolvedValue(undefined);
      jest
        .spyOn(ctx.service as any, 'processClaimWithGuard')
        .mockResolvedValue(undefined);
      jest
        .spyOn(ctx.service as any, 'getNameStateIfPresent')
        .mockResolvedValue(null);
      const claim = (address: string, ip = clientIp) =>
        ctx.service.requestChainName({
          address,
          name: 'myuniquename123',
          challengeNonce: 'a'.repeat(24),
          challengeExpiresAt: Date.now() + 10_000,
          signatureHex: 'b'.repeat(128),
          clientIp: ip,
        });
      const sponsorship = (ip = clientIp) =>
        ctx.service.checkNameSponsorship('myuniquename123', ip);
      return { ...ctx, consume, claim, sponsorship };
    };

    it('refuses a wallet past the per-IP limit and offers a paid claim instead', async () => {
      const { claim, sponsorship } = setupClaims();
      await claim('ak_first');
      await claim('ak_second');

      const refusal = await claim('ak_third').catch((error) => error);

      expect(refusal).toBeInstanceOf(HttpException);
      expect(refusal.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      // The web app shows its "temporarily unavailable" text for this phrase.
      expect(refusal.message).toContain('temporarily unavailable');
      expect(await sponsorship()).toMatchObject({
        sponsorable: false,
        reason: 'Sponsored name limit reached for this network',
      });
      await expect(claim('ak_third', '198.51.100.1')).resolves.toMatchObject({
        status: 'ok',
      });
      expect((await sponsorship('198.51.100.1')).sponsorable).toBe(true);
    });

    it('lets a wallet retry its failed claim when its IP is at the limit', async () => {
      const { claim, claimRepository } = setupClaims();
      await claim('ak_first');
      await claim('ak_second');
      claimRepository.findOne.mockImplementation(async ({ where }) =>
        where.address === 'ak_first'
          ? {
              address: 'ak_first',
              name: 'other-name-12345.chain',
              status: 'failed',
            }
          : null,
      );

      await expect(claim('ak_first')).resolves.toMatchObject({ status: 'ok' });
    });

    it('frees the slot of a claim that is refused', async () => {
      const { claim, consume } = setupClaims();
      await claim('ak_first');
      consume.mockRejectedValueOnce(
        new BadRequestException('Invalid challenge signature'),
      );
      await expect(claim('ak_second')).rejects.toThrow(
        'Invalid challenge signature',
      );

      await expect(claim('ak_third')).resolves.toMatchObject({ status: 'ok' });
    });

    it('keeps the slot of a claim whose overlapping request fails', async () => {
      const { claim, consume } = setupClaims();
      await claim('ak_first');
      consume.mockRejectedValueOnce(
        new BadRequestException('Challenge not found'),
      );

      const [failed, accepted] = await Promise.allSettled([
        claim('ak_second'),
        claim('ak_second'),
      ]);

      expect(failed.status).toBe('rejected');
      expect(accepted).toMatchObject({
        status: 'fulfilled',
        value: { status: 'ok' },
      });
      await expect(claim('ak_third')).rejects.toThrow(
        'temporarily unavailable for this network',
      );
    });

    it('still resumes a claim in progress when its IP is at the limit', async () => {
      const { claim, claimRepository } = setupClaims();
      await claim('ak_first');
      await claim('ak_second');
      claimRepository.findOne.mockResolvedValueOnce({
        address: 'ak_third',
        name: 'myuniquename123.chain',
        status: 'preclaimed',
      });

      await expect(claim('ak_third')).resolves.toMatchObject({
        status: 'preclaimed',
      });
    });

    it('refuses new claims while paused but lets started ones resume', async () => {
      const { claim, consume, sponsorship, claimRepository, aeSdkService } =
        setupClaims();
      constants.PROFILE_CHAIN_NAME_SPONSOR_PAUSED = true;

      await expect(claim('ak_first')).rejects.toThrow(
        'Chain name claiming is temporarily unavailable',
      );
      expect(consume).not.toHaveBeenCalled();
      expect(await sponsorship()).toMatchObject({
        sponsorable: false,
        sponsor_configured: true,
        reason: 'Chain name sponsoring is paused',
      });
      expect(aeSdkService.sdk.getBalance).not.toHaveBeenCalled();

      claimRepository.findOne.mockResolvedValueOnce({
        address: 'ak_second',
        name: 'myuniquename123.chain',
        status: 'pending',
      });
      await expect(claim('ak_second')).resolves.toMatchObject({
        status: 'pending',
      });

      constants.PROFILE_CHAIN_NAME_SPONSOR_PAUSED = false;
      await expect(claim('ak_first')).resolves.toMatchObject({ status: 'ok' });
    });

    it('accepts a claim only if the claims in flight can still be paid', async () => {
      const { claim, sponsorship, claimRepository, aeSdkService, consume } =
        setupClaims();
      claimRepository.find.mockResolvedValue([
        { name: 'in-flight-name1.chain', status: 'pending' },
      ]);
      // Covers one whole claim but not two.
      aeSdkService.sdk.getBalance.mockResolvedValue((2n * nameFee).toString());

      await expect(claim('ak_first')).rejects.toThrow(
        'insufficient sponsor funds',
      );
      expect(consume).not.toHaveBeenCalled();
      const check = await sponsorship();
      expect(check.sponsorable).toBe(false);
      expect(BigInt(check.required_balance_aettos)).toBeGreaterThan(
        2n * nameFee,
      );

      aeSdkService.sdk.getBalance.mockResolvedValue(
        (2n * nameFee + aettos(0.01)).toString(),
      );
      await expect(claim('ak_first')).resolves.toMatchObject({ status: 'ok' });
      expect((await sponsorship()).sponsorable).toBe(true);
    });

    it('reserves only the steps a claim in flight has left', async () => {
      const { claim, claimRepository, aeSdkService } = setupClaims();
      claimRepository.find.mockResolvedValue([
        { name: 'in-flight-name1.chain', status: 'claimed' },
      ]);
      aeSdkService.sdk.getBalance.mockResolvedValue(
        (nameFee + aettos(0.01)).toString(),
      );

      await expect(claim('ak_first')).resolves.toMatchObject({ status: 'ok' });
    });

    it('lets a claim in flight pay its next step whatever else is in flight', async () => {
      const { service, aeSdkService, claimRepository, lockedClaimRepository } =
        getService();
      const row = {
        address: validAddress,
        name: 'myuniquename123.chain',
        status: 'pending',
      };
      lockedClaimRepository.createQueryBuilder.mockReturnValue({
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue({ ...row }),
      });
      claimRepository.findOne.mockResolvedValue({ ...row });
      claimRepository.find.mockResolvedValue(
        ['one', 'two', 'three'].map((n) => ({
          name: `in-flight-${n}-name.chain`,
          status: 'pending',
        })),
      );
      // Exactly one claim, so any reservation would bounce the preclaim.
      aeSdkService.sdk.getBalance.mockResolvedValue(
        (service as any).estimateTotalClaimCost(row.name).toString(),
      );
      const preclaim = jest
        .fn()
        .mockResolvedValue({ hash: 'th_p', nameSalt: 1, blockHeight: 99 });
      jest
        .spyOn(service as any, 'createNameInstance')
        .mockReturnValue({ preclaim });

      await (service as any).processClaimInternal(validAddress);

      expect(preclaim).toHaveBeenCalledTimes(1);
    });

    it('estimates the same cost for every label of one length', () => {
      const { service } = getService();
      const compute = jest.spyOn(service as any, 'computeRemainingClaimCost');
      const estimate = (name: string, status: string) =>
        (service as any).estimateRemainingClaimCost(name, status);

      for (const status of ['pending', 'preclaimed', 'claimed']) {
        for (const [a, b] of [
          ['aaaaaaaaaaaaa.chain', 'zz-9-zz-9-zz9.chain'],
          ['myuniquename123.chain', '000000000000000.chain'],
        ]) {
          expect((service as any).computeRemainingClaimCost(b, status)).toBe(
            (service as any).computeRemainingClaimCost(a, status),
          );
          compute.mockClear();
          expect(estimate(a, status)).toBe(estimate(b, status));
          expect(compute).toHaveBeenCalledTimes(1);
        }
      }
    });

    it('logs one error per hour once daily claims reach the alert level', async () => {
      const { service, claim, claimRepository } = setupClaims();
      const error = jest
        .spyOn((service as any).logger, 'error')
        .mockImplementation(() => undefined);
      claimRepository.count.mockResolvedValue(19);

      await claim('ak_first');
      expect(error).not.toHaveBeenCalled();

      claimRepository.count.mockResolvedValue(20);
      await claim('ak_second');
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0][0]).toContain(
        'PROFILE_CHAIN_NAME_SPONSOR_PAUSED',
      );

      await claim('ak_third', '198.51.100.1');
      expect(error).toHaveBeenCalledTimes(1);

      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 60 * 60 * 1000 + 1);
      await claim('ak_fourth', '198.51.100.1');
      expect(error).toHaveBeenCalledTimes(2);
    });

    it('starts the claim even when the alert count fails', async () => {
      const { service, claim, claimRepository } = setupClaims();
      jest
        .spyOn((service as any).logger, 'error')
        .mockImplementation(() => undefined);
      claimRepository.count.mockRejectedValue(new Error('db down'));

      await expect(claim('ak_first')).resolves.toMatchObject({ status: 'ok' });
    });
  });
});

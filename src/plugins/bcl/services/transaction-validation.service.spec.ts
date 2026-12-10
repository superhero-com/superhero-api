import BigNumber from 'bignumber.js';
import { BCL_FUNCTIONS } from '@/configs';
import { TransactionValidationService } from './transaction-validation.service';

describe('TransactionValidationService', () => {
  let service: TransactionValidationService;
  let createQueryBuilder: jest.Mock;
  let tokenRepository: { exists: jest.Mock };
  let communityFactoryService: { getCurrentFactory: jest.Mock };

  beforeEach(() => {
    createQueryBuilder = jest.fn();
    tokenRepository = {
      exists: jest.fn(),
    };
    communityFactoryService = {
      getCurrentFactory: jest.fn(),
    };
    service = new TransactionValidationService(
      {
        createQueryBuilder,
      } as any,
      tokenRepository as any,
      communityFactoryService as any,
    );
  });

  it('allows reprocessing previously broken buy transactions', async () => {
    const getOne = jest.fn().mockResolvedValue({
      tx_hash: 'th_broken',
      tx_type: BCL_FUNCTIONS.buy,
      verified: false,
      volume: new BigNumber(0),
      amount: { ae: '0' },
      unit_price: { ae: 'NaN' },
      previous_buy_price: { ae: 'NaN' },
      buy_price: { ae: 'NaN' },
      market_cap: { ae: 'NaN' },
    });

    createQueryBuilder.mockReturnValue({
      where: jest.fn().mockReturnThis(),
      getOne,
    });
    tokenRepository.exists.mockResolvedValueOnce(true);

    await expect(
      service.validateTransaction({
        hash: 'th_broken',
        function: BCL_FUNCTIONS.buy,
        contract_id: 'ct_sale',
        raw: { return_type: 'ok' },
      } as any),
    ).resolves.toEqual({
      isValid: true,
      saleAddress: 'ct_sale',
    });
    expect(tokenRepository.exists).toHaveBeenCalledWith({
      where: { sale_address: 'ct_sale' },
    });
  });

  it('skips already-processed healthy transactions', async () => {
    const getOne = jest.fn().mockResolvedValue({
      tx_hash: 'th_healthy',
      tx_type: BCL_FUNCTIONS.buy,
      verified: false,
      volume: new BigNumber(10),
      amount: { ae: '1' },
      unit_price: { ae: '0.1' },
      previous_buy_price: { ae: '0.09' },
      buy_price: { ae: '0.1' },
      market_cap: { ae: '100' },
    });

    createQueryBuilder.mockReturnValue({
      where: jest.fn().mockReturnThis(),
      getOne,
    });

    await expect(
      service.validateTransaction({
        hash: 'th_healthy',
        function: BCL_FUNCTIONS.buy,
        contract_id: 'ct_sale',
        raw: { return_type: 'ok' },
      } as any),
    ).resolves.toEqual({
      isValid: false,
      saleAddress: null,
    });
    expect(tokenRepository.exists).not.toHaveBeenCalled();
  });

  it('skips transactions whose return type is not ok', async () => {
    const getOne = jest.fn().mockResolvedValue(null);

    createQueryBuilder.mockReturnValue({
      where: jest.fn().mockReturnThis(),
      getOne,
    });

    await expect(
      service.validateTransaction({
        hash: 'th_revert',
        function: BCL_FUNCTIONS.sell,
        contract_id: 'ct_sale',
        raw: { return_type: 'revert' },
      } as any),
    ).resolves.toEqual({
      isValid: false,
      saleAddress: null,
    });

    await expect(
      service.validateTransaction({
        hash: 'th_error',
        function: BCL_FUNCTIONS.sell,
        contract_id: 'ct_sale',
        raw: { returnType: 'error' },
      } as any),
    ).resolves.toEqual({
      isValid: false,
      saleAddress: null,
    });
    expect(tokenRepository.exists).not.toHaveBeenCalled();
  });

  describe('create_community', () => {
    const createCall = (contractId: string) =>
      ({
        hash: 'th_create',
        function: BCL_FUNCTIONS.create_community,
        contract_id: contractId,
        raw: {
          return_type: 'ok',
          return: { value: [{ value: 'ct_dao' }, { value: 'ct_real_sale' }] },
        },
      }) as any;

    beforeEach(() => {
      createQueryBuilder.mockReturnValue({
        where: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(null),
      });
      communityFactoryService.getCurrentFactory.mockResolvedValue({
        address: 'ct_factory',
      });
    });

    it('accepts a call on the current factory', async () => {
      await expect(
        service.validateTransaction(createCall('ct_factory')),
      ).resolves.toEqual({ isValid: true, saleAddress: 'ct_real_sale' });
    });

    it('rejects a call on any other contract, whatever sale it returns', async () => {
      await expect(
        service.validateTransaction(createCall('ct_attacker')),
      ).resolves.toEqual({ isValid: false, saleAddress: null });
    });
  });
});

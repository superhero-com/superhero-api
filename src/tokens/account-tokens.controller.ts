import { CommunityFactoryService } from '@/ae/community-factory.service';
import {
  BadRequestException,
  Controller,
  DefaultValuePipe,
  Get,
  Param,
  ParseIntPipe,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiParam, ApiQuery, ApiTags } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Pagination, paginate } from 'nestjs-typeorm-paginate';
import { Repository } from 'typeorm';
import { ApiOkResponsePaginated } from '../utils/api-type';
import { TokenHolderDto } from './dto/token-holder.dto';
import { TokenHolder } from './entities/token-holders.entity';
import { Token } from './entities/token.entity';
import { loadTokenRanks, visibleTokenRank } from './utils/token-rank.util';
import {
  AeAccountAddressPipe,
  OptionalAeAccountAddressPipe,
  OptionalAeContractAddressPipe,
} from '@/common/validation/request-validation';

const ALLOWED_ORDER_BY = new Set(['balance']);
const ALLOWED_ORDER_DIRECTIONS = new Set(['ASC', 'DESC']);

@Controller('accounts')
@ApiTags('Account Tokens')
export class AccountTokensController {
  constructor(
    @InjectRepository(TokenHolder)
    private readonly tokenHolderRepository: Repository<TokenHolder>,
    @InjectRepository(Token)
    private readonly tokenRepository: Repository<Token>,
    private readonly communityFactoryService: CommunityFactoryService,
  ) {
    //
  }
  @ApiParam({
    name: 'address',
    type: 'string',
    description: 'Account Address',
  })
  @ApiQuery({ name: 'search', type: 'string', required: false })
  @ApiQuery({ name: 'factory_address', type: 'string', required: false })
  @ApiQuery({ name: 'creator_address', type: 'string', required: false })
  @ApiQuery({ name: 'owner_address', type: 'string', required: false })
  @ApiQuery({ name: 'page', type: 'number', required: false })
  @ApiQuery({ name: 'limit', type: 'number', required: false })
  @ApiQuery({
    name: 'order_by',
    enum: ['balance'],
    required: false,
  })
  @ApiQuery({ name: 'order_direction', enum: ['ASC', 'DESC'], required: false })
  @ApiOperation({ operationId: 'listTokenHolders' })
  @ApiOkResponsePaginated(TokenHolderDto)
  @Get(':address/tokens')
  async listAccountTokens(
    @Param('address', AeAccountAddressPipe) address: string,
    @Query('search') search = undefined,
    @Query('factory_address', OptionalAeContractAddressPipe)
    factory_address = undefined,
    @Query('creator_address', OptionalAeAccountAddressPipe)
    creator_address = undefined,
    @Query('owner_address', OptionalAeAccountAddressPipe)
    owner_address = undefined,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page = 1,
    @Query('limit', new DefaultValuePipe(100), ParseIntPipe) limit = 100,
    @Query('order_by') orderBy: string = 'balance',
    @Query('order_direction') orderDirection: 'ASC' | 'DESC' = 'DESC',
  ): Promise<Pagination<TokenHolder>> {
    if (page < 1) {
      throw new BadRequestException('Page must be greater than or equal to 1');
    }
    if (limit < 1 || limit > 100) {
      throw new BadRequestException('Limit must be between 1 and 100');
    }
    if (!ALLOWED_ORDER_BY.has(orderBy)) {
      throw new BadRequestException(`Invalid order_by value: ${orderBy}`);
    }
    if (!ALLOWED_ORDER_DIRECTIONS.has(orderDirection)) {
      throw new BadRequestException(
        `Invalid order_direction value: ${orderDirection}`,
      );
    }
    // when it's creator_address or owner_address, we should fetch all tokens based no matter if the balance is 0 or not
    if (creator_address || owner_address) {
      const queryBuilder = this.tokenRepository.createQueryBuilder('token');
      if (creator_address) {
        queryBuilder.where('token.creator_address = :address', {
          address: address,
        });
      }
      if (owner_address) {
        queryBuilder.orWhere('token.owner_address = :address', {
          address: address,
        });
      }
      const tokensQueryResult = await paginate<Token>(queryBuilder, {
        page,
        limit,
      });
      const tokenAddresses = tokensQueryResult.items
        .map((t) => t.address)
        .filter((addr): addr is string => addr !== undefined);

      const holdings = tokenAddresses.length
        ? await this.tokenHolderRepository
            .createQueryBuilder('token_holder')
            .select(['token_holder.aex9_address', 'token_holder.balance'])
            .where('token_holder.address = :address', {
              address: owner_address || creator_address,
            })
            .andWhere('token_holder.aex9_address IN (:...tokenAddresses)', {
              tokenAddresses,
            })
            .getMany()
        : [];
      const balances = new Map(
        holdings.map((holding) => [holding.aex9_address, holding.balance]),
      );
      const ranks = await loadTokenRanks(
        this.tokenRepository.manager,
        tokensQueryResult.items.map((token) => token.sale_address),
      );
      return {
        ...tokensQueryResult,
        items: tokensQueryResult.items?.map((token) => ({
          token: {
            ...token,
            rank: visibleTokenRank({
              rank: ranks.get(token.sale_address),
              unlisted: token.unlisted,
            }),
          },
          address: owner_address || creator_address,
          balance: balances.get(token.address) || '0',
        })),
      } as any;
    }
    const queryBuilder =
      this.tokenHolderRepository.createQueryBuilder('token_holder');

    queryBuilder.where('token_holder.address = :address', {
      address: address,
    });
    queryBuilder.orderBy(`token_holder.${orderBy}`, orderDirection);
    queryBuilder.leftJoinAndMapOne(
      'token_holder.token',
      Token,
      'token',
      'token.address = token_holder.aex9_address',
    );

    if (factory_address) {
      queryBuilder.andWhere('token.factory_address = :factory_address', {
        factory_address,
      });
    } else {
      const factory = await this.communityFactoryService.getCurrentFactory();
      queryBuilder.andWhere('token.factory_address = :factory_address', {
        factory_address: factory.address,
      });
    }

    queryBuilder.andWhere('token_holder.balance > 0');

    if (search) {
      queryBuilder.andWhere('token.name ILIKE :search', {
        search: `%${search}%`,
      });
    }

    const tokenHolders = await paginate(queryBuilder, { page, limit });
    // The factory filter leaves only holdings that have a token.
    const tokens = tokenHolders.items.map(
      (holder) => (holder as TokenHolder & { token: Token }).token,
    );

    const ranks = await loadTokenRanks(
      this.tokenRepository.manager,
      tokens.map((token) => token.sale_address),
    );
    for (const token of tokens) {
      (token as Token & { rank?: number }).rank = visibleTokenRank({
        rank: ranks.get(token.sale_address),
        unlisted: token.unlisted,
      });
    }

    return tokenHolders;
  }
}

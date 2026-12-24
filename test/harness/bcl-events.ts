import { Contract, hash } from '@aeternity/aepp-sdk';
import BigNumber from 'bignumber.js';
import FACTORY_ACI from '@/plugins/bcl/contract/aci/CommunityFactory.aci.json';

export const BCL_FACTORY_ADDRESS =
  'ct_25cqTw85wkF5cbcozmHHUCuybnfH9WaRZXSgEcNNXG9LsCJWTN';
// The contracts of a real mainnet sale: bonding curve, its AEX9 token and the
// protocol token.
const SALE = 'ct_2PSxfHMJPu7nC96MFvTxNcvL8VUHUNrwmVHbhUSZEd2fHDQnaC';
const TOKEN = 'ct_2b8TF9TUEdqx2nV835oy8dprG2KbYpzZHcEEbdNnFJ4AVd1Foz';
export const PROTOCOL_TOKEN =
  'ct_dsa6octVEHPcm7wRszK6VAjPp1FTqMWa7sBFdxQ9jBT35j6VW';
const HOLDER = '1';

/** The factory contract with its real ABI, decoding events without a node. */
export const loadFactoryContract = () =>
  Contract.initialize({
    aci: FACTORY_ACI as any,
    address: BCL_FACTORY_ADDRESS,
    validateBytecode: false,
    onNode: { getContract: async () => ({ active: true }) } as any,
  });

/**
 * The whole log of a mainnet buy, as the middleware returned it:
 * th_StT3hxQqy9rZ95mF8gHF6AR2jb8wPSeacGUhxNjR3gQnE7Ezd.
 */
export const MAINNET_BUY_LOG = [
  {
    address: SALE,
    data: 'cb_Xfbg4g==',
    topics: [
      '103347481884921461187458933603797704361973189016747204637339841427224784760666',
      '2547054049927760635758',
      '12671910696158013113',
      '13166240847953000000000000',
    ],
  },
  {
    address: SALE,
    data: 'cb_Xfbg4g==',
    topics: [
      '3577134775049335318224940963029268892731434609492265317583808375263764302639',
      '141527277303427',
      '287210567725881',
    ],
  },
  {
    address: PROTOCOL_TOKEN,
    data: 'cb_Xfbg4g==',
    topics: [
      '97248968993606906149864095761415446114204891017168990930824289305879066770211',
      '62274273514407866581359016496471110071600747740718449802569890059679298943010',
      '2547054049927760635758000',
    ],
  },
  {
    address: TOKEN,
    data: 'cb_Xfbg4g==',
    topics: [
      '97248968993606906149864095761415446114204891017168990930824289305879066770211',
      '62274273514407866581359016496471110071600747740718449802569890059679298943010',
      '11962663847953000000000000',
    ],
  },
  // RecordSaleTransaction, from the affiliation contract.
  {
    address: 'ct_2GG42rs2FDPTXuUCWHMn98bu5Ab6mgNxY7KdGAKUNsrLqutNxZ',
    data: 'cb_Xfbg4g==',
    topics: [
      '77117783428530384567038756067996288780218798482299224958129404253908571047664',
      '62274273514407866581359016496471110071600747740718449802569890059679298943010',
      '2534382139231602622645',
    ],
  },
];

const aetto = (value: string) => new BigNumber(value).shiftedBy(18).toFixed();

// Topics are decimal strings, as the middleware serialises them.
const event = (address: string, name: string, ...args: string[]) => ({
  address,
  data: 'cb_Xfbg4g==',
  topics: [BigInt(`0x${Buffer.from(hash(name)).toString('hex')}`), ...args].map(
    String,
  ),
});

/**
 * A synthetic log of a buy, or of a create_community with an initial buy: only
 * the events the API reads, in mainnet order. `supply` is what existed before
 * it; amounts are in AE and whole tokens.
 */
export const buyLog = (trade: {
  amount: string;
  volume: string;
  supply: string;
  reward: string;
  price: [before: string, after: string];
}) => [
  event(SALE, 'Buy', aetto(trade.amount), '0', aetto(trade.supply)),
  event(SALE, 'PriceChange', ...trade.price.map(aetto)),
  event(PROTOCOL_TOKEN, 'Mint', HOLDER, aetto(trade.reward)),
  event(TOKEN, 'Mint', HOLDER, aetto(trade.volume)),
];

/** A synthetic log of a sell, like `buyLog`. */
export const sellLog = (trade: {
  amount: string;
  volume: string;
  supply: string;
  price: [before: string, after: string];
}) => [
  event(SALE, 'Sell', aetto(trade.amount), aetto(trade.supply)),
  event(SALE, 'PriceChange', ...trade.price.map(aetto)),
  event(TOKEN, 'Burn', HOLDER, aetto(trade.volume)),
];

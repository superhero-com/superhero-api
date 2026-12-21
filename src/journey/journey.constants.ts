/**
 * Shared contract for the anonymous user-journey analytics.
 *
 * The web app sends `{ v: 1, a: <uuid v4>, e: [{ n, p, t }] }` to
 * `POST /api/analytics/journey/events`. Everything here is the server side of
 * that contract: the closed list of event names, the funnels built from them,
 * and the limits the ingest enforces. The web app exports the same event list;
 * a name that is not in it is dropped on the floor.
 */

/** Closed allowlist. Anything else in a payload is dropped. */
export const JOURNEY_EVENTS = [
  // Page
  'page_view',
  // What happened on a page before the visitor left it: engaged (10 s
  // visible, a scroll past half the page, or a tap on a control; once per page
  // view), a link to another site, a page of the app opened in a new tab.
  'page_engaged',
  'outbound_click',
  'new_tab_open',
  // Profile / onboarding flow
  'profile_view',
  'profile_edit_open',
  'claim_account_open',
  'claim_account_done',
  'x_connect_start',
  'x_connected',
  'post_created',
  'token_created',
  // Wallet
  'wallet_connect_open',
  'wallet_connected',
  'wallet_created',
  // Trade / DeFi
  'token_view',
  // Token page: a tab opened, the buy form opened, the Earn AE card, Share.
  'token_tab_feed',
  'token_tab_trade',
  'token_tab_info',
  'token_tab_transactions',
  'token_tab_holders',
  'token_buy_open',
  'earn_ae_card_click',
  'token_share_click',
  'token_buy_done',
  'token_sell_done',
  'swap_done',
  'liquidity_added',
  // Social
  'post_open',
  'post_reply_open',
  'tip_open',
  'tip_sent',
  'reply_created',
  // Chat / governance
  'chat_message_sent',
  'dao_vote_open',
  'governance_vote_done',
] as const;

export type JourneyEventName = (typeof JOURNEY_EVENTS)[number];

export const JOURNEY_EVENT_SET: ReadonlySet<string> = new Set(JOURNEY_EVENTS);

/**
 * Sent by the app with every view of certain pages, so they say nothing about
 * what the visitor did there. Left out of the per-page actions.
 */
export const PAGE_VIEW_EVENTS: JourneyEventName[] = [
  'page_view',
  'profile_view',
  'token_view',
];

/**
 * One funnel step. `event` is the step's event; with `anyOf`, any of those
 * events completes the step (for steps with more than one way in).
 */
export type JourneyFunnelStep = {
  label: string;
  event: JourneyEventName;
  anyOf?: JourneyEventName[];
};

/** Every event that completes a step. */
export function stepEvents(step: JourneyFunnelStep): JourneyEventName[] {
  return step.anyOf?.length ? step.anyOf : [step.event];
}
export type JourneyFunnel = {
  id: string;
  label: string;
  steps: JourneyFunnelStep[];
};

/** Server-defined funnels. The first one is the dashboard default. */
export const JOURNEY_FUNNELS: JourneyFunnel[] = [
  {
    id: 'onboarding',
    label: 'Profile onboarding',
    steps: [
      { label: 'Profile page', event: 'profile_view' },
      { label: 'Clicked Edit', event: 'profile_edit_open' },
      { label: 'Claim Superhero account', event: 'claim_account_open' },
      { label: 'Connect X', event: 'x_connect_start' },
    ],
  },
  {
    // The journey id lives in memory per page load, so the X sign-in redirect
    // starts a new id. The steps after X sign-in are their own funnel.
    id: 'after-x',
    label: 'After X connected',
    steps: [
      { label: 'X connected', event: 'x_connected' },
      { label: 'Posted', event: 'post_created' },
      { label: 'Created a token', event: 'token_created' },
    ],
  },
  {
    // With no wallet detected, connecting leaves for the wallet app and comes
    // back on a new id, so it shows as lost. Extension connects stay whole.
    id: 'wallet',
    label: 'Wallet connect',
    steps: [
      { label: 'Any page', event: 'page_view' },
      { label: 'Open connect wallet', event: 'wallet_connect_open' },
      { label: 'Wallet connected', event: 'wallet_connected' },
      { label: 'Posted', event: 'post_created' },
    ],
  },
  {
    id: 'trade',
    label: 'Token trading',
    steps: [
      { label: 'Token page', event: 'token_view' },
      { label: 'Bought', event: 'token_buy_done' },
      { label: 'Sold', event: 'token_sell_done' },
    ],
  },
  {
    // Desktop shows the buy form beside the page, mobile behind the Trade
    // tab: opening either one is the middle step.
    id: 'token-page',
    label: 'Token page',
    steps: [
      { label: 'Token page', event: 'token_view' },
      {
        label: 'Opened Trade or Buy',
        event: 'token_buy_open',
        anyOf: ['token_tab_trade', 'token_buy_open'],
      },
      { label: 'Bought', event: 'token_buy_done' },
    ],
  },
  {
    id: 'create',
    label: 'Token creation',
    steps: [
      { label: 'Any page', event: 'page_view' },
      { label: 'Wallet connected', event: 'wallet_connected' },
      { label: 'Created a token', event: 'token_created' },
    ],
  },
];

export const DEFAULT_JOURNEY_FUNNEL_ID = JOURNEY_FUNNELS[0].id;

export const JOURNEY_LIMITS = {
  /** Events kept from one request; the rest are ignored. */
  MAX_EVENTS_PER_REQUEST: 50,
  /** Request bodies above this are dropped unread. */
  MAX_BODY: '16kb',
  /** `p` longer than this is rewritten to `(other)`. */
  MAX_PAGE_LENGTH: 96,
  /** Client timestamps older than this are dropped. */
  MAX_PAST_MS: 24 * 60 * 60 * 1000,
  /** Client timestamps further in the future than this are dropped. */
  MAX_FUTURE_MS: 5 * 60 * 1000,
  /** Flush the buffer at least this often. */
  FLUSH_INTERVAL_MS: 5000,
  /** Flush as soon as this many rows are waiting. */
  FLUSH_AT_ROWS: 500,
  /** Rows written by one INSERT (4 params each, far below the 65535 limit). */
  MAX_ROWS_PER_INSERT: 2000,
  /** Hard cap on buffered rows; anything above is dropped. */
  MAX_BUFFERED_ROWS: 20000,
  /**
   * Events accepted per client IP per minute; the rest are dropped. Times 1440
   * it stays under MAX_EVENTS_PER_DAY, so one IP alone can't use up the day.
   */
  MAX_EVENTS_PER_CLIENT_PER_MINUTE: 600,
  /** Events accepted per minute across all clients. */
  MAX_EVENTS_PER_MINUTE: 10000,
  /**
   * Events accepted per UTC day across all clients: ~0.36 GB of rows and
   * indexes a day, ~65 GB over the retention.
   */
  MAX_EVENTS_PER_DAY: 1_000_000,
  /** Rows older than this are deleted by the daily retention job. */
  RETENTION_DAYS: 180,
  /** Dashboard default and maximum query ranges. */
  DEFAULT_RANGE_DAYS: 90,
  MAX_RANGE_DAYS: 180,
  /** A page view with no next page view within this window is an exit. */
  VISIT_GAP_MINUTES: 30,
  /** Actions listed per page in the page-flow report. */
  ACTIONS_PER_PAGE: 12,
  /** "Right now": a visitor is active if seen within this many minutes. */
  LIVE_ACTIVE_MINUTES: 5,
  /** "Right now": minutes in the events-per-minute series. */
  LIVE_SERIES_MINUTES: 60,
  /** "Right now": top pages over this many minutes. */
  LIVE_PAGES_MINUTES: 30,
  /** "Right now": pages and latest events returned. */
  LIVE_TOP_PAGES: 8,
  LIVE_RECENT_EVENTS: 30,
  /** "What to fix": a finding needs at least this many sessions or views. */
  INSIGHT_MIN_SAMPLE: 30,
  /** "What to fix": findings returned at most. */
  INSIGHT_MAX_FINDINGS: 6,
} as const;

/**
 * Events that say only that the visitor was there (sent with every view, or
 * engagement), not that they did anything. A page view with nothing else is
 * an idle view.
 */
export const PASSIVE_EVENTS: JourneyEventName[] = [
  ...PAGE_VIEW_EVENTS,
  'page_engaged',
];

export const JOURNEY_OTHER_PAGE = '(other)';

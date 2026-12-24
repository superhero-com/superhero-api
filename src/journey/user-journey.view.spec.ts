import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

const view = readFileSync(
  join(__dirname, '../../views/user-journey.hbs'),
  'utf8',
);
const script = /<script>([\s\S]*)<\/script>/.exec(view)![1];

/** The few parts of a DOM element that the dashboard's script uses. */
class FakeElement {
  className = '';
  hidden = false;
  value = '';
  children: FakeElement[] = [];
  classList = { toggle: () => undefined };
  private ownText = '';
  private readonly attributes = new Map<string, string>();
  private readonly listeners = new Map<string, (event: object) => void>();

  /** New text replaces the children, as in a browser. */
  set textContent(text: string) {
    this.ownText = text;
    this.children = [];
  }
  getAttribute = (name: string) => this.attributes.get(name) ?? null;
  setAttribute = (name: string, value: unknown) =>
    this.attributes.set(name, String(value));
  removeAttribute = (name: string) => this.attributes.delete(name);
  appendChild = (child: FakeElement) => this.children.push(child);
  addEventListener = (type: string, listener: (event: object) => void) =>
    this.listeners.set(type, listener);
  fire = (type: string) => this.listeners.get(type)!({ target: this });
  text = (): string =>
    this.ownText + this.children.map((child) => child.text()).join(' ');
}

const RESPONSES = {
  live: {
    activeVisitors: 0,
    eventsInSeries: 0,
    perMinute: [],
    topPages: [],
    recent: [],
  },
  funnel: { eventsInRange: 1, range: {}, steps: [] },
  pages: { pages: [] },
  paths: {},
  insights: { findings: [{ rank: 1, sentence: 'People stop here.' }] },
};
type Report = keyof typeof RESPONSES;

describe('user journey dashboard', () => {
  let elements: Map<string, FakeElement>;
  let rangeButtons: FakeElement[];
  let requested: Report[];
  let insightsStatus: number;
  /** Holds back the findings until it is called. */
  let answerInsights: (() => void) | undefined;

  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, new FakeElement());
    return elements.get(id)!;
  };
  const settle = () => jest.advanceTimersByTimeAsync(0);
  /** The reports asked for since the last call, without the live poll. */
  const requests = async () => {
    await settle();
    return requested
      .splice(0)
      .filter((report) => report !== 'live')
      .sort();
  };
  const open = (slowInsights = false) => {
    const fetch = async (url: string) => {
      const report = /journey\/(\w+)/.exec(url)![1] as Report;
      requested.push(report);
      if (report === 'insights' && slowInsights)
        await new Promise<void>((resolve) => (answerInsights = resolve));
      const status = report === 'insights' ? insightsStatus : 200;
      return {
        ok: status === 200,
        status,
        json: async () => RESPONSES[report],
      };
    };
    const document = {
      hidden: false,
      getElementById: element,
      createElement: () => new FakeElement(),
      createElementNS: () => new FakeElement(),
      createTextNode: (textContent: string) =>
        Object.assign(new FakeElement(), { textContent }),
      querySelectorAll: () => rangeButtons,
      addEventListener: () => undefined,
    };
    const window = { addEventListener: () => undefined, location: {} };
    runInNewContext(script, {
      document,
      window,
      fetch,
      Date,
      setInterval,
      setTimeout,
      clearTimeout,
    });
  };

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-15T12:00:00Z') });
    elements = new Map();
    requested = [];
    insightsStatus = 200;
    rangeButtons = [7, 90].map((days) => {
      const button = new FakeElement();
      button.setAttribute('data-days', days);
      return button;
    });
    element('uj').setAttribute(
      'data-funnels',
      '[{"id":"trade","label":"Trade"},{"id":"other","label":"Other"}]',
    );
  });
  afterEach(() => jest.useRealTimers());

  it('loads the findings when it opens and for a new range, not every minute', async () => {
    open();
    expect(await requests()).toEqual(['funnel', 'insights', 'pages', 'paths']);

    await jest.advanceTimersByTimeAsync(65_000);
    expect(await requests()).toEqual(['funnel', 'pages', 'paths']);

    rangeButtons[0].fire('click');
    expect(await requests()).toEqual(['funnel', 'insights', 'pages', 'paths']);

    // The last 7 days are other days after midnight.
    jest.setSystemTime(new Date('2026-12-16T00:01:00Z'));
    await jest.advanceTimersByTimeAsync(5_000);
    expect(await requests()).toEqual(['funnel', 'insights', 'pages', 'paths']);
  });

  it('loads the findings every 15 minutes while the range ends today', async () => {
    open();
    await requests();

    await jest.advanceTimersByTimeAsync(14 * 60_000);
    expect(await requests()).not.toContain('insights');

    await jest.advanceTimersByTimeAsync(46 * 60_000);
    const loads = (await requests()).filter((report) => report === 'insights');
    expect(loads).toHaveLength(4);
  });

  it('loads the findings again a minute after an error', async () => {
    insightsStatus = 503;
    open();
    await settle();
    expect(element('uj-fixes').text()).toBe('Request failed (503)');

    insightsStatus = 200;
    await jest.advanceTimersByTimeAsync(65_000);

    expect(element('uj-fixes').text()).toContain('People stop here.');
    expect(element('uj-fixes').text()).not.toContain('503');
  });

  it('keeps loading the same findings when another funnel is picked', async () => {
    open(true);
    await requests();
    element('uj-funnel').value = 'other';
    element('uj-funnel').fire('change');
    expect(await requests()).toEqual(['funnel', 'pages']);
    expect(element('uj-fixes').getAttribute('aria-busy')).toBe('true');

    answerInsights!();
    await settle();

    expect(element('uj-fixes').getAttribute('aria-busy')).toBeNull();
    expect(element('uj-fixes').text()).toContain('People stop here.');
  });
});

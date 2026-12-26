import type { X402Config } from './config.js';
import { BASE_SEPOLIA, USDC, resource, x402Config } from './config.fixture.js';
import {
  FACILITATOR_BASE_URL,
  decodeHeader,
  identifiedPayment,
  ledgerFetch,
  muteBazaarImportLog,
} from './facilitator.fixture.js';
import { createMemoryPaymentStore, type X402PaymentStore } from './payment-store.js';
import type { X402RouteSourceOptions } from './route-source.js';

export const BINARY = Buffer.from([0, 255, 128, 10, 13, 200]);

/** What the handler of `/paid/:kind` does; the same in every framework. */
export type PaidAnswer = {
  status?: number;
  headers?: Record<string, string>;
  json?: unknown;
  text?: string;
  bytes?: Buffer;
  /** Sent as a stream. */
  stream?: string[];
};

export type PaidApp = {
  url: string;
  refresh(): Promise<boolean>;
  close(): Promise<void>;
};

/**
 * Starts an app that serves `GET` and `POST /paid/:kind` with `answer`, with
 * an `x-request-id` of its own on every response, set before the paywall.
 */
export type StartPaidApp = (
  options: X402RouteSourceOptions,
  answer: (kind: string) => Promise<PaidAnswer>,
) => Promise<PaidApp>;

const OTHER_PAYER = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
let ids = 0;
const newId = () => `pay_${String(++ids).padStart(20, '0')}`;

/** The behaviour of payment identifiers, the same in every framework. */
export function describePaymentIdentifiers(
  start: StartPaidApp,
  { comparesBody }: { comparesBody: boolean },
): void {
  const realFetch = globalThis.fetch;
  const ledger = new Map<string, string>();
  const handled: string[] = [];
  let apps: PaidApp[] = [];
  let settle: () => Record<string, unknown> | undefined;
  let consoleError: jest.SpyInstance;
  let release: (() => void) | undefined;

  beforeEach(() => {
    ledger.clear();
    handled.length = 0;
    settle = () => undefined;
    release = undefined;
    consoleError = muteBazaarImportLog();
    globalThis.fetch = ledgerFetch(ledger, realFetch, { settle: () => settle() });
  });

  afterEach(async () => {
    await Promise.all(apps.map((app) => app.close()));
    apps = [];
    globalThis.fetch = realFetch;
    consoleError.mockRestore();
  });

  const answer = async (kind: string): Promise<PaidAnswer> => {
    handled.push(kind);
    const run = handled.length;
    switch (kind) {
      case 'created':
        return { status: 201, headers: { 'x-answer': `run ${run}` }, json: { run } };
      case 'cookie':
        return { headers: { 'set-cookie': `session=${run}` }, json: { run } };
      case 'text':
        return { headers: { 'content-type': 'text/plain; charset=utf-8' }, text: `run ${run} é` };
      case 'binary':
        return { headers: { 'content-type': 'image/png' }, bytes: BINARY };
      case 'stream':
        return { headers: { 'content-type': 'text/csv' }, stream: ['a,b\n', `1,${run}\n`] };
      case 'large':
        return { json: { run, filler: 'x'.repeat(2_000) } };
      case 'flaky':
        return run === 1 ? { status: 502, json: { error: 'upstream' } } : { json: { run } };
      case 'slow':
        await new Promise((resolve) => setTimeout(resolve, 150));
        return { json: { run } };
      case 'held':
        await new Promise<void>((resolve) => (release = resolve));
        return { json: { run } };
      default:
        return { json: { run } };
    }
  };

  const configOf = (amount: string): X402Config => {
    const prices = [{ amount, asset: USDC, currencyCode: 'USDC_BASE', network: BASE_SEPOLIA }];
    return x402Config({
      resources: ['GET', 'POST'].map((method) =>
        resource({ method, path: '/paid/:kind', prices } as never),
      ),
    });
  };

  async function run(options: Partial<X402RouteSourceOptions> = {}) {
    const amounts = ['1000', '2500'];
    const app = await start(
      {
        apiKey: 'k',
        baseUrl: FACILITATOR_BASE_URL,
        fetch: (async () =>
          Response.json(configOf(amounts.length > 1 ? amounts.shift()! : amounts[0]))) as typeof fetch,
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        refreshIntervalMs: 0,
        paymentIdentifier: true,
        ...options,
      },
      answer,
    );
    apps.push(app);
    const offer = async () =>
      (await realFetch(`${app.url}/paid/json`)).headers.get('payment-required')!;
    const send = (path: string, header: string, init: RequestInit = {}) =>
      realFetch(`${app.url}${path}`, {
        ...init,
        headers: { ...init.headers, 'payment-signature': header },
      });
    /** Pays with a new signature, as a buyer's client does on every call. */
    const pay = async (path: string, id: string, init?: RequestInit) =>
      send(path, identifiedPayment(await offer(), id), init);
    return { app, offer, send, pay };
  }

  const transactionOf = (reply: Response) =>
    decodeHeader(reply.headers.get('payment-response')!).transaction as string;

  it('declares the extension only when it is on', async () => {
    const [on, off] = [await run(), await run({ paymentIdentifier: undefined })];
    expect(decodeHeader(await on.offer()).extensions['payment-identifier'].info).toEqual({
      required: false,
    });
    expect(decodeHeader(await off.offer()).extensions?.['payment-identifier']).toBeUndefined();
  });

  it.each(['json', 'created', 'text', 'binary', 'stream'])(
    'answers a retry with the first %s response, byte for byte, without a charge',
    async (kind) => {
      const { pay } = await run();
      const id = newId();
      const first = await pay(`/paid/${kind}`, id);
      const retry = await pay(`/paid/${kind}`, id);

      expect(first.status).toBe(kind === 'created' ? 201 : 200);
      expect(retry.status).toBe(first.status);
      const [body, repeated] = [await first.arrayBuffer(), await retry.arrayBuffer()].map((bytes) =>
        Buffer.from(bytes),
      );
      expect(body.length).toBeGreaterThan(0);
      expect(repeated.equals(body)).toBe(true);
      for (const name of ['content-type', 'x-answer', 'payment-response', 'cache-control']) {
        expect([name, retry.headers.get(name)]).toEqual([name, first.headers.get(name)]);
      }
      expect(first.headers.get('payment-response')).toBeTruthy();
      // Set by the app on every response, not by the handler.
      expect(retry.headers.get('x-request-id')).not.toBe(first.headers.get('x-request-id'));
      expect(handled).toHaveLength(1);
      expect(ledger.size).toBe(1);
    },
  );

  it('does not keep cookies', async () => {
    const { pay } = await run();
    const id = newId();
    expect((await pay('/paid/cookie', id)).headers.get('set-cookie')).toBe('session=1');
    const retry = await pay('/paid/cookie', id);
    expect(retry.status).toBe(200);
    expect(retry.headers.get('set-cookie')).toBeNull();
  });

  it('charges eight parallel requests with one identifier once', async () => {
    const { offer, send } = await run();
    const [header, id] = [await offer(), newId()];
    const replies = await Promise.all(
      Array.from({ length: 8 }, () => send('/paid/slow', identifiedPayment(header, id))),
    );
    expect(replies.map((reply) => reply.status)).toEqual(Array(8).fill(200));
    expect(new Set(replies.map(transactionOf))).toEqual(new Set(ledger.values()));
    expect(ledger.size).toBe(1);
    expect(handled).toHaveLength(1);
  });

  describe('with two instances', () => {
    const race = async (store: () => X402PaymentStore | undefined) => {
      const instances = [await run({ store: store() }), await run({ store: store() })];
      const [header, id] = [await instances[0].offer(), newId()];
      return Promise.all(
        Array.from({ length: 8 }, (_, index) =>
          instances[index % 2].send('/paid/slow', identifiedPayment(header, id)),
        ),
      );
    };

    it('charges once when they share a store', async () => {
      const store = createMemoryPaymentStore();
      const replies = await race(() => store);
      expect(replies.map((reply) => reply.status)).toEqual(Array(8).fill(200));
      expect(new Set(replies.map(transactionOf)).size).toBe(1);
      expect(ledger.size).toBe(1);
    });

    it('charges once per instance when they do not', async () => {
      await race(() => undefined);
      expect(ledger.size).toBe(2);
    });
  });

  it('answers a retry whose first request timed out on the buyer', async () => {
    const { pay } = await run();
    const id = newId();
    await expect(
      pay('/paid/slow', id, { signal: AbortSignal.timeout(60) }),
    ).rejects.toThrow();
    const retry = await pay('/paid/slow', id);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ run: 1 });
    expect(ledger.size).toBe(1);
  });

  it('answers the same signed payment sent again only with its identifier', async () => {
    const { offer, send } = await run();
    const [header, id, nonce] = [await offer(), newId(), '0xabc'];
    const first = await send('/paid/json', identifiedPayment(header, id, { nonce }));
    const transaction = transactionOf(first);

    const same = await send('/paid/json', identifiedPayment(header, id, { nonce }));
    expect(same.status).toBe(200);
    expect(await same.json()).toEqual({ run: 1 });

    // Anyone can read a settled payment on chain and send it again.
    for (const other of [undefined, newId()]) {
      const copied = await send('/paid/json', identifiedPayment(header, other, { nonce }));
      expect(copied.status).toBe(402);
      expect(await copied.json()).toMatchObject({
        error: 'authorization_already_used',
        transaction,
      });
    }
    expect(handled).toHaveLength(1);
  });

  it('names the transaction of a settled payment also when identifiers are off', async () => {
    const { offer, send } = await run({ paymentIdentifier: undefined });
    const header = identifiedPayment(await offer(), undefined);
    const transaction = transactionOf(await send('/paid/json', header));
    const again = await send('/paid/json', header);
    expect(again.status).toBe(402);
    expect(again.headers.get('payment-required')).toBeTruthy();
    expect(await again.json()).toMatchObject({ transaction });
  });

  it('ignores an identifier when identifiers are off', async () => {
    const { pay } = await run({ paymentIdentifier: undefined });
    const id = newId();
    await pay('/paid/json', id);
    expect(await (await pay('/paid/json', id)).json()).toEqual({ run: 2 });
  });

  it("does not give a buyer's response to another payer", async () => {
    const { offer, send, pay } = await run();
    const id = newId();
    await pay('/paid/json', id);
    const other = await send('/paid/json', identifiedPayment(await offer(), id, { from: OTHER_PAYER }));
    expect(await other.json()).toEqual({ run: 2 });
    expect(ledger.size).toBe(2);
  });

  it('refuses the identifier for a different request', async () => {
    const { pay } = await run();
    const id = newId();
    await pay('/paid/json?day=1', id);
    const others = [
      await pay('/paid/json?day=2', id),
      await pay('/paid/text?day=1', id),
      await pay('/paid/json?day=1', id, { method: 'POST' }),
    ];
    for (const other of others) {
      expect(other.status).toBe(409);
      expect(await other.json()).toMatchObject({ error: 'payment_identifier_conflict' });
    }
    expect(ledger.size).toBe(1);
  });

  it(`${comparesBody ? 'compares' : 'cannot compare'} the request body`, async () => {
    const { pay } = await run();
    const id = newId();
    const post = (city: string) =>
      pay('/paid/json', id, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ city }),
      });
    expect((await post('lisbon')).ok).toBe(true);
    expect((await post('lisbon')).ok).toBe(true);
    expect((await post('porto')).status === 409).toBe(comparesBody);
    expect(ledger.size).toBe(1);
  });

  it.each(['short', 'has spaces in the id', 12345678901234567890])(
    'answers 400 to the identifier %j, before verification',
    async (id) => {
      const { offer, send } = await run();
      const reply = await send('/paid/json', identifiedPayment(await offer(), id));
      expect(reply.status).toBe(400);
      expect(await reply.json()).toMatchObject({ error: 'invalid_payment_identifier' });
      expect(handled).toHaveLength(0);
    },
  );

  it('frees the identifier when the handler fails', async () => {
    const { pay } = await run();
    const id = newId();
    expect((await pay('/paid/flaky', id)).status).toBe(502);
    expect(ledger.size).toBe(0);
    expect((await pay('/paid/flaky', id)).status).toBe(200);
    expect(ledger.size).toBe(1);
  });

  it('frees the identifier when the handler fails after the payment expired', async () => {
    const { offer, send, pay } = await run();
    const id = newId();
    // Expired already, with the margin for clocks that differ.
    const validBefore = String(Math.floor(Date.now() / 1000) - 120);
    const expired = identifiedPayment(await offer(), id, { validBefore });
    expect((await send('/paid/flaky', expired)).status).toBe(502);
    expect((await pay('/paid/flaky', id)).status).toBe(200);
  });

  it('frees the identifier when the settlement is refused', async () => {
    const { pay } = await run();
    const id = newId();
    settle = () => ({ errorReason: 'insufficient_funds', transaction: '' });
    expect((await pay('/paid/json', id)).status).toBe(402);
    settle = () => undefined;
    expect((await pay('/paid/json', id)).status).toBe(200);
  });

  it('does not charge again while the outcome of the first settlement is unknown', async () => {
    const { pay } = await run();
    const id = newId();
    settle = () => ({ errorReason: 'unexpected_settle_error', transaction: '' });
    expect((await pay('/paid/json', id)).status).toBe(402);
    settle = () => undefined;
    const retry = await pay('/paid/json', id);
    expect(retry.status).toBe(409);
    expect(await retry.json()).toMatchObject({ error: 'payment_outcome_unknown' });
    expect(ledger.size).toBe(0);
  });

  it('names the transaction when the response was too large to keep', async () => {
    const { pay } = await run({ paymentIdentifier: { maxResponseBytes: 1_000 } });
    const id = newId();
    const transaction = transactionOf(await pay('/paid/large', id));
    const retry = await pay('/paid/large', id);
    expect(retry.status).toBe(409);
    expect(await retry.json()).toMatchObject({ error: 'payment_response_unavailable', transaction });
    expect(ledger.size).toBe(1);
  });

  it('still knows the identifier after a price change', async () => {
    const { app, offer, pay } = await run();
    const id = newId();
    await pay('/paid/json', id);
    await expect(app.refresh()).resolves.toBe(true);
    expect(decodeHeader(await offer()).accepts[0].amount).toBe('2500');
    expect(await (await pay('/paid/json', id)).json()).toEqual({ run: 1 });
    expect(ledger.size).toBe(1);
  });

  it('answers 503 and charges nothing while the store fails', async () => {
    const memory = createMemoryPaymentStore();
    const { pay } = await run({
      store: { ...memory, add: () => Promise.reject(new Error('ECONNREFUSED')) },
    });
    const reply = await pay('/paid/json', newId());
    expect(reply.status).toBe(503);
    expect(reply.headers.get('retry-after')).toBe('5');
    expect(handled).toHaveLength(0);
    expect(ledger.size).toBe(0);
  });

  it('still serves a paid response when the store fails after the charge', async () => {
    const memory = createMemoryPaymentStore();
    const { pay } = await run({
      store: { ...memory, set: () => Promise.reject(new Error('ECONNREFUSED')) },
    });
    const reply = await pay('/paid/json', newId());
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({ run: 1 });
  });

  it('lets a retry wait for the request that is still running', async () => {
    const { pay } = await run();
    const id = newId();
    const first = pay('/paid/held', id);
    while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
    const retry = pay('/paid/held', id);
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    expect(await (await first).json()).toEqual({ run: 1 });
    expect(await (await retry).json()).toEqual({ run: 1 });
  });
}

import type { HTTPRequestContext } from '@x402/core/server';
import {
  PaymentIdentifiers,
  declarePaymentIdentifier,
  paymentIdentifierOf,
  requestHashOf,
} from './payment-identifier.js';
import { createMemoryPaymentStore } from './payment-store.js';

const ID = 'pay_0123456789abcdef';
const withId = (id: unknown) => ({ extensions: { 'payment-identifier': { info: { id } } } });

describe('paymentIdentifierOf', () => {
  it.each([
    [withId(ID), ID],
    [withId('a'.repeat(128)), 'a'.repeat(128)],
    [withId('a'.repeat(129)), null],
    [withId('short'), null],
    [withId('has spaces in the id'), null],
    [withId(1234567890123456), null],
    [withId(undefined), undefined],
    [{ extensions: { 'payment-identifier': null } }, undefined],
    [{}, undefined],
  ])('%j', (payload, expected) => {
    expect(paymentIdentifierOf(payload as never)).toBe(expected);
  });
});

describe('declarePaymentIdentifier', () => {
  const accepts = { scheme: 'exact', price: '$1', network: 'eip155:8453', payTo: '0x1' } as const;

  it('declares it on every route and keeps the other extensions', () => {
    const routes = { 'GET /a': { accepts }, 'GET /b': { accepts, extensions: { bazaar: {} } } };
    const declared = declarePaymentIdentifier(routes) as Record<string, { extensions: object }>;
    expect(declared['GET /a'].extensions).toMatchObject({
      'payment-identifier': { info: { required: false } },
    });
    expect(Object.keys(declared['GET /b'].extensions)).toEqual(['payment-identifier', 'bazaar']);
    expect(routes['GET /a']).toEqual({ accepts });
  });

  it('handles a single route', () => {
    expect(declarePaymentIdentifier({ accepts })).toMatchObject({
      accepts,
      extensions: { 'payment-identifier': {} },
    });
  });
});

describe('requestHashOf', () => {
  const hash = (method: string, path: string, query = '', body?: unknown, host = 'a.test') =>
    requestHashOf({
      method,
      path,
      adapter: { getUrl: () => `https://${host}${path}${query}`, getBody: () => body },
    } as unknown as HTTPRequestContext);

  it('tells requests apart by method, path, query and body', () => {
    const hashes = [
      hash('GET', '/a'),
      hash('POST', '/a'),
      hash('GET', '/b'),
      hash('GET', '/a', '?x=1'),
      hash('GET', '/a', '', { x: 1 }),
      hash('GET', '/a', '', Buffer.from('x')),
    ];
    expect(new Set(hashes).size).toBe(hashes.length);
    expect(hash('GET', '/a', '', undefined, 'b.test')).toBe(hashes[0]);
  });
});

describe('PaymentIdentifiers', () => {
  beforeEach(() => void jest.useFakeTimers({ now: 0 }));
  afterEach(() => jest.useRealTimers());

  const create = () => new PaymentIdentifiers(createMemoryPaymentStore(), {});

  it('answers 409 when the first request is still running after 30 s', async () => {
    const ids = create();
    expect(await ids.take('k', 'r', 1000)).toBeUndefined();
    const second = ids.take('k', 'r', 1000);
    await jest.advanceTimersByTimeAsync(29_000);
    await expect(Promise.race([second, 'waiting'])).resolves.toBe('waiting');
    await jest.advanceTimersByTimeAsync(2_000);
    await expect(second).resolves.toMatchObject({
      refuse: { status: 409, error: 'payment_identifier_in_use', retryAfterSeconds: 5 },
    });
  });

  it('names the transaction when a paid response never arrives', async () => {
    const ids = create();
    await ids.take('k', 'r', 1000);
    await ids.save('k', { state: 'settled', request: 'r', transaction: '0xab' });
    const second = ids.take('k', 'r', 1000);
    await jest.advanceTimersByTimeAsync(7_000);
    await expect(second).resolves.toMatchObject({
      refuse: { status: 409, error: 'payment_response_unavailable', transaction: '0xab' },
    });
  });
});

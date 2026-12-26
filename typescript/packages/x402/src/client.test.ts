import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { CryptonlyFacilitatorClient } from './client.js';
import {
  MERCHANT_API_BASE_URL,
  MERCHANT_API_KEY_HEADER,
  SANDBOX_MERCHANT_API_BASE_URL,
} from './constants.js';

describe('CryptonlyFacilitatorClient', () => {
  it('requires an api key', () => {
    expect(() => new CryptonlyFacilitatorClient({ apiKey: '' })).toThrow(
      new TypeError('CryptonlyFacilitatorClient: `apiKey` is required'),
    );
  });

  it('points at production by default and sandbox when asked', async () => {
    const production = new CryptonlyFacilitatorClient({ apiKey: 'k' });
    expect(production.url).toBe(`${MERCHANT_API_BASE_URL}/x402`);

    const sandbox = new CryptonlyFacilitatorClient({
      apiKey: 'k',
      sandbox: true,
    });
    expect(sandbox.url).toBe(`${SANDBOX_MERCHANT_API_BASE_URL}/x402`);

    const headers = await sandbox.createAuthHeaders('settle');
    expect(headers).toEqual({
      headers: { [MERCHANT_API_KEY_HEADER]: 'k' },
    });
  });

  it('uses an explicit baseUrl over sandbox, without trailing slashes', () => {
    const client = new CryptonlyFacilitatorClient({
      apiKey: 'k',
      baseUrl: 'http://localhost:8001//',
      sandbox: true,
    });
    expect(client.url).toBe('http://localhost:8001/x402');
  });

  it('sends the api key on verify, settle and supported, not on bazaar', async () => {
    const client = new CryptonlyFacilitatorClient({ apiKey: 'k' });
    const headers = { [MERCHANT_API_KEY_HEADER]: 'k' };
    await expect(client.createAuthHeaders('verify')).resolves.toEqual({
      headers,
    });
    await expect(client.createAuthHeaders('supported')).resolves.toEqual({
      headers,
    });
    // The discovery feed is public, on another host (`DISCOVERY_FACILITATOR_URL`).
    await expect(client.createAuthHeaders('bazaar')).resolves.toEqual({
      headers: {},
    });
  });
});

describe('CryptonlyFacilitatorClient.settle', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const settled = { success: true, transaction: '0xab', network: 'eip155:84532' };
  const json = (body: unknown, status = 200) => () =>
    Promise.resolve(new Response(JSON.stringify(body), { status }));

  function settleWith(...replies: (() => Promise<Response>)[]) {
    const fetchMock = jest.fn(() => replies.shift()!());
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const client = new CryptonlyFacilitatorClient({ apiKey: 'k', baseUrl: 'http://api.test' });
    const result = client.settle({ x402Version: 2 } as PaymentPayload, {} as PaymentRequirements);
    return { fetchMock, result };
  }

  it.each<[string, () => Promise<Response>]>([
    ['the connection dropped', () => Promise.reject(new TypeError('fetch failed'))],
    ['a gateway answered', () => Promise.resolve(new Response('Bad gateway', { status: 502 }))],
    ['the body is cut off', () => Promise.resolve(new Response('{"succ', { status: 200 }))],
  ])('asks once more with the same payment when %s', async (_case, lost) => {
    const { fetchMock, result } = settleWith(lost, json(settled));
    await expect(result).resolves.toMatchObject(settled);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1].slice(0, 1)).toEqual(fetchMock.mock.calls[0].slice(0, 1));
  });

  it('gives up after the second lost answer', async () => {
    const lost = () => Promise.reject(new TypeError('fetch failed'));
    const { fetchMock, result } = settleWith(lost, lost);
    await expect(result).rejects.toThrow('fetch failed');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  const refusal = { success: false, errorReason: 'pay_to_rejected', transaction: '', network: 'eip155:84532' };

  it('takes a refusal as the answer', async () => {
    const { fetchMock, result } = settleWith(json(refusal));
    await expect(result).resolves.toMatchObject(refusal);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a refusal with an error status', json(refusal, 500)],
    ['a refused request', json({ message: 'no access' }, 403)],
    ['the rate limit', json({ message: 'slow down' }, 429)],
  ])('does not repeat after %s', async (_case, reply) => {
    const { fetchMock, result } = settleWith(reply);
    await expect(result).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

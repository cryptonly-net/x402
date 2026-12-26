import type { x402ResourceServer } from '@x402/core/server';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import {
  PAYMENT_ALREADY_USED,
  PAYMENT_STORE_UNAVAILABLE,
  paymentKeyOf,
  servePaymentsOnce,
} from './payment-guard.js';
import { createMemoryPaymentStore, type X402PaymentStore } from './payment-store.js';

const PAYER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const BASE = { network: 'eip155:8453', asset: '0xAbC0000000000000000000000000000000000001' } as const;
const SOLANA = {
  network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
  asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
} as const;

const eip3009 = (nonce: string, from = PAYER, validBefore?: string) => ({
  payload: { authorization: { from, nonce, validBefore } },
});
const permit2 = (nonce: string) => ({ payload: { permit2Authorization: { from: PAYER, nonce } } });

describe('paymentKeyOf', () => {
  it('is the same for every spelling of an EVM payment', () => {
    const key = paymentKeyOf(eip3009('0xAB'), BASE);
    expect(key).toBeDefined();
    expect(paymentKeyOf(eip3009('0xab', PAYER.toLowerCase()), BASE)).toBe(key);
    expect(paymentKeyOf(eip3009('0xab'), { ...BASE, asset: BASE.asset.toLowerCase() })).toBe(key);
    expect(paymentKeyOf(permit2('0123'), BASE)).toBe(paymentKeyOf(permit2('123'), BASE));
  });

  it('differs by payer, nonce, token, network and method', () => {
    const keys = [
      paymentKeyOf(eip3009('0x1'), BASE),
      paymentKeyOf(eip3009('0x2'), BASE),
      paymentKeyOf(eip3009('0x1', '0x0000000000000000000000000000000000000001'), BASE),
      paymentKeyOf(eip3009('0x1'), { ...BASE, asset: '0x2' }),
      paymentKeyOf(eip3009('0x1'), { ...BASE, network: 'eip155:84532' }),
      paymentKeyOf(permit2('1'), BASE),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('knows a Solana payment by its message, whatever is in the signature slots', () => {
    const transaction = (feePayerSlot: number, message: string) =>
      Buffer.concat([
        Buffer.from([2]),
        Buffer.alloc(64, feePayerSlot),
        Buffer.alloc(64, 7),
        Buffer.from(message),
      ]).toString('base64');
    const key = (value: string) => paymentKeyOf({ payload: { transaction: value } }, SOLANA);

    const first = transaction(0, 'pay 1 USDC');
    expect(key(first)).toBeDefined();
    expect(key(first.replace(/=+$/, ''))).toBe(key(first));
    expect(key(transaction(9, 'pay 1 USDC'))).toBe(key(first));
    expect(key(transaction(0, 'pay 2 USDC'))).not.toBe(key(first));
  });

  it.each([
    [{}, BASE],
    [{ authorization: { from: PAYER } }, BASE],
    [{ authorization: { from: PAYER, nonce: 'x' } }, BASE],
    [{}, SOLANA],
    [{ transaction: '' }, SOLANA],
  ])('is undefined for a payload it does not know: %j', (payload, requirements) => {
    expect(paymentKeyOf({ payload }, requirements)).toBeUndefined();
  });
});

describe('servePaymentsOnce', () => {
  afterEach(() => jest.useRealTimers());

  /** The hooks it registers, called as `x402ResourceServer` calls them. */
  function guard(scope: object = {}, store?: X402PaymentStore) {
    type Hook = (context: unknown) => Promise<unknown>;
    let verify!: Hook, cancel!: Hook, fail!: Hook;
    let before!: Hook, settle!: Hook;
    const server = {
      onBeforeVerify: (hook: Hook) => (before = hook),
      onAfterSettle: (hook: Hook) => (settle = hook),
      onAfterVerify: (hook: Hook) => (verify = hook),
      onVerifiedPaymentCanceled: (hook: Hook) => (cancel = hook),
      onSettleFailure: (hook: Hook) => (fail = hook),
    };
    servePaymentsOnce(server as unknown as x402ResourceServer, scope, { store });
    const requirements = BASE as unknown as PaymentRequirements;
    return {
      verified: async (paymentPayload: PaymentPayload, isValid = true) =>
        (await verify({ paymentPayload, requirements, result: { isValid } })) === undefined,
      verify: (paymentPayload: PaymentPayload) =>
        verify({ paymentPayload, requirements, result: { isValid: true } }),
      before: (paymentPayload: PaymentPayload) => before({ paymentPayload, requirements }),
      settle: (paymentPayload: PaymentPayload, transaction = '0xab') =>
        settle({ paymentPayload, result: { success: true, transaction } }),
      cancel: (paymentPayload: PaymentPayload, settledPhases: string[] = []) =>
        cancel({ paymentPayload, settledPhases }),
      fail: (paymentPayload: PaymentPayload, error: unknown) => fail({ paymentPayload, error }),
    };
  }
  /** A new object each time, as every request decodes its own. */
  const payment = (validBefore?: string) =>
    eip3009('0x1', PAYER, validBefore) as unknown as PaymentPayload;

  it('refuses the second request, and its cancellation does not free the payment', async () => {
    const { verified, verify, cancel } = guard();
    expect(await verified(payment())).toBe(true);
    const duplicate = payment();
    await expect(verify(duplicate)).resolves.toMatchObject({
      abort: true,
      reason: PAYMENT_ALREADY_USED,
    });
    await cancel(duplicate); // `@x402/core` does this after an abort
    expect(await verified(payment())).toBe(false);
  });

  it('does not count a payment that failed verification', async () => {
    const { verified } = guard();
    await verified(payment(), false);
    expect(await verified(payment())).toBe(true);
  });

  it('frees the payment when the request that holds it is canceled', async () => {
    const { verified, cancel } = guard();
    const first = payment();
    await verified(first);
    await cancel(first);
    expect(await verified(payment())).toBe(true);
  });

  it.each<[string, unknown, boolean]>([
    ['refused', { errorReason: 'fee_payer_busy', transaction: '' }, true],
    ['pending', { errorReason: 'settlement_pending', transaction: '0xab' }, false],
    ['reverted', { errorReason: 'invalid_transaction_state', transaction: '0xab' }, false],
    ['unclear', { errorReason: 'unexpected_settle_error', transaction: '' }, false],
    ['lost', new TypeError('fetch failed'), false],
  ])('after a settlement that was %s', async (_case, error, usable) => {
    const { verified, fail } = guard();
    const first = payment();
    await verified(first);
    await fail(first, error);
    expect(await verified(payment())).toBe(usable);
  });

  it('shares payments between servers of one scope only', async () => {
    const scope = {};
    expect(await guard(scope).verified(payment())).toBe(true);
    expect(await guard(scope).verified(payment())).toBe(false);
    expect(await guard({}).verified(payment())).toBe(true);
  });

  it('forgets a payment once it has expired', async () => {
    jest.useFakeTimers({ now: 1_000_000_000_000 });
    const { verified } = guard();
    expect(await verified(payment('1000000300'))).toBe(true);
    jest.setSystemTime(1_000_000_300_000);
    expect(await verified(payment('1000000300'))).toBe(false);
    jest.setSystemTime(1_000_000_361_000);
    expect(await verified(payment('1000000300'))).toBe(true);
  });

  it('refuses a settled payment before the facilitator is asked', async () => {
    const { verified, before, settle } = guard();
    const first = payment();
    expect(await before(first)).toBeUndefined();
    await verified(first);
    expect(await before(payment())).toBeUndefined(); // still running: decided after verification
    await settle(first);
    await expect(before(payment())).resolves.toMatchObject({
      abort: true,
      reason: PAYMENT_ALREADY_USED,
    });
  });

  it('keeps a payment that was charged before its handler failed', async () => {
    const { verified, cancel } = guard();
    const first = payment();
    await verified(first);
    await cancel(first, ['before-handler']);
    expect(await verified(payment())).toBe(false);
  });

  it('serves a payment once across processes that share a store', async () => {
    const store = createMemoryPaymentStore();
    const [one, other] = [guard({}, store), guard({}, store)];
    expect(await one.verified(payment())).toBe(true);
    expect(await other.verified(payment())).toBe(false);
  });

  it('refuses every payment while the store fails', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    const down = async () => Promise.reject(new Error('ECONNREFUSED'));
    const { before, verify, settle, cancel } = guard({}, {
      add: down,
      get: down,
      set: down,
      delete: down,
    });
    const refused = { abort: true, reason: PAYMENT_STORE_UNAVAILABLE };
    await expect(before(payment())).resolves.toMatchObject(refused);
    await expect(verify(payment())).resolves.toMatchObject(refused);
    await expect(settle(payment())).resolves.toBeUndefined();
    await expect(cancel(payment())).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('ECONNREFUSED'));
    log.mockRestore();
  });

  it('gives the store whole, bounded lifetimes, also for a payment that never expires', async () => {
    const memory = createMemoryPaymentStore();
    const add = jest.fn(memory.add);
    const { verified } = guard({}, { ...memory, add });
    await verified(payment((2n ** 256n - 1n).toString()));
    const ttlMs = add.mock.calls[0][2];
    expect(Number.isInteger(ttlMs)).toBe(true);
    expect(ttlMs).toBeLessThanOrEqual(30 * 24 * 60 * 60_000);
  });
});

import type {
  HTTPAdapter,
  HTTPRequestContext,
  HTTPTransportContext,
  x402ResourceServer,
} from '@x402/core/server';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { isSolanaNetwork } from './config.js';
import {
  PaymentIdentifiers,
  paymentIdentifierOf,
  refuse,
  requestHashOf,
  sha256,
  type Decision,
  type Settlement,
  type X402PaymentIdentifierOptions,
} from './payment-identifier.js';
import { createMemoryPaymentStore, type X402PaymentStore } from './payment-store.js';
import { ResponseCapture, type StoredResponse } from './response-capture.js';

/** `invalidReason` of a payment that another request already uses. */
export const PAYMENT_ALREADY_USED = 'authorization_already_used';
/** `invalidReason` while the {@link X402PaymentStore} fails: nothing is served or charged. */
export const PAYMENT_STORE_UNAVAILABLE = 'payment_store_unavailable';

/** How long a claim is kept when the payment does not say when it expires. */
const DEFAULT_CLAIM_MS = 60 * 60_000;
/** Buyers may sign payments that never expire. */
const MAX_CLAIM_MS = 30 * 24 * 60 * 60_000;
/** How long at least a settled payment is remembered, to name its transaction. */
const MIN_SETTLED_MS = 60 * 60_000;
/** Kept past the payment's own expiry, for clocks that differ. */
const CLAIM_MARGIN_MS = 60_000;
const SVM_SIGNATURE_BYTES = 64;

/** Failed settlements that may still have moved the money. */
const UNCERTAIN_REASONS: ReadonlySet<string> = new Set([
  'settlement_pending',
  'unexpected_settle_error',
]);

export type X402PaymentGuardOptions = {
  /**
   * Where payments in use are kept. Defaults to the process's memory; pass a
   * shared store (Redis) when several instances serve the same endpoints.
   */
  store?: X402PaymentStore;
  /**
   * Offers the `payment-identifier` extension: a buyer who retries with the
   * same identifier gets the first response and is not charged again. Paid
   * responses are kept in the store for that. Off by default.
   */
  paymentIdentifier?: boolean | X402PaymentIdentifierOptions;
};

type HookOf<K extends keyof x402ResourceServer> = x402ResourceServer[K] extends (
  hook: infer Hook,
) => unknown
  ? Hook
  : never;

/**
 * What the guard needs of an `x402ResourceServer`. Not the class itself: its
 * types for ES modules and for CommonJS don't accept each other.
 */
export type X402PaymentHooks = {
  onBeforeVerify(hook: HookOf<'onBeforeVerify'>): unknown;
  onAfterVerify(hook: HookOf<'onAfterVerify'>): unknown;
  onVerifiedPaymentCanceled(hook: HookOf<'onVerifiedPaymentCanceled'>): unknown;
  onSettleFailure(hook: HookOf<'onSettleFailure'>): unknown;
  onAfterSettle(hook: HookOf<'onAfterSettle'>): unknown;
};

type Logger = Pick<Console, 'error'>;
/** What identifies a payment and its buyer. */
type Payment = Pick<PaymentPayload, 'payload' | 'extensions'>;
type Asset = Pick<PaymentRequirements, 'network' | 'asset'>;

/** What the store keeps about a payment. */
type PaymentRecord = Settlement & {
  /** The identifier it came with: its key, and a hash to check a resend against. */
  identifier?: { key: string; hash: string };
};

/** What one request holds until it is answered. */
type Claim = {
  key?: string;
  expiresAt: number;
  identifier?: { key: string; hash: string; request: string };
};

/** Keeps each payment to one request, and a payment identifier to one charge. */
export class PaymentGuard {
  readonly identifiers: PaymentIdentifiers | undefined;
  private readonly store: X402PaymentStore;
  /** By the request's decoded payload, so a refused duplicate can't release the claim. */
  private readonly held = new WeakMap<object, Claim>();
  /** Requests our HTTP server handles, and what to answer them. */
  private readonly decisions = new WeakMap<HTTPAdapter, Decision | null>();

  constructor(
    options: X402PaymentGuardOptions = {},
    private readonly logger: Logger = console,
  ) {
    this.store = options.store ?? createMemoryPaymentStore();
    const { paymentIdentifier } = options;
    if (paymentIdentifier) {
      this.identifiers = new PaymentIdentifiers(
        this.store,
        paymentIdentifier === true ? {} : paymentIdentifier,
      );
    }
  }

  /** Called before a request is processed: its answer can be read with {@link decisionFor}. */
  begin(adapter: HTTPAdapter): void {
    this.decisions.set(adapter, null);
  }

  decisionFor(adapter: HTTPAdapter): Decision | undefined {
    return this.decisions.get(adapter) ?? undefined;
  }

  attach(server: X402PaymentHooks): void {
    server.onBeforeVerify(({ paymentPayload, requirements, transportContext }) =>
      this.guarded(transportContext, () =>
        this.beforeVerify(paymentPayload, requirements, this.requestOf(transportContext)),
      ),
    );
    server.onAfterVerify(async ({ paymentPayload, requirements, result, transportContext }) => {
      if (!result.isValid) return;
      return this.guarded(transportContext, () =>
        this.claim(paymentPayload, requirements, result.payer, this.requestOf(transportContext)),
      );
    });
    server.onVerifiedPaymentCanceled(async ({ paymentPayload, settledPhases }) => {
      // Charged before the handler ran: nothing to give back.
      if (settledPhases?.length) return;
      await this.logged(() => this.release(paymentPayload));
    });
    server.onSettleFailure(async ({ paymentPayload, error }) => {
      await this.logged(() =>
        wasRefused(error)
          ? this.release(paymentPayload)
          : this.outcomeUnknown(paymentPayload, settlementOf(error)),
      );
    });
    server.onAfterSettle(async ({ paymentPayload, result }) => {
      await this.logged(() => this.settled(paymentPayload, settlementOf(result)));
    });
  }

  /** A payment that is already settled fails verification, so it is looked up first. */
  private async beforeVerify(
    payload: Payment,
    requirements: Asset,
    request: HTTPRequestContext | undefined,
  ): Promise<Decision | undefined> {
    const id = request && paymentIdentifierOf(payload);
    if (id === null) {
      return refuse(400, 'invalid_payment_identifier', {
        message: 'A payment identifier has 16 to 128 letters, digits, hyphens and underscores.',
      });
    }
    const key = paymentKeyOf(payload, requirements);
    const value = key && (await this.store.get(key));
    if (!value) return undefined;
    const { identifier, transaction, network } = JSON.parse(value) as PaymentRecord;
    // Once on chain, a signed payment is public. Only its identifier shows that
    // the request comes from the buyer.
    if (id && request && identifier?.hash === sha256(id)) {
      return this.identifiers!.answerOf(identifier.key, requestHashOf(request));
    }
    return transaction ? alreadyUsed({ transaction, network }) : undefined;
  }

  private async claim(
    payload: Payment,
    requirements: Asset,
    payer: string | undefined,
    request: HTTPRequestContext | undefined,
  ): Promise<Decision | undefined> {
    const key = paymentKeyOf(payload, requirements);
    if (this.held.has(payload)) return undefined;
    const claim: Claim = { key, expiresAt: expiryOf(payload) };

    const id = request && paymentIdentifierOf(payload);
    if (id && request) {
      const identifier = {
        key: this.identifiers!.keyOf(id, payerKeyOf(payload, requirements, payer)),
        hash: sha256(id),
        request: requestHashOf(request),
      };
      const decision = await this.identifiers!.take(
        identifier.key,
        identifier.request,
        ttlOf(claim),
      );
      if (decision) return decision;
      claim.identifier = identifier;
    }
    if (!key && !claim.identifier) return undefined;

    try {
      if (!key || (await this.store.add(key, recordOf(claim), ttlOf(claim)))) {
        this.held.set(payload, claim);
        return undefined;
      }
    } catch (error) {
      await this.logged(() => this.free({ ...claim, key: undefined }));
      throw error;
    }
    await this.logged(() => this.free({ ...claim, key: undefined }));
    return alreadyUsed({});
  }

  /** Nothing was charged: the payment and the identifier can be used again. */
  private async release(payload: object): Promise<void> {
    const claim = this.held.get(payload);
    if (!claim) return;
    this.held.delete(payload);
    await this.free(claim);
  }

  private async free({ key, expiresAt, identifier }: Claim): Promise<void> {
    await Promise.all([
      // Past its expiry the entry is gone, and could be another request's by now.
      key && Date.now() < expiresAt && this.store.delete(key),
      // Kept for longer than the payment, so it is still this request's.
      identifier && this.store.delete(identifier.key),
    ]);
  }

  private async outcomeUnknown(payload: object, settlement: Settlement): Promise<void> {
    const claim = this.held.get(payload);
    if (!claim?.identifier) return;
    const { key, request } = claim.identifier;
    await this.identifiers!.save(key, { state: 'unknown', request, ...settlement }, ttlOf(claim));
  }

  private async settled(payload: object, settlement: Settlement): Promise<void> {
    const claim = this.held.get(payload);
    if (!claim) return;
    const { identifier } = claim;
    const ttlMs = Math.max(ttlOf(claim), this.identifiers?.ttlMs ?? 0, MIN_SETTLED_MS);
    const saveIdentifier = (state: 'settled' | 'done', response?: StoredResponse) =>
      identifier &&
      this.identifiers!.save(
        identifier.key,
        { state, request: identifier.request, ...settlement },
        ttlOf(claim),
        response,
      );

    // Asked for before the store is, so that a slow or failing one loses nothing.
    const capture = identifier && ResponseCapture.current();
    let response: Promise<StoredResponse | undefined> | undefined;
    if (capture) {
      response = new Promise((resolve) => {
        capture.keep(this.identifiers!.maxResponseBytes, resolve);
      });
    }
    await Promise.all([
      claim.key && this.store.set(claim.key, recordOf(claim, settlement), ttlMs),
      saveIdentifier(response ? 'settled' : 'done'),
    ]);
    // Not awaited: the response is written after this returns.
    void response?.then((stored) =>
      this.logged(async () => {
        await saveIdentifier('done', stored);
      }),
    );
  }

  /** The request, when it is one we can answer and identifiers are on. */
  private requestOf(transportContext: unknown): HTTPRequestContext | undefined {
    const request = (transportContext as HTTPTransportContext | undefined)?.request;
    return this.identifiers && request && this.decisions.has(request.adapter)
      ? request
      : undefined;
  }

  /**
   * Runs a check before the handler and refuses the request on its decision.
   * Also when the check itself fails: `@x402/core` only logs an error thrown by
   * a hook, and would then serve the request.
   */
  private async guarded(
    transportContext: unknown,
    check: () => Promise<Decision | undefined>,
  ): Promise<{ abort: true; reason: string; message: string } | undefined> {
    let decision: Decision | undefined;
    try {
      decision = await check();
    } catch (error) {
      this.logFailure(error);
      decision = refuse(503, PAYMENT_STORE_UNAVAILABLE, {
        message: 'Payments cannot be checked right now. Nothing was charged; retry shortly.',
        retryAfterSeconds: 5,
      });
    }
    if (!decision) return undefined;
    const adapter = (transportContext as HTTPTransportContext | undefined)?.request?.adapter;
    if (adapter && this.decisions.has(adapter)) this.decisions.set(adapter, decision);
    return 'refuse' in decision
      ? { abort: true, reason: decision.refuse.error, message: decision.refuse.message }
      : { abort: true, reason: PAYMENT_ALREADY_USED, message: 'This request was already paid.' };
  }

  /** For writes after the decision: a failure must not cost the buyer the response. */
  private async logged(write: () => Promise<unknown>): Promise<void> {
    try {
      await write();
    } catch (error) {
      this.logFailure(error);
    }
  }

  private logFailure(error: unknown): void {
    this.logger.error(
      `[@cryptonly/x402] payment store failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

const guardsByScope = new WeakMap<object, PaymentGuard>();
const guardsByServer = new WeakMap<object, PaymentGuard>();

/** The guard of `scope`. The options count when it is created, on first use. */
export function paymentGuardFor(
  scope: object,
  options?: X402PaymentGuardOptions,
  logger?: Logger,
): PaymentGuard {
  let guard = guardsByScope.get(scope);
  if (!guard) guardsByScope.set(scope, (guard = new PaymentGuard(options, logger)));
  return guard;
}

/** The guard {@link servePaymentsOnce} gave `server`. */
export function paymentGuardOf(server: object): PaymentGuard | undefined {
  return guardsByServer.get(server);
}

/**
 * Makes `server` serve each payment once.
 *
 * Until a payment is on chain the facilitator still verifies it, and settling
 * it again returns the first transaction. So the same payment sent with several
 * requests at once would be served every time. This refuses the others with
 * `402` before their handler runs.
 *
 * - A payment is known by its decoded content, never by the raw header: the
 *   same payment can be encoded in several ways.
 * - A payment that wasn't charged (the handler failed, or the settlement was
 *   refused) can be used again.
 * - Servers with the same `scope` share what is in use. Pass the facilitator
 *   client, so that rebuilding a server doesn't forget it.
 * - It is kept in memory. Pass a shared `store` when several processes serve
 *   the same endpoints.
 */
export function servePaymentsOnce<Server extends X402PaymentHooks>(
  server: Server,
  scope: object = server,
  options: Pick<X402PaymentGuardOptions, 'store'> = {},
): Server {
  const guard = paymentGuardFor(scope, options);
  guard.attach(server);
  guardsByServer.set(server, guard);
  return server;
}

function alreadyUsed({ transaction, network }: Settlement): Decision {
  return refuse(402, PAYMENT_ALREADY_USED, {
    message: transaction
      ? 'This payment was already used and settled.'
      : 'Another request already uses this payment.',
    transaction,
    network,
  });
}

function recordOf({ identifier }: Claim, settlement: Settlement = {}): string {
  return JSON.stringify({
    ...settlement,
    ...(identifier ? { identifier: { key: identifier.key, hash: identifier.hash } } : {}),
  } satisfies PaymentRecord);
}

/** The transaction in a settlement result or error, if there is one. */
function settlementOf(value: unknown): Settlement {
  const { transaction, network } = (value ?? {}) as Record<string, unknown>;
  return typeof transaction === 'string' && transaction !== ''
    ? { transaction, ...(typeof network === 'string' ? { network } : {}) }
    : {};
}

function ttlOf({ expiresAt }: Claim): number {
  return Math.max(1, Math.ceil(expiresAt - Date.now()));
}

/** The payer the facilitator verified, or the one in the payload it accepted. */
function payerKeyOf(
  { payload }: Payment,
  { network }: Asset,
  verified: string | undefined,
): string {
  const payer = verified ?? String(evmAuthorizationOf(payload).authorization?.from ?? '');
  return isSolanaNetwork(network) ? payer : payer.toLowerCase();
}

/**
 * What identifies a payment, from its decoded content: the token, payer and
 * nonce on EVM networks, the signed message on Solana. Undefined for a payload
 * this doesn't know.
 */
export function paymentKeyOf(
  { payload }: Pick<PaymentPayload, 'payload'>,
  { network, asset }: Asset,
): string | undefined {
  if (isSolanaNetwork(network)) {
    const message = svmMessageOf(payload.transaction);
    return message && paymentKey([network, message]);
  }
  const { method, authorization } = evmAuthorizationOf(payload);
  const nonce = integerOf(authorization?.nonce);
  if (typeof authorization?.from !== 'string' || nonce === undefined) return undefined;
  return paymentKey([
    network,
    method,
    asset.toLowerCase(),
    authorization.from.toLowerCase(),
    nonce.toString(),
  ]);
}

const paymentKey = (parts: string[]) => `payment:${sha256(JSON.stringify(parts))}`;

type EvmAuthorization = {
  from?: unknown;
  nonce?: unknown;
  validBefore?: unknown;
  deadline?: unknown;
};

function evmAuthorizationOf(payload: Record<string, unknown>): {
  method: string;
  authorization: EvmAuthorization | undefined;
} {
  return payload.permit2Authorization
    ? { method: 'permit2', authorization: payload.permit2Authorization as EvmAuthorization }
    : { method: 'eip3009', authorization: payload.authorization as EvmAuthorization | undefined };
}

/** A uint256 written in decimal or hex; `"7"`, `"07"` and `"0x7"` are the same one. */
function integerOf(value: unknown): bigint | undefined {
  if (typeof value !== 'string' || value === '') return undefined;
  try {
    return BigInt(value);
  } catch {
    return undefined;
  }
}

/**
 * The message the buyer signed. Not the whole transaction: the fee payer's
 * signature slot is empty at this point and can hold anything.
 */
function svmMessageOf(transaction: unknown): string | undefined {
  if (typeof transaction !== 'string') return undefined;
  const bytes = Buffer.from(transaction, 'base64');
  // One byte counts the signatures: a transaction has room for far fewer than 128.
  const start = 1 + (bytes[0] ?? 0) * SVM_SIGNATURE_BYTES;
  return bytes.length > start ? bytes.subarray(start).toString('base64') : undefined;
}

function expiryOf({ payload }: Pick<PaymentPayload, 'payload'>): number {
  const { authorization } = evmAuthorizationOf(payload);
  const seconds = Number(authorization?.validBefore ?? authorization?.deadline);
  return Number.isFinite(seconds) && seconds > 0
    ? Math.min(seconds * 1000 + CLAIM_MARGIN_MS, Date.now() + MAX_CLAIM_MS)
    : Date.now() + DEFAULT_CLAIM_MS;
}

/** The facilitator answered that it did not send the payment, so nothing was charged. */
function wasRefused(error: unknown): boolean {
  const { errorReason, transaction } = (error ?? {}) as {
    errorReason?: unknown;
    transaction?: unknown;
  };
  return typeof errorReason === 'string' && !transaction && !UNCERTAIN_REASONS.has(errorReason);
}

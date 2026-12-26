import { createHash } from 'node:crypto';
import type { HTTPRequestContext, RouteConfig, RoutesConfig } from '@x402/core/server';
import type { PaymentPayload } from '@x402/core/types';
import { RESPONSE_KEY_PREFIX, type X402PaymentStore } from './payment-store.js';
import type { StoredResponse } from './response-capture.js';

/** Key of the x402 extension. */
export const PAYMENT_IDENTIFIER_EXTENSION = 'payment-identifier';

const PAYMENT_ID = { minLength: 16, maxLength: 128, pattern: '^[a-zA-Z0-9_-]+$' } as const;
const PAYMENT_ID_RE = new RegExp(PAYMENT_ID.pattern);

/** What a route's `402` declares, as `@x402/extensions` publishes it. */
const DECLARATION = {
  info: { required: false },
  schema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: { required: { type: 'boolean' }, id: { type: 'string', ...PAYMENT_ID } },
    required: ['required'],
  },
};

export type X402PaymentIdentifierOptions = {
  /** How long a paid response can be asked for again. Defaults to 1 hour. */
  ttlMs?: number;
  /** Larger responses are not stored. Defaults to 256 KB. */
  maxResponseBytes?: number;
};

const DEFAULT_TTL_MS = 60 * 60_000;
const DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024;

/** How long a retry waits for the request that already has its identifier. */
const WAIT_MS = 30_000;
/** Once paid, the response follows at once, unless it is a stream or got lost. */
const RESPONSE_WAIT_MS = 5_000;
const FIRST_POLL_MS = 50;
const MAX_POLL_MS = 1_000;

/** An answer given instead of running the handler. */
export type Refusal = {
  status: 400 | 402 | 409 | 503;
  error: string;
  message: string;
  /** The transaction that already paid. */
  transaction?: string;
  network?: string;
  retryAfterSeconds?: number;
};
export type Decision = { refuse: Refusal } | { replay: StoredResponse };

/** A settled payment, or one that may have been. */
export type Settlement = { transaction?: string; network?: string };

type IdentifierRecord = Settlement & {
  /**
   * - `running`: the handler runs, nothing is charged yet.
   * - `settled`: charged; the response is being written.
   * - `done`: charged; the response is stored, if it could be.
   * - `unknown`: the settlement failed in a way that may still have charged.
   */
  state: 'running' | 'settled' | 'done' | 'unknown';
  /** Hash of the request the identifier was used for. */
  request: string;
};

export const sha256 = (value: string | Uint8Array) =>
  createHash('sha256').update(value).digest('hex');

/** `routes` with the extension declared on each one that doesn't declare it itself. */
export function declarePaymentIdentifier(routes: RoutesConfig): RoutesConfig {
  const declare = (route: RouteConfig): RouteConfig => ({
    ...route,
    extensions: { [PAYMENT_IDENTIFIER_EXTENSION]: DECLARATION, ...route.extensions },
  });
  if ('accepts' in routes) return declare(routes as RouteConfig);
  return Object.fromEntries(
    Object.entries(routes as Record<string, RouteConfig>).map(([key, route]) => [
      key,
      declare(route),
    ]),
  );
}

/** The buyer's identifier: `undefined` when there is none, `null` when it is malformed. */
export function paymentIdentifierOf({
  extensions,
}: Pick<PaymentPayload, 'extensions'>): string | null | undefined {
  const extension = extensions?.[PAYMENT_IDENTIFIER_EXTENSION] as
    | { info?: { id?: unknown } | null }
    | null
    | undefined;
  const id = extension?.info?.id;
  if (id === undefined || id === null) return undefined;
  return typeof id === 'string' &&
    id.length >= PAYMENT_ID.minLength &&
    id.length <= PAYMENT_ID.maxLength &&
    PAYMENT_ID_RE.test(id)
    ? id
    : null;
}

/**
 * Hash of what the buyer asked for: method, public path and query, and the
 * body when the framework has parsed it by now. Not the price: a buyer who
 * paid before it changed still gets the response.
 */
export function requestHashOf({ adapter, method, path }: HTTPRequestContext): string {
  const url = adapter.getUrl();
  const query = url.includes('?') ? url.slice(url.indexOf('?')).split('#')[0] : '';
  return sha256(
    JSON.stringify([method.toUpperCase(), path, query, bodyHashOf(adapter.getBody?.())]),
  );
}

function bodyHashOf(body: unknown): string | null {
  if (body === undefined || body === null) return null;
  if (body instanceof Uint8Array) return sha256(body);
  try {
    return sha256(JSON.stringify(body) ?? '');
  } catch {
    return null; // Not data, such as a stream: can't be compared.
  }
}

/** The identifiers in use and the responses they were paid for. */
export class PaymentIdentifiers {
  readonly ttlMs: number;
  readonly maxResponseBytes: number;

  constructor(
    private readonly store: X402PaymentStore,
    options: X402PaymentIdentifierOptions,
  ) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  }

  /** Scoped by payer, so that nobody else can take or read a buyer's identifier. */
  keyOf(id: string, payer: string): string {
    return `id:${sha256(JSON.stringify([payer, id]))}`;
  }

  /**
   * Takes the identifier for a request, or says what to answer instead. Waits
   * while another request with it is running; takes it over if that one fails.
   */
  async take(key: string, request: string, ttlMs: number): Promise<Decision | undefined> {
    const record: IdentifierRecord = { state: 'running', request };
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      if (await this.store.add(key, JSON.stringify(record), Math.max(ttlMs, this.ttlMs))) {
        return undefined;
      }
      const decision = await this.answerOf(key, request, deadline);
      if (decision) return decision;
    }
  }

  /**
   * What the request that has this identifier leads to, once it is known, or
   * `undefined` when it was not charged and the identifier is free again.
   */
  async answerOf(
    key: string,
    request: string,
    deadline = Date.now() + WAIT_MS,
  ): Promise<Decision | undefined> {
    let settledAt: number | undefined;
    for (let pollMs = FIRST_POLL_MS; ; pollMs = Math.min(pollMs * 1.5, MAX_POLL_MS)) {
      const value = await this.store.get(key);
      if (!value) return undefined;
      const record = JSON.parse(value) as IdentifierRecord;
      if (record.request !== request) {
        return refuse(409, 'payment_identifier_conflict', {
          message: 'This payment identifier was used for a different request.',
        });
      }
      const { transaction, network } = record;
      if (record.state === 'unknown') {
        return refuse(409, 'payment_outcome_unknown', {
          message:
            'The first payment with this identifier may have been charged. ' +
            'Check it before you pay again with a new identifier.',
          transaction,
          network,
        });
      }
      if (record.state === 'settled') settledAt ??= Date.now();
      const lost = settledAt !== undefined && Date.now() - settledAt >= RESPONSE_WAIT_MS;
      if (record.state === 'done' || lost) {
        const response = await this.store.get(RESPONSE_KEY_PREFIX + key);
        if (response) return { replay: JSON.parse(response) as StoredResponse };
        return refuse(409, 'payment_response_unavailable', {
          message: 'This payment identifier was already paid; its response is no longer available.',
          transaction,
          network,
        });
      }
      if (Date.now() >= deadline) {
        return refuse(409, 'payment_identifier_in_use', {
          message: 'A request with this payment identifier is still running. Retry shortly.',
          retryAfterSeconds: 5,
        });
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  async save(
    key: string,
    record: IdentifierRecord,
    ttlMs = 0,
    response?: StoredResponse,
  ): Promise<void> {
    const ttl = Math.max(ttlMs, this.ttlMs);
    // The response first: `done` without one means it is not coming.
    if (response) await this.store.set(RESPONSE_KEY_PREFIX + key, JSON.stringify(response), ttl);
    await this.store.set(key, JSON.stringify(record), ttl);
  }
}

export function refuse(
  status: Refusal['status'],
  error: string,
  { transaction, network, ...rest }: Omit<Refusal, 'status' | 'error'>,
): { refuse: Refusal } {
  return {
    refuse: {
      status,
      error,
      ...rest,
      ...(transaction ? { transaction, ...(network ? { network } : {}) } : {}),
    },
  };
}

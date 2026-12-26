import { AsyncLocalStorage } from 'node:async_hooks';
import type { ServerResponse } from 'node:http';

/** A response as it was sent, kept for a buyer who retries. */
export type StoredResponse = {
  status: number;
  headers: Record<string, string>;
  /** Base64. */
  body: string;
};

/** Belong to one connection or one visitor, or are set again on every response. */
const NOT_STORED: ReadonlySet<string> = new Set([
  'connection',
  'content-length',
  'date',
  'keep-alive',
  'set-cookie',
  'settlement-overrides',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

type Headers = Record<string, unknown>;
type Save = (response: StoredResponse | undefined) => void;
type RawResponse = Pick<
  ServerResponse,
  'statusCode' | 'getHeaders' | 'writeHead' | 'write' | 'end'
>;

export type ResponseCaptureOptions = {
  /** Headers set before the handler ran (CORS, request ids): not part of its response. */
  headersBefore?: Headers;
  /** The framework sends a `Buffer` as is only when the response says `isHtml` (Express). */
  bytesAsHtml?: boolean;
};

const current = new AsyncLocalStorage<ResponseCapture>();

/**
 * Copies what is written to a Node response, once {@link keep} asks for it.
 * It sees the bytes that leave the framework, after every serializer and
 * interceptor, so a retry gets exactly what the first request got.
 */
export class ResponseCapture {
  readonly bytesAsHtml: boolean;
  private save: Save | undefined;
  private maxBytes = 0;
  private head: { status: number; headers: Record<string, string> } | undefined;
  private chunks: Buffer[] | undefined = [];
  private size = 0;

  constructor(raw: RawResponse, options: ResponseCaptureOptions = {}) {
    this.bytesAsHtml = options.bytesAsHtml ?? false;
    const before = lowerCased(options.headersBefore ?? raw.getHeaders());
    const { writeHead, write, end } = raw;

    const start = (writeHeadArgs: unknown[] = []) => {
      if (this.head) return;
      const status = typeof writeHeadArgs[0] === 'number' ? writeHeadArgs[0] : raw.statusCode;
      const headers = { ...lowerCased(raw.getHeaders()), ...headersOfWriteHead(writeHeadArgs) };
      this.head = { status, headers: ownHeaders(headers, before) };
    };
    raw.writeHead = function (this: unknown, ...args: unknown[]) {
      start(args);
      return Reflect.apply(writeHead, raw, args);
    } as RawResponse['writeHead'];
    raw.write = ((...args: unknown[]) => {
      start();
      this.add(args);
      return Reflect.apply(write, raw, args);
    }) as RawResponse['write'];
    raw.end = ((...args: unknown[]) => {
      start();
      this.add(args);
      this.finish();
      return Reflect.apply(end, raw, args);
    }) as RawResponse['end'];
  }

  /** The capture of the request being handled, if its adapter made one. */
  static current(): ResponseCapture | undefined {
    return current.getStore();
  }

  /** Runs `fn` with this as {@link current}. */
  run<T>(fn: () => T): T {
    return current.run(this, fn);
  }

  /**
   * Calls `save` when the response has been written: with `undefined` when it
   * is larger than `maxBytes` or an error.
   */
  keep(maxBytes: number, save: Save): void {
    this.maxBytes = maxBytes;
    this.save = save;
  }

  private add([chunk, encoding]: unknown[]): void {
    if (!this.save || !this.chunks) return;
    if (typeof chunk !== 'string' && !(chunk instanceof Uint8Array)) return;
    const bytes =
      typeof chunk === 'string'
        ? Buffer.from(chunk, typeof encoding === 'string' ? (encoding as BufferEncoding) : 'utf8')
        : Buffer.from(chunk);
    this.size += bytes.length;
    if (this.size > this.maxBytes) this.chunks = undefined;
    else this.chunks.push(bytes);
  }

  private finish(): void {
    const { save, head, chunks } = this;
    this.save = undefined;
    if (!save) return;
    save(
      head && chunks && head.status < 400
        ? { ...head, body: Buffer.concat(chunks).toString('base64') }
        : undefined,
    );
  }
}

function lowerCased(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value != null) result[name.toLowerCase()] = String(value);
  }
  return result;
}

/** The headers given to `writeHead(status[, message][, headers])`, as an object or a list. */
function headersOfWriteHead(args: unknown[]): Record<string, string> {
  const headers = args.slice(1).find((arg) => typeof arg === 'object' && arg !== null);
  if (!Array.isArray(headers)) return lowerCased((headers ?? {}) as Headers);
  const pairs = Array.isArray(headers[0])
    ? (headers as [string, unknown][])
    : headers.flatMap((name, index) => (index % 2 === 0 ? [[name, headers[index + 1]]] : []));
  return lowerCased(Object.fromEntries(pairs) as Headers);
}

function ownHeaders(
  headers: Record<string, string>,
  before: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).filter(
      ([name, value]) => !NOT_STORED.has(name) && before[name] !== value,
    ),
  );
}

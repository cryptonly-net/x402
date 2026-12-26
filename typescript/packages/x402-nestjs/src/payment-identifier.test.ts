import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  Controller,
  Get,
  Inject,
  Module,
  Param,
  Post,
  Res,
  StreamableFile,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { map } from 'rxjs';
import {
  describePaymentIdentifiers,
  type PaidAnswer,
  type StartPaidApp,
} from '../../x402/src/payment-identifier.suite.fixture.js';
import { X402, X402Module, X402Service } from './index.js';

const ANSWER = Symbol('answer');
type Reply = { status(code: number): unknown; header(name: string, value: string): unknown };

@Controller('paid')
class PaidController {
  constructor(@Inject(ANSWER) private readonly answer: (kind: string) => Promise<PaidAnswer>) {}

  @X402()
  @Get(':kind')
  get(@Param('kind') kind: string, @Res({ passthrough: true }) res: Reply) {
    return this.serve(kind, res);
  }

  @X402()
  @Post(':kind')
  post(@Param('kind') kind: string, @Res({ passthrough: true }) res: Reply) {
    return this.serve(kind, res);
  }

  private async serve(kind: string, res: Reply) {
    const { status = 200, headers = {}, json, text, bytes, stream } = await this.answer(kind);
    res.status(status);
    for (const [name, value] of Object.entries(headers)) res.header(name, value);
    if (stream) return new StreamableFile(Readable.from(stream.map((chunk) => Buffer.from(chunk))));
    if (bytes) return new StreamableFile(bytes, { type: headers['content-type'] });
    // `secret` must never leave the app: the interceptor below removes it.
    return json ? { ...(json as object), secret: 'internal' } : text;
  }
}

/** Runs around the paywall, as an app's serializer does. */
class RemoveSecret implements NestInterceptor {
  intercept(_context: ExecutionContext, next: CallHandler) {
    return next.handle().pipe(
      map((value: unknown) => {
        // Fails on a value it doesn't expect, as such code does.
        if (typeof value === 'string' || value instanceof StreamableFile) return value;
        const { secret, ...rest } = value as Record<string, unknown>;
        return secret ? rest : { ...rest, unexpected: true };
      }),
    );
  }
}

const startOn =
  (platform: 'express' | 'fastify'): StartPaidApp =>
  async (options, answer) => {
    @Module({
      imports: [X402Module.forRoot(options)],
      controllers: [PaidController],
      providers: [{ provide: ANSWER, useValue: answer }],
    })
    class AppModule {}
    const app =
      platform === 'fastify'
        ? await NestFactory.create(AppModule, new FastifyAdapter(), { logger: false })
        : await NestFactory.create(AppModule, { logger: false });
    app.enableShutdownHooks([]);
    app.useGlobalInterceptors(new RemoveSecret());
    app.use((_req: unknown, res: { setHeader(name: string, value: string): void }, next: () => void) => {
      res.setHeader('x-request-id', randomUUID());
      next();
    });
    await app.listen(0, '127.0.0.1');
    return {
      url: await app.getUrl(),
      refresh: () => app.get(X402Service).refresh(),
      close: async () => {
        app.getHttpServer().closeAllConnections();
        await app.close();
      },
    };
  };

describe('payment identifiers (NestJS on Express)', () => {
  describePaymentIdentifiers(startOn('express'), { comparesBody: true });
});

describe('payment identifiers (NestJS on Fastify)', () => {
  describePaymentIdentifiers(startOn('fastify'), { comparesBody: true });
});

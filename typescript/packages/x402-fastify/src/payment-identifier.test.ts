import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import Fastify from 'fastify';
import {
  describePaymentIdentifiers,
  type StartPaidApp,
} from '../../x402/src/payment-identifier.suite.fixture.js';
import { cryptonlyPayments } from './index.js';

const start: StartPaidApp = async (options, answer) => {
  const app = Fastify({ forceCloseConnections: true });
  app.addHook('onRequest', async (_request, reply) => {
    reply.header('x-request-id', randomUUID());
  });
  await app.register(cryptonlyPayments, options);
  app.route({
    method: ['GET', 'POST'],
    url: '/paid/:kind',
    handler: async (request, reply) => {
      const { status = 200, headers = {}, json, text, bytes, stream } = await answer(
        (request.params as { kind: string }).kind,
      );
      reply.status(status).headers(headers);
      return reply.send(stream ? Readable.from(stream) : (json ?? bytes ?? text));
    },
  });
  const url = await app.listen({ port: 0, host: '127.0.0.1' });
  return {
    url,
    refresh: () => app.cryptonlyX402.refresh(),
    close: async () => void (await app.close()),
  };
};

describe('payment identifiers (Fastify)', () => {
  describePaymentIdentifiers(start, { comparesBody: false });
});

import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import express from 'express';
import {
  describePaymentIdentifiers,
  type StartPaidApp,
} from '../../x402/src/payment-identifier.suite.fixture.js';
import { cryptonlyPaymentMiddleware } from './index.js';

const start =
  (parseBodyFirst: boolean): StartPaidApp =>
  async (options, answer) => {
    const middleware = cryptonlyPaymentMiddleware(options);
    const app = express();
    app.use((_req, res, next) => {
      res.setHeader('x-request-id', randomUUID());
      next();
    });
    if (parseBodyFirst) app.use(express.json());
    app.use(middleware);
    app.all('/paid/:kind', async (req, res) => {
      const { status = 200, headers = {}, json, text, bytes, stream } = await answer(
        String(req.params.kind),
      );
      if (stream) {
        // Headers that only `writeHead` knows.
        res.writeHead(status, headers);
        for (const chunk of stream) res.write(chunk);
        return void res.end();
      }
      res.status(status).set(headers);
      if (json !== undefined) res.json(json);
      else res.send(bytes ?? text);
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    return {
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      refresh: middleware.refresh,
      close: async () => {
        middleware.close();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      },
    };
  };

describe('payment identifiers (Express)', () => {
  describePaymentIdentifiers(start(true), { comparesBody: true });
});

describe('payment identifiers (Express, body parsed after the middleware)', () => {
  describePaymentIdentifiers(start(false), { comparesBody: false });
});

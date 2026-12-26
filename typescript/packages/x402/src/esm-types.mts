// Type-checked only, never built or run. `@x402/core` has separate types for ES
// modules and for CommonJS, and its classes don't match across the two. This
// package is CommonJS, so what a seller passes in from an ES module must fit.
import { x402ResourceServer } from '@x402/core/server';
import { servePaymentsOnce } from './payment-guard.js';

export const server: x402ResourceServer = servePaymentsOnce(new x402ResourceServer(), {}).register(
  'eip155:8453',
  {} as Parameters<x402ResourceServer['register']>[1],
);

import { createMemoryPaymentStore } from './payment-store.js';

describe('createMemoryPaymentStore', () => {
  afterEach(() => jest.useRealTimers());

  it('adds a key once, until it expires or is deleted', async () => {
    jest.useFakeTimers({ now: 0 });
    const store = createMemoryPaymentStore();
    expect(await store.add('a', '1', 1000)).toBe(true);
    expect(await store.add('a', '2', 1000)).toBe(false);
    expect(await store.get('a')).toBe('1');
    jest.setSystemTime(1000);
    expect(await store.get('a')).toBeUndefined();
    expect(await store.add('a', '3', 1000)).toBe(true);
    await store.delete('a');
    expect(await store.add('a', '4', 1000)).toBe(true);
  });

  it('drops the oldest responses when full, never the other entries', async () => {
    const store = createMemoryPaymentStore({ maxResponseBytes: 10 });
    await store.set('id:1', 'x'.repeat(100), 1000);
    await store.set('response:1', '12345', 1000);
    await store.set('response:2', '12345', 1000);
    await store.set('response:2', '54321', 1000); // replaced, not counted twice
    expect(await store.get('response:1')).toBe('12345');
    await store.set('response:3', '1', 1000);
    expect(await store.get('response:1')).toBeUndefined();
    expect(await store.get('response:2')).toBe('54321');
    expect(await store.get('id:1')).toHaveLength(100);
  });
});

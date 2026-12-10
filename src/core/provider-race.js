import { withDeadline } from './network.js';

export async function firstSuccessfulProvider(providers, operation, { concurrency = 3, timeout = 20000, signal } = {}) {
  const controller = new AbortController();
  const raceSignal = AbortSignal.any([controller.signal, signal].filter(Boolean));
  let next = 0;
  async function worker() {
    while (!raceSignal.aborted && next < providers.length) {
      const provider = providers[next++];
      try {
        const value = await withDeadline(s => operation(provider, s), timeout, raceSignal);
        if (value) return { provider, value };
      } catch { /* try next */ }
    }
    throw new Error('No usable provider result');
  }
  try {
    return await Promise.any(Array.from({ length: Math.min(concurrency, providers.length) }, worker)).catch(() => null);
  } finally { controller.abort(); }
}

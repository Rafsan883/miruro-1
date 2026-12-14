import { AsyncLocalStorage } from 'node:async_hooks';

// Edge-safe request context using AsyncLocalStorage (enabled via nodejs_compat)
const _als = new AsyncLocalStorage();

export function withRequestBudget(operation, maximum = 150, waitUntil, signal) {
  return _als.run({ budget: { remaining: maximum }, waitUntil, signal }, operation);
}

export function registerBackground(promise) {
  _als.getStore()?.waitUntil?.(promise);
}

export function getRequestSignal() {
  return _als.getStore()?.signal;
}

export function providerFetch(url, options = {}) {
  const store = _als.getStore();
  if (store?.signal?.aborted) return Promise.reject(store.signal.reason);
  if (store?.budget && --store.budget.remaining < 0) {
    return Promise.reject(new Error('Provider request budget exhausted'));
  }
  const timeout = AbortSignal.timeout(12000);
  const signals = [options.signal, store?.signal, timeout].filter(Boolean);
  const signal = AbortSignal.any(signals);
  return globalThis.fetch(url, { ...options, signal });
}

export async function withDeadline(operation, milliseconds = 20000, parentSignal) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, getRequestSignal(), parentSignal].filter(Boolean));
  signal.throwIfAborted();
  const timer = setTimeout(() => controller.abort(new Error('Provider timed out')), milliseconds);
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([Promise.resolve().then(() => {
      signal.throwIfAborted();
      return operation(signal);
    }), aborted]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

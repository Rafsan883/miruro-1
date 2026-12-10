// Edge-safe network utilities - no Node-only imports on Cloudflare Workers
let _store = null;

export function withRequestBudget(operation, maximum = 150, waitUntil, signal) {
  const prev = _store;
  _store = { budget: { remaining: maximum }, waitUntil, signal };
  return Promise.resolve().then(operation).finally(() => { _store = prev; });
}

export function registerBackground(promise) { _store?.waitUntil?.(promise); }
export function getRequestSignal() { return _store?.signal; }

export function providerFetch(url, options = {}) {
  if (_store?.signal?.aborted) return Promise.reject(_store.signal.reason);
  if (_store?.budget && --_store.budget.remaining < 0) return Promise.reject(new Error('Provider request budget exhausted'));
  const timeout = AbortSignal.timeout(12000);
  const signals = [options.signal, _store?.signal, timeout].filter(Boolean);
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

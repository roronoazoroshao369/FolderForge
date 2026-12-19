/** One GET subscription per effect. Cleanup suppresses late callbacks, not the transport. */
export function startPolling<T>(
  request: () => Promise<T>,
  refreshMs: number,
  onData: (data: T) => void,
  onError: (error: unknown) => void,
) {
  let alive = true;
  let issued = 0;
  let settled = 0;
  const load = () => {
    const sequence = ++issued;
    // Reject only results superseded by a *settled* request. A newer pending
    // poll must not starve the view when requests take longer than refreshMs.
    const accept = () => {
      if (!alive || sequence <= settled) return false;
      settled = sequence;
      return true;
    };
    request().then(
      (data) => { if (accept()) onData(data); },
      (error: unknown) => { if (accept()) onError(error); },
    );
  };
  load();
  const timer = setInterval(load, refreshMs);
  return () => {
    alive = false;
    clearInterval(timer);
  };
}

// Keep the last confirmed state through failures. One retry per polling cycle.
export function watchGaming(
  lookup: (signal: AbortSignal) => Promise<boolean>,
  publish: (gaming: boolean) => void,
) {
  let stopped = false;
  let pending: AbortController | undefined;
  let timer: number | undefined;

  async function poll(retry = false) {
    if (stopped) return;
    let failed = false;
    if (!document.hidden) {
      const request = new AbortController();
      pending = request;
      const timeout = window.setTimeout(() => request.abort(), 2000);
      try {
        // Also bound connection discovery, which cannot itself be aborted.
        const aborted = new Promise<never>((_, reject) =>
          request.signal.addEventListener(
            "abort",
            () => reject(request.signal.reason),
            { once: true },
          ),
        );
        const result = await Promise.race([lookup(request.signal), aborted]);
        if (typeof result !== "boolean")
          throw new Error("Invalid gaming status");
        if (!stopped && !request.signal.aborted) publish(result);
      } catch {
        failed = true;
      } finally {
        window.clearTimeout(timeout);
        pending = undefined;
      }
    }
    if (stopped) return;
    const retrySoon = failed && !retry;
    timer = window.setTimeout(
      () => void poll(retrySoon),
      retrySoon ? 500 : 5000,
    );
  }
  void poll();
  return () => {
    stopped = true;
    window.clearTimeout(timer);
    pending?.abort();
  };
}

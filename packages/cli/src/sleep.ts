// The one abortable pause. Not in `commands/`: the loader treats every file there as a command.

/** Waits `ms`, or less when `signal` aborts. It resolves either way and never throws: the caller looks at the signal (or calls `signal.throwIfAborted()`). */
export const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });

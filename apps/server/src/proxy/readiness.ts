import { reasonOf, type Logger } from "../logger.ts";

/**
 * Whether Caddy has its base configuration. `setUp` is tried at start and again by every health check while it is
 * not ready, and says why it failed, once per distinct reason, so a Caddy that stays down does not fill the log
 * and one that changes its mind (refused, then a 500) is noticed.
 */
export function createProxyReadiness(options: { ensure: () => Promise<unknown>; log: () => Logger | undefined }) {
  let ready = false;
  let lastReason = "";
  return {
    isReady: () => ready,
    /** The reason the last attempt failed, "" when it worked. */
    lastReason: () => lastReason,
    async setUp(): Promise<void> {
      try {
        await options.ensure();
        ready = true;
        lastReason = "";
      } catch (e) {
        ready = false;
        const reason = reasonOf(e);
        if (reason !== lastReason) {
          lastReason = reason;
          options.log()?.warn({ reason }, "Caddy is not ready; deployments cannot be routed until it is.");
        }
      }
    },
  };
}

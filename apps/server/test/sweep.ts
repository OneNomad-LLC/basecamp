import { docker } from "../src/docker/client.ts";
import { LABEL_TEST_RUN } from "../src/docker/labels.ts";

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
};

/** True for a label value naming a test run (the suite process's id) that is no longer running. */
const dead = (value: string | undefined): boolean => {
  const pid = Number(value);
  return Number.isInteger(pid) && pid > 0 && pid !== process.pid && !alive(pid);
};

/**
 * Removes the containers and networks that a test run left behind when it was interrupted or timed out. Deploy tests
 * start containers that restart themselves, so one bad run would otherwise load every later run. Only objects that
 * carry the test-only label `dev.nomad-deploy.test-run`, whose run has ended, are touched; nothing else, and nothing
 * of a run that is still going on this daemon (another worktree's, say). Never throws: no Docker is not an error here.
 */
export async function sweepTestLeftovers(): Promise<{ containers: number; networks: number }> {
  const removed = { containers: 0, networks: 0 };
  try {
    const d = docker();
    for (const c of await d.listContainers({ all: true, filters: { label: [LABEL_TEST_RUN] } })) {
      if (!dead(c.Labels[LABEL_TEST_RUN])) continue;
      await d.getContainer(c.Id).remove({ force: true, v: true }).then(() => removed.containers++, () => undefined);
    }
    for (const n of await d.listNetworks({ filters: { label: [LABEL_TEST_RUN] } })) {
      if (!dead(n.Labels?.[LABEL_TEST_RUN])) continue;
      await d.getNetwork(n.Id).remove().then(() => removed.networks++, () => undefined);
    }
  } catch {
    /* no daemon: the tests that need one will say so */
  }
  return removed;
}

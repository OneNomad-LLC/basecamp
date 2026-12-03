import { docker } from "./client.ts";
import { isNotFound, mapDockerError } from "./errors.ts";

/** The BuildKit cache volume of an app's builds. The one place that knows the name rule. */
export const buildCacheVolume = (appId: string): string => `nomad-buildcache-${appId.replace(/[^a-zA-Z0-9_.-]/g, "_")}`;

/** Remove a volume. A volume that is already gone is fine. */
export async function removeVolume(name: string): Promise<void> {
  try {
    await docker().getVolume(name).remove();
  } catch (err) {
    if (!isNotFound(err)) throw mapDockerError(err, `volume "${name}"`);
  }
}

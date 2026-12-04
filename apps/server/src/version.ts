import { readFileSync } from "node:fs";

/** This server's version: the release the image was built as (the Dockerfile's CAMP_VERSION), or, run from the sources, this package's own. */
export function serverVersion(): string {
  return process.env.CAMP_VERSION || (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
}

import { readFileSync } from "node:fs";
import { Badge } from "./badge";
export const revalidate = 30;
// The build id is read at render time so a page cached by one build shows which build wrote it.
// NEXT_PUBLIC_VERSION is set at build time to tell two builds of the same code apart.
export default function Isr() {
  const build = readFileSync(".next/BUILD_ID", "utf8");
  return <p id="isr">generated {new Date().toISOString()} build {build} version {process.env.NEXT_PUBLIC_VERSION} <Badge /></p>;
}

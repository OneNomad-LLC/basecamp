import { createElement, type ReactElement } from "react";
import { scriptPath } from "./index.ts";

/**
 * The script tag as a component. In a Next.js app, put it once in the root layout:
 *
 *     import { SpeedInsights } from "@onenomad/insights/react";
 *     // ... inside <body>:  <SpeedInsights />
 *
 * It renders `<script defer src="/_basecamp/insights/script.js">`, which works from a server component (no hooks, no client code of its own).
 */
export function SpeedInsights(): ReactElement {
  return createElement("script", { src: scriptPath, defer: true });
}

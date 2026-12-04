import { INSIGHTS_INTAKE_PATH, INSIGHTS_SCRIPT_PATH, collectorSource } from "@onenomad/schema/insights/collector";

// Speed Insights for an app deployed with Basecamp. The script is served by your own server at `scriptPath` on the app's own address once the app's switch is on
// (`camp insights on`), so a page only needs the tag. It measures LCP, INP, CLS, FCP and TTFB with the browser's own PerformanceObserver, sets no cookie and reads no
// storage, and sends one report to `intakePath` when the page is hidden or left. `collectorSource` is the same script as text, for a page that has to inline it.

export { collectorSource };
export const scriptPath: string = INSIGHTS_SCRIPT_PATH;
export const intakePath: string = INSIGHTS_INTAKE_PATH;

/** The tag for the head of a page that is not React: `<script defer src="/_basecamp/insights/script.js"></script>`. */
export const scriptTag = (): string => `<script defer src="${INSIGHTS_SCRIPT_PATH}"></script>`;

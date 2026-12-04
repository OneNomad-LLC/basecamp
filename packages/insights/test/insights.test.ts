import { describe, expect, it } from "vitest";
import { collectorSource, intakePath, scriptPath, scriptTag } from "../src/index.ts";
import { SpeedInsights } from "../src/react.ts";

describe("@onenomad/insights", () => {
  it("names the script and the intake on the app's own address", () => {
    expect(scriptPath).toBe("/_basecamp/insights/script.js");
    expect(intakePath).toBe("/_basecamp/insights/v");
    expect(scriptTag()).toBe('<script defer src="/_basecamp/insights/script.js"></script>');
  });

  it("ships the script the server serves, a few kilobytes of it, and nothing that identifies a visitor", () => {
    expect(collectorSource.length).toBeLessThan(3500);
    expect(collectorSource).not.toMatch(/cookie|localStorage|sessionStorage|userAgent/);
  });

  it("is a React component that renders the same tag", () => {
    const el = SpeedInsights();
    expect(el.type).toBe("script");
    expect(el.props).toEqual({ src: "/_basecamp/insights/script.js", defer: true });
  });
});

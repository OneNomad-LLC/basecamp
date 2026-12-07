// Web Analytics (task 10.6): what the intake takes from the request's user agent, and nothing else of it: whether it is a robot, the device class, the browser and the
// operating system. The string itself is never stored. Rough on purpose: the common browsers and systems, and "Other" for the rest.

export interface Agent { bot: boolean; device: "desktop" | "mobile" | "tablet"; browser: string; os: string }

// Crawlers, monitors, link previews, scripts and headless browsers. A missing user agent is a robot too.
const BOT = /bot\b|crawl|spider|slurp|headless|lighthouse|pagespeed|preview|monitor|uptime|curl|wget|python|java\/|go-http|node-fetch|axios|okhttp|httpclient|libwww|facebookexternalhit|embedly|whatsapp|telegram|discord|slack|pingdom|gtmetrix|phantomjs|puppeteer|playwright/i;

export function parseAgent(ua: string | undefined): Agent {
  const u = ua ?? "";
  if (u.length < 10 || BOT.test(u)) return { bot: true, device: "desktop", browser: "Other", os: "Other" };
  const tablet = /iPad|Tablet|Kindle|Silk/i.test(u) || (/Android/i.test(u) && !/Mobile/i.test(u));
  const mobile = !tablet && /Mobi|iPhone|iPod|Android/i.test(u);
  const browser = /Edg(e|A|iOS)?\//.test(u) ? "Edge" : /OPR\/|Opera/.test(u) ? "Opera" : /SamsungBrowser/.test(u) ? "Samsung Internet" : /Firefox\/|FxiOS/.test(u) ? "Firefox"
    : /Chrome\/|CriOS/.test(u) ? "Chrome" : /Safari\//.test(u) ? "Safari" : "Other";
  const os = /Windows/.test(u) ? "Windows" : /iPhone|iPad|iPod/.test(u) ? "iOS" : /Android/.test(u) ? "Android" : /CrOS/.test(u) ? "ChromeOS" : /Mac OS X|Macintosh/.test(u) ? "macOS" : /Linux|X11/.test(u) ? "Linux" : "Other";
  return { bot: false, device: tablet ? "tablet" : mobile ? "mobile" : "desktop", browser, os };
}

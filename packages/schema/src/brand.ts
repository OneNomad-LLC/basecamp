// The only place the product's name appears: a rename is a change to this file alone
// (plus the installer, which cannot import it, and the install name prefix `nomad`, which stays so existing installs keep their data).
export const brand = {
  productName: "Nomad Basecamp",
  cliCommand: "camp",
  // The server-only admin command (install/camp-admin); a test keeps the wrapper's name in step with this.
  adminCommand: "camp-admin",
  npmScope: "@onenomad",
  // Secret bearer tokens start with this, so leaked ones are easy to spot and scan for.
  tokenPrefix: "camp_",
  // Environment variables the product reads start with this.
  envPrefix: "CAMP_",
} as const;

/** The campfire mark, the favicon of every page the server makes: served at /_plain/favicon.svg, and as a data: URL (faviconHref) on pages served on an
 *  app's own domain. CampfireMark in the dashboard's ui.tsx is the same drawing. Single quotes inside, so the data: URL sits in a double-quoted attribute. */
export const campfireSvg = "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'>" +
  "<path d='M16 2.5c1.2 3.6 6.8 7 6.8 13.2a6.8 6.8 0 0 1-13.6 0c0-3 1.6-5.1 3.3-6.8.3 2 1.3 3.4 2.8 4-.9-3.8-.6-7.3.7-10.4z' fill='#f97316'/>" +
  "<path d='M16.3 11.5c.6 2 3.4 3.6 3.4 6.6a3.7 3.7 0 0 1-7.4 0c0-1.6.8-2.7 1.8-3.6.2 1 .7 1.7 1.5 2-.3-1.8-.1-3.5.7-5z' fill='#fcd34d'/>" +
  "<g stroke='#a16207' stroke-width='3.4' stroke-linecap='round'><path d='M5 29l22-5.5'/><path d='M5 23.5L27 29'/></g></svg>";
export const faviconHref = `data:image/svg+xml,${encodeURIComponent(campfireSvg)}`;

/** The name of the cookie a browser session travels in. The server sets it and the OpenAPI document names it, from this one constant: over https with the
 *  `__Host-` prefix before it (the server's http/cookie.ts), which keeps an app on a subdomain from setting it. */
export const sessionCookieName = `${brand.cliCommand}_session`;

/** What a failed or cancelled deploy tells people to run to try again. The CLI and the server's diagnosis both print this one string. */
export const redeployCommand = `${brand.cliCommand} deploy --prod`;

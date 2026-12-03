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

/** The name of the cookie a browser session travels in. The server sets it and the OpenAPI document names it, from this one constant. */
export const sessionCookieName = `${brand.cliCommand}_session`;

/** What a failed or cancelled deploy tells people to run to try again. The CLI and the server's diagnosis both print this one string. */
export const redeployCommand = `${brand.cliCommand} deploy --prod`;

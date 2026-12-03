// The only place the product's name appears: these are placeholders,
// so a rename is a change to this file alone.
export const brand = {
  productName: "Nomad Deploy",
  cliCommand: "nd",
  // The server-only admin command (install/nd-admin); a test keeps the wrapper's name in step with this.
  adminCommand: "nd-admin",
  npmScope: "@nomad-deploy",
  // Secret bearer tokens start with this, so leaked ones are easy to spot and scan for.
  tokenPrefix: "ndt_",
  // Environment variables the product reads start with this.
  envPrefix: "ND_",
} as const;

/** The name of the cookie a browser session travels in. The server sets it and the OpenAPI document names it, from this one constant. */
export const sessionCookieName = `${brand.cliCommand}_session`;

/** What a failed or cancelled deploy tells people to run to try again. The CLI and the server's diagnosis both print this one string. */
export const redeployCommand = `${brand.cliCommand} deploy --prod`;

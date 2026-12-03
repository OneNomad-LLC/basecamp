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

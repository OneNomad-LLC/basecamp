// Stands in for node:crypto in the browser build (see vite.config.ts). Only newId uses it, and the dashboard never makes ids.
export function randomBytes(size: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(size));
}

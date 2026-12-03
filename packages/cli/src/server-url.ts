import { isIP } from "node:net";
import { brand } from "@nomad-deploy/schema/brand";
import { normalizeServerUrl } from "./config.ts";
import { usageError } from "./errors.ts";

// What a person types for a server is often just a host. A fresh server has no HTTPS until the owner sets a
// domain, so a bare IP address or localhost means plain http; any other bare host means https.

export interface ParsedServerInput {
  url: string;
  /** Set when the scheme was added here, so the command can say what it chose. */
  assumed: { scheme: "http" | "https"; why: string } | undefined;
}

const hasScheme = (s: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(s);

export function parseServerInput(raw: string): ParsedServerInput {
  const text = raw.trim();
  if (!text) throw usageError("The server address is empty.", `Give the full address, for example ${brand.cliCommand} login https://deploy.example.com.`);
  if (hasScheme(text)) return { url: normalizeServerUrl(text), assumed: undefined };
  let host: string;
  try {
    host = new URL(`http://${text}`).hostname;
  } catch {
    throw usageError(`"${raw}" is not a valid server address.`, "Give the host name or IP address, for example deploy.example.com or 203.0.113.7:8080.");
  }
  const bare = host.replace(/^\[|\]$/g, "");
  const plain = isIP(bare) !== 0 || bare === "localhost" || bare.endsWith(".localhost");
  const scheme = plain ? "http" : "https";
  const why = plain
    ? "plain http because the address is an IP address or localhost, which cannot have a public certificate"
    : "https because no scheme was given and the address is a host name; write http://... if the server has no certificate yet";
  return { url: normalizeServerUrl(`${scheme}://${text}`), assumed: { scheme, why } };
}

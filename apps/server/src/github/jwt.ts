import { createSign } from "node:crypto";

const b64 = (v: Buffer | string) => Buffer.from(v).toString("base64url");

/**
 * The short-lived RS256 JWT a GitHub App signs to authenticate as itself (`Authorization: Bearer <jwt>`).
 * https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app
 * `iat` is backdated 60 s for clock drift and `exp` is under GitHub's 10 minute ceiling.
 */
export function signAppJwt(appId: string | number, pem: string, nowMs: number = Date.now()): string {
  const now = Math.floor(nowMs / 1000);
  const body = `${b64(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64(
    JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(appId) }),
  )}`;
  return `${body}.${b64(createSign("RSA-SHA256").update(body).sign(pem))}`;
}

/* global URL */
// Pure helpers for the plain pages. No DOM here, so Node tests import this file directly.
// Written as plain JavaScript because the browser runs it as served.

/** The setup token from `#token=...`, or null. Never read from the query string. */
export function parseHashToken(hash) {
  if (typeof hash !== "string") return null;
  const m = /^#?(?:.*&)?token=([^&]*)/.exec(hash);
  if (!m) return null;
  try {
    const t = decodeURIComponent(m[1]).trim();
    return t === "" ? null : t;
  } catch {
    return null;
  }
}

/** A same-origin path to go to after sign-in, or `fallback`. Only `/x` shapes pass; `//x`, `/\x`, `https://x` do not. */
export function safeNext(value, fallback = "/") {
  if (typeof value !== "string") return fallback;
  if (!/^\/(?![/\\])/.test(value)) return fallback;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return fallback;
  try {
    if (new URL(value, "http://same.invalid").origin !== "http://same.invalid") return fallback;
  } catch {
    return fallback;
  }
  return value;
}

/** "bcdf ghjk" and "BCDF-GHJK" become "BCDF-GHJK". Null when the shape is wrong (the server checks the letters). */
export function normaliseCode(text) {
  if (typeof text !== "string") return null;
  const letters = text.replace(/[\s-]/g, "").toUpperCase();
  return /^[A-Z]{8}$/.test(letters) ? `${letters.slice(0, 4)}-${letters.slice(4)}` : null;
}

const networkError = {
  code: "network",
  message: "Could not reach the server.",
  hint: "Check your connection and try again.",
};

/**
 * One JSON request to the API. Never throws. Resolves to `{ ok: true, data }` or `{ ok: false, error }`,
 * where `error` is the API's error model (`code`, `message`, `hint`, `detail`) or a stand-in with
 * code "network" or "unexpected". A body is sent only when given: Fastify refuses an empty JSON body.
 * The default fetch mode ("cors") matters: it is what makes the browser send a real `Origin` header
 * under the pages' `Referrer-Policy: same-origin`, which the server's cross-site check needs.
 */
export async function request(fetchFn, method, path, body) {
  let res;
  try {
    res = await fetchFn(path, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    return { ok: false, error: networkError };
  }
  let data = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  if (res.ok) return { ok: true, data };
  if (data && typeof data.code === "string" && typeof data.message === "string") return { ok: false, error: data };
  return {
    ok: false,
    error: { code: "unexpected", message: `The server sent an unexpected answer (status ${res.status}).`, hint: "Try again in a moment." },
  };
}

/**
 * Splits an API error into messages for named form fields and one message for the form as a whole.
 * `fieldNames` are the body fields this form has. Returns `{ code, fields: { name: message }, form: string | null }`.
 */
export function describeError(error, fieldNames) {
  const fields = {};
  const issues = error?.code === "validation_failed" && Array.isArray(error.detail?.issues) ? error.detail.issues : [];
  for (const i of issues) {
    const name = String(i?.path ?? "").split(".")[0];
    if (fieldNames.includes(name) && !fields[name]) fields[name] = String(i.message);
  }
  // The password policy answers with the field in `detail.field` and the rule in the message.
  const field = error?.detail?.field;
  if (typeof field === "string" && fieldNames.includes(field) && !fields[field]) {
    fields[field] = [error.message, error.hint].filter(Boolean).join(" ");
  }
  if (Object.keys(fields).length > 0) return { code: error.code, fields, form: null };
  const text = [error?.message, error?.hint].filter(Boolean).join(" ");
  return { code: error?.code ?? "unexpected", fields, form: text || networkError.message };
}

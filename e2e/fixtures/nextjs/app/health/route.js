export const dynamic = "force-dynamic";

export function GET() {
  return globalThis.Response.json({ ok: true });
}

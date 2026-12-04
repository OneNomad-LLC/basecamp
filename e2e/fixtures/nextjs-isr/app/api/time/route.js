/* global Response */
export const dynamic = "force-dynamic";
export function GET() { return Response.json({ now: new Date().toISOString() }); }

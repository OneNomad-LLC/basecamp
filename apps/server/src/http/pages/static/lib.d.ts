export function parseHashToken(hash: string): string | null;
export function safeNext(value: unknown, fallback?: string): string;
export function normaliseCode(text: string): string | null;
export interface PageError { code: string; message: string; hint?: string; detail?: Record<string, unknown> }
export type PageResult<T = unknown> = { ok: true; data: T } | { ok: false; error: PageError };
export function request<T = unknown>(
  fetchFn: (url: string, init: RequestInit) => Promise<Pick<Response, "ok" | "status" | "json">>,
  method: string,
  path: string,
  body?: unknown,
): Promise<PageResult<T>>;
export function describeError(
  error: PageError | undefined,
  fieldNames: readonly string[],
): { code: string; fields: Record<string, string>; form: string | null };

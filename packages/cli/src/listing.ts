import { brand } from "@nomad-deploy/schema/brand";
import type { Command } from "commander";
import { usageError } from "./errors.ts";
import type { Context } from "./main.ts";
import { renderTable } from "./output.ts";

// Paging for list commands: the flags, following pages to the end, and printing one page. Shared by every list
// command. In --json mode the document is `{ "items": [...], "nextCursor": string | null }`, the API's own page.

const nd = brand.cliCommand;

export interface PageFlags {
  limit?: string;
  cursor?: string;
  all?: boolean;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface PageColumn<T> {
  header: string;
  value: (row: T) => string;
}

export function addPageFlags(cmd: Command): Command {
  return cmd
    .option("--limit <n>", "how many to show per page (1 to 100, default 50)")
    .option("--cursor <cursor>", "continue after the `nextCursor` of an earlier page")
    .option("--all", "follow the pages to the end and show everything");
}

const parseLimit = (raw: string | undefined): number | undefined => {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 100) {
    throw usageError(`--limit must be a whole number from 1 to 100, not "${raw}".`, "Use --all to see everything, or page with --cursor.");
  }
  return n;
};

/** Fetch one page, or every page from the cursor on with --all. */
export async function loadPages<T>(
  flags: PageFlags,
  fetchPage: (query: { limit: number; cursor?: string }) => Promise<Page<T>>,
): Promise<Page<T>> {
  const limit = parseLimit(flags.limit) ?? (flags.all ? 100 : 50);
  let cursor = flags.cursor;
  const items: T[] = [];
  for (;;) {
    const page = await fetchPage({ limit, ...(cursor && { cursor }) });
    items.push(...page.items);
    if (!flags.all || !page.nextCursor) return { items, nextCursor: page.nextCursor };
    cursor = page.nextCursor;
  }
}

/** Print a page: the aligned table for a person, the API's page for a program. `command` is how to ask for the next one. */
export function showPage<T>(ctx: Context, page: Page<T>, columns: readonly PageColumn<T>[], options: { empty: string; command: string }): void {
  const table = page.items.length
    ? renderTable(columns.map((c) => c.header), page.items.map((row) => columns.map((c) => c.value(row))), ctx.out.style)
    : options.empty;
  ctx.out.result(page, table);
  if (page.nextCursor) ctx.out.info(`There are more. Next page: \`${nd} ${options.command} --cursor ${page.nextCursor}\`, or add --all to see everything.`);
}

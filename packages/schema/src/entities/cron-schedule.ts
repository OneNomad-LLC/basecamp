// Cron schedule maths, pure: no database, no clock, no dependency (zone offsets come from Intl).
//
// A schedule is five fields, `minute hour day-of-month month day-of-week`, matched against the WALL CLOCK of a time zone:
//   numbers, ranges (`1-5`), steps (`*/15`, `10-40/5`, `5/10` = from 5 to the end), lists (`1,15`), `*`,
//   month names (jan-dec) and day names (sun-sat), 7 meaning Sunday. The macros @hourly @daily @weekly @monthly @yearly stand
//   for their fields. Seconds fields, `@reboot`, `?`, `L`, `W` and `#` are refused: a schedule is never finer than a minute.
//
// Classic cron rules kept on purpose:
//   - day-of-month and day-of-week: when BOTH are restricted (neither begins with `*`) a day matches if EITHER does; otherwise both must.
//   - a day-of-month that a month lacks (31 in April) just does not match that month.
//
// Daylight saving time, decided once (see the tests):
//   - the clock jumps forward: a wall time that does not exist runs once, at the moment the clock jumps (02:30 on the day New York
//     skips 02:00 to 03:00 runs at 03:00). Several skipped times, and a real one at that moment, are still one run.
//   - the clock goes back: a repeated wall time runs once, at its first occurrence. The repeated hour is not run twice.

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

export class ScheduleError extends Error {}

export interface Schedule {
  minutes: readonly number[];
  hours: readonly number[];
  daysOfMonth: ReadonlySet<number>;
  months: ReadonlySet<number>;
  daysOfWeek: ReadonlySet<number>;
  /** The field began with `*`: it does not restrict, and decides whether day-of-month and day-of-week are ORed. */
  domStar: boolean;
  dowStar: boolean;
}

const macros: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
};

const monthNames = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const dayNames = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

interface FieldSpec { name: string; min: number; max: number; names?: readonly string[]; offset?: number }
const fields: FieldSpec[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12, names: monthNames, offset: 1 },
  { name: "day of week", min: 0, max: 7, names: dayNames, offset: 0 },
];

function value(token: string, f: FieldSpec): number {
  const named = f.names?.indexOf(token.toLowerCase()) ?? -1;
  if (named >= 0) return named + (f.offset ?? 0);
  if (!/^\d{1,2}$/.test(token)) throw new ScheduleError(`"${token}" is not a valid ${f.name}.`);
  const n = Number(token);
  if (n < f.min || n > f.max) throw new ScheduleError(`The ${f.name} must be from ${f.min} to ${f.max}; got ${n}.`);
  return n;
}

function parseField(text: string, f: FieldSpec): Set<number> {
  const out = new Set<number>();
  if (text === "") throw new ScheduleError(`The ${f.name} field is empty.`);
  for (const part of text.split(",")) {
    const [range, stepText, extra] = part.split("/");
    if (extra !== undefined || range === "") throw new ScheduleError(`"${part}" is not a valid ${f.name}.`);
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d{1,2}$/.test(stepText) || Number(stepText) < 1) throw new ScheduleError(`The step in "${part}" must be a whole number of 1 or more.`);
      step = Number(stepText);
    }
    let lo: number;
    let hi: number;
    if (range === "*") { lo = f.min; hi = f.name === "day of week" ? 6 : f.max; }
    else if (range!.includes("-")) {
      const [a, b, more] = range!.split("-");
      if (more !== undefined || a === undefined || b === undefined) throw new ScheduleError(`"${part}" is not a valid range.`);
      lo = value(a, f); hi = value(b, f);
      if (lo > hi) throw new ScheduleError(`The range "${part}" runs backwards.`);
    } else {
      lo = value(range!, f);
      hi = stepText !== undefined ? (f.name === "day of week" ? 6 : f.max) : lo; // `5/10` means from 5 to the end
    }
    for (let n = lo; n <= hi; n += step) out.add(f.name === "day of week" && n === 7 ? 0 : n);
  }
  return out;
}

/** Parses a 5-field expression or one of the five macros. Throws `ScheduleError` with a sentence a person can act on. */
export function parseSchedule(expression: string): Schedule {
  let text = expression.trim().replace(/\s+/g, " ");
  if (text.startsWith("@")) {
    const mapped = macros[text.toLowerCase()];
    if (!mapped) throw new ScheduleError(`"${text}" is not supported. Use five fields, or one of ${Object.keys(macros).join(", ")}.`);
    text = mapped;
  }
  const parts = text.split(" ");
  if (parts.length !== 5) {
    throw new ScheduleError(parts.length === 6
      ? "A schedule has five fields (minute hour day-of-month month day-of-week); a seconds field is not supported, the smallest step is one minute."
      : `A schedule has five fields (minute hour day-of-month month day-of-week); this has ${parts.length}.`);
  }
  const [min, hour, dom, month, dow] = parts.map((p, i) => parseField(p, fields[i]!)) as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
  return {
    minutes: [...min].sort((a, b) => a - b), hours: [...hour].sort((a, b) => a - b), daysOfMonth: dom, months: month, daysOfWeek: dow,
    domStar: parts[2]!.startsWith("*"), dowStar: parts[4]!.startsWith("*"),
  };
}

// ---- time zones ------------------------------------------------------------------------------------------------

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
    formatters.set(timeZone, f);
  }
  return f;
}

/** Whether `timeZone` is an IANA zone this runtime knows (`UTC`, `Europe/London`). */
export function isValidTimeZone(timeZone: string): boolean {
  try { formatter(timeZone); return true; } catch { return false; }
}

/** Milliseconds to add to UTC to get the wall clock in `timeZone` at `instant`. */
function offsetAt(instant: number, timeZone: string): number {
  const parts = formatter(timeZone).formatToParts(new Date(instant));
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  const wall = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return wall - Math.floor(instant / 1000) * 1000;
}

/**
 * The instant a wall-clock time happens, as the wall time in UTC fields (`wall`). A repeated time gives its first occurrence; a time
 * that does not exist gives the moment the clock jumped over it.
 */
function wallToInstant(wall: number, timeZone: string): number {
  const before = offsetAt(wall - DAY_MS, timeZone);
  const after = offsetAt(wall + DAY_MS, timeZone);
  const found: number[] = [];
  for (const off of new Set([before, after])) {
    const t = wall - off;
    if (offsetAt(t, timeZone) === off) found.push(t);
  }
  if (found.length > 0) return Math.min(...found);
  // In a gap: `wall` read with the old offset lands after the jump. Find the jump by halving, a minute at a time.
  let hi = wall - before;
  let lo = hi - 2 * DAY_MS;
  while (hi - lo > MINUTE_MS) {
    const mid = lo + Math.floor((hi - lo) / 2 / MINUTE_MS) * MINUTE_MS;
    if (offsetAt(mid, timeZone) === before) lo = mid; else hi = mid;
  }
  return hi;
}

const SEARCH_DAYS = 366 * 8 + 3; // a 29 February can be eight years away across a century year

function dayMatches(s: Schedule, y: number, m: number, d: number): boolean {
  if (!s.months.has(m + 1)) return false;
  const dowOf = new Date(Date.UTC(y, m, d)).getUTCDay();
  const domOk = s.daysOfMonth.has(d);
  const dowOk = s.daysOfWeek.has(dowOf);
  return !s.domStar && !s.dowStar ? domOk || dowOk : domOk && dowOk;
}

/**
 * The first moment strictly after `after` that the schedule matches, in `timeZone`; null if it never matches within eight years
 * (`0 0 31 2 *`). Throws `ScheduleError` for a bad expression or an unknown zone.
 */
export function nextRun(expression: string | Schedule, timeZone: string, after: Date): Date | null {
  const s = typeof expression === "string" ? parseSchedule(expression) : expression;
  if (!isValidTimeZone(timeZone)) throw new ScheduleError(`"${timeZone}" is not a time zone this server knows. Use an IANA name such as Europe/London, or UTC.`);
  const afterMs = after.getTime();
  // The wall clock at `after`, then one minute on: the first wall time that can match.
  const startWall = Math.floor((afterMs + offsetAt(afterMs, timeZone)) / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  const first = new Date(startWall);
  const dayZero = Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), first.getUTCDate());
  for (let i = 0; i < SEARCH_DAYS; i++) {
    const day = new Date(dayZero + i * DAY_MS);
    const [y, m, d] = [day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()];
    if (!dayMatches(s, y, m, d)) continue;
    for (const h of s.hours) {
      for (const mi of s.minutes) {
        const wall = Date.UTC(y, m, d, h, mi);
        if (wall < startWall) continue;
        const t = wallToInstant(wall, timeZone);
        if (t > afterMs) return new Date(t);
      }
    }
  }
  return null;
}

/** `scheduleNext(job, now)`: when a job runs next after `now`. */
export const scheduleNext = (job: { schedule: string; timeZone: string }, now: Date): Date | null => nextRun(job.schedule, job.timeZone, now);

/** How many runs fall in (from, to], up to `cap`: for saying how many a stopped server missed. */
export function countRuns(expression: string | Schedule, timeZone: string, from: Date, to: Date, cap = 1000): number {
  let n = 0;
  let at = from;
  while (n < cap) {
    const next = nextRun(expression, timeZone, at);
    if (!next || next > to) break;
    n++;
    at = next;
  }
  return n;
}

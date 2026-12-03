// The one duration parser: `90`, `90s`, `15m`, `2h`, `30d`, `2w`. Each command says which units it accepts.
// Not in `commands/`: the loader treats every file there as a command.

const unitMs = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 } as const;
type Unit = keyof typeof unitMs;

/**
 * `raw` as milliseconds, or null when it is not a whole number followed by one of `units` (for example `"smh"`).
 * With `bareSeconds`, a number with no unit counts as seconds.
 */
export function parseDurationMs(raw: string, units: string, bareSeconds = false): number | null {
  const m = /^(\d+)\s*([smhdw]?)$/.exec(raw.trim());
  if (!m) return null;
  const unit = m[2] as Unit | "";
  if (unit === "" ? !bareSeconds : !units.includes(unit)) return null;
  return Number(m[1]) * unitMs[unit || "s"];
}

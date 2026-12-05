import { rolloutLimits, type RolloutStage } from "@onenomad/schema/entities/rollout";

// The stage machine of a rolling release (task 10.5): pure, so the rules are tested with no database or proxy.
// A release starts at stage 0 (the first stage's share of visitors on the new version). After a stage's wait it moves to the next; after the last stage's
// wait it completes (every visitor on the new version). The 5xx rule can end it at any time, held or not.

export interface MachineState {
  held: boolean;
  autoAdvance: boolean;
  stages: readonly RolloutStage[];
  stageIndex: number;
  stageStartedAt: Date;
  /** Requests the new version answered in this stage, and how many of them were 5xx. */
  requests: number;
  errors: number;
}

export type Decision = { do: "wait" } | { do: "advance" } | { do: "complete" } | { do: "rollback"; reason: string };

/** The new version's 5xx share in the stage, or null before it has answered enough requests for the rule to speak. */
export function errorRateOf(s: Pick<MachineState, "requests" | "errors">): number | null {
  return s.requests >= rolloutLimits.minRequests ? s.errors / s.requests : null;
}

/** When the stage's wait ends, or null when nothing will advance it by itself (held, or auto-advance off). */
export const advanceAt = (s: Pick<MachineState, "held" | "autoAdvance" | "stages" | "stageIndex" | "stageStartedAt">): Date | null =>
  s.held || !s.autoAdvance ? null : new Date(s.stageStartedAt.getTime() + (s.stages[s.stageIndex]?.waitMinutes ?? 0) * 60_000);

export function decide(s: MachineState, now: Date): Decision {
  const rate = errorRateOf(s);
  if (rate !== null && rate > rolloutLimits.maxErrorRate) {
    return { do: "rollback", reason: `The new version answered ${s.errors} of ${s.requests} requests with a 5xx status (${(rate * 100).toFixed(1)}%), over the ${rolloutLimits.maxErrorRate * 100}% limit.` };
  }
  const at = advanceAt(s);
  if (!at || now < at) return { do: "wait" };
  return { do: s.stageIndex + 1 >= s.stages.length ? "complete" : "advance" };
}

/** The share of visitors on the new version while `stageIndex` is current (100 once past the last stage). */
export const percentAt = (stages: readonly RolloutStage[], stageIndex: number): number => stages[stageIndex]?.percent ?? 100;

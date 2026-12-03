import { z } from "zod";

// The one mechanism for "an enumerated field of a response". Servers add values over time (a new deployment
// status, a new failure kind, a new error code) and that must not break a client built earlier, so a response schema
// never rejects a string it does not know. The known values stay as a list and a type, so code can still switch on them.
// Request schemas do not use this: they stay `z.enum`, because a client may only send what it chose from the list.

/** The known values, or any other string. `string & Record<never, never>` keeps editors offering the known ones. */
export type Open<T extends string> = T | (string & Record<never, never>);

/** The known values of an `Open` type, without the "any other string" part. */
export type Known<T> = T extends string ? (string extends T ? never : T) : T;

/** A string field whose known values are `values`; any other non-empty string also parses. */
export function openEnum<const V extends readonly [string, ...string[]]>(values: V): z.ZodType<Open<V[number]>> {
  return z.string().min(1).meta({
    type: "string",
    description: `One of the known values (${values.join(", ")}). A newer server may send others: treat an unknown value as a new kind of the nearest known one, never as an error.`,
    "x-known-values": [...values],
  }) as unknown as z.ZodType<Open<V[number]>>;
}

/** True when `value` is one of the known `values`; narrows it to them. */
export const isKnown = <const V extends readonly string[]>(values: V, value: string): value is V[number] => (values as readonly string[]).includes(value);

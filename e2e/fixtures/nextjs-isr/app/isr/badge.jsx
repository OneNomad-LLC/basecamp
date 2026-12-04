"use client";
// A client component whose code changes with NEXT_PUBLIC_VERSION, so two builds have different client chunk files.
export function Badge() {
  return <b id="badge">{process.env.NEXT_PUBLIC_VERSION}</b>;
}

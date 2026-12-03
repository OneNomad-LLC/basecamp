import { describe, expect, it } from "vitest";
import { rolledBackDeploymentSchema } from "@nomad-deploy/schema/entities/deployment";
import { savedSettingsNote } from "../src/deploy/rollback.ts";

// After a rollback the old version runs with the settings it was deployed with, but the app's saved settings are
// unchanged, so the next deploy uses them. The rollback answer says so, and only when the two differ.

const saved = { port: 4000, healthCheckPath: "/health", cpuLimit: 1, memoryLimitMb: 512, buildSettings: { builder: "auto", installCommand: null } as never };

describe("savedSettingsNote", () => {
  it("is null when the snapshot matches the saved settings", () => {
    expect(savedSettingsNote({ ...saved }, saved)).toBeNull();
  });

  it("is null when the snapshot says nothing (an old row): there is nothing to compare", () => {
    expect(savedSettingsNote(null, saved)).toBeNull();
    expect(savedSettingsNote({ rollback: { toDeploymentId: "dep_x" } }, saved)).toBeNull();
  });

  it("names each differing setting with both values, and says the next deploy uses the saved ones", () => {
    const note = savedSettingsNote({ ...saved, port: 3000, memoryLimitMb: 256 }, saved)!;
    expect(note).toContain("port 3000 (saved: 4000)");
    expect(note).toContain("memoryLimitMb 256 (saved: 512)");
    expect(note).not.toContain("healthCheckPath");
    expect(note).toContain("next deploy uses the saved");
    expect(note).toContain("nd apps set");
  });

  it("names changed build settings without printing them", () => {
    const note = savedSettingsNote({ ...saved, buildSettings: { builder: "dockerfile", installCommand: null } }, saved)!;
    expect(note).toContain("buildSettings");
    expect(note).not.toContain("dockerfile");
  });

  it("does not report a difference for a snapshot made before the build limits existed", () => {
    const before = { builder: "auto", rootDirectory: ".", installCommand: null, buildCommand: null, startCommand: null };
    const now = { ...before, buildMemoryLimitMb: null, buildTimeoutMinutes: null };
    expect(savedSettingsNote({ ...saved, buildSettings: before }, { ...saved, buildSettings: now as never })).toBeNull();
    // ... but a limit that was really changed since is reported
    expect(savedSettingsNote({ ...saved, buildSettings: before }, { ...saved, buildSettings: { ...now, buildMemoryLimitMb: 2048 } as never })).toContain("buildSettings");
  });

  it("the answer's schema carries the note beside the deployment", () => {
    expect(rolledBackDeploymentSchema.shape.note.safeParse(null).success).toBe(true);
    expect(rolledBackDeploymentSchema.shape.note.safeParse("x").success).toBe(true);
    expect(rolledBackDeploymentSchema.shape.id).toBeDefined();
  });
});

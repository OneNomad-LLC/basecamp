import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

// install/measure-memory.sh against a stand-in `docker` that prints canned answers, inside busybox (Alpine), so the
// parsing of docker's units, the roles, the totals and the JSON are checked without any real container.

const installDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../../install");
const fixture = mkdtempSync(join(tmpdir(), "nd-measure-"));
afterAll(() => rmSync(fixture, { recursive: true, force: true }));

// ps: the three platform containers, one app on the apps network, one builder. stats: one value in each unit docker prints.
writeFileSync(join(fixture, "docker"), `#!/bin/sh
case "$1" in
  version) exit 0 ;;
  ps)
    case "$*" in
      *name=*) printf 'x-server\\nx-postgres\\nx-caddy\\n' ;;
      *network=*) printf 'nd-dep_app1\\nx-server\\nx-caddy\\n' ;;
      *role=builder*) printf 'nd-builder-ab12\\n' ;;
    esac ;;
  stats)
    printf 'x-server\\t1.5GiB / 1.9GiB\\n'
    printf 'x-postgres\\t512MiB / 1.9GiB\\n'
    printf 'x-caddy\\t2097152B / 1.9GiB\\n'
    printf 'nd-dep_app1\\t2048KiB / 512MiB\\n'
    printf 'nd-builder-ab12\\t1GB / 512MiB\\n' ;;
  exec) printf 'anon 104857600\\nfile 20971520\\npeak 314572800\\nrss 204800\\n' ;;
esac
`);

function measure(args: string): { code: number; out: string } {
  const r = spawnSync("docker", ["run", "--rm", "-v", `${installDir}:/install:ro`, "-v", `${fixture}:/fixture:ro`, "alpine:3.20", "sh", "-c",
    `mkdir /fake && cp /fixture/docker /fake/docker && chmod +x /fake/docker && PATH=/fake:$PATH sh /install/measure-memory.sh --name x --seconds 1 --interval 1 ${args}`], { encoding: "utf8" });
  return { code: r.status ?? -1, out: r.stdout };
}

describe("install/measure-memory.sh", () => {
  it("converts every unit to MiB, labels roles, and adds up only the platform", () => {
    const r = measure("--json");
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out) as { containers: { role: string; name: string; medianMiB: number; maxMiB: number; anonMiB: number; fileMiB: number; cgroupPeakMiB: number; pid1RssMiB: number }[]; platform: { medianMiB: number } };
    const by = Object.fromEntries(j.containers.map((c) => [c.name, c]));
    expect(by["x-server"]).toMatchObject({ role: "platform", medianMiB: 1536, maxMiB: 1536, anonMiB: 100, fileMiB: 20, cgroupPeakMiB: 300, pid1RssMiB: 200 });
    expect(by["x-postgres"]).toMatchObject({ role: "platform", medianMiB: 512 });
    expect(by["x-caddy"]).toMatchObject({ role: "platform", medianMiB: 2 });
    expect(by["nd-dep_app1"]).toMatchObject({ role: "app", medianMiB: 2 });
    expect(by["nd-builder-ab12"]).toMatchObject({ role: "builder", medianMiB: 953.7 });
    expect(j.platform.medianMiB).toBe(2050); // 1536 + 512 + 2; the app and the builder are not part of it
  }, 60_000);

  it("prints a table by default and rejects bad arguments", () => {
    expect(measure("").out).toMatch(/platform\s+all three added up\s+\d+\s+2050\.0/);
    expect(measure("--bogus").code).toBe(2);
  }, 60_000);
});

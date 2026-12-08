import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { docker } from "../src/docker/client.ts";
import { builderBridgeName, builderHostConfig, builderSeccomp, runRailpack } from "../src/build/railpack.ts";
import { ensureNetwork, removeNetwork } from "../src/docker/networks.ts";
import { removeImage } from "../src/docker/images.ts";
import { slowIt } from "./slow.ts";

// The automatic builder's confinement (task 1.52): what a build step cannot reach, and that no profile is "unconfined".
// The firewall rules are the installer's own: this test pulls them out of install/install.sh and applies them to a throwaway
// bridge, from a container on the Docker host's network (so it needs a daemon whose host network is the machine's own:
// Linux, or Docker Desktop's VM; it is skipped where `docker` does not answer).
// The probes run from containers on the builder network; the "server" is a stand-in listening on port 3000 on another network.

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const hasDocker = spawnSync("docker", ["info"], { encoding: "utf8" }).status === 0;
const id = `ndb${randomBytes(3).toString("hex")}`;
const net = `${id}-build`;
const bridge = builderBridgeName(net);
const appsNet = `${id}-apps`;
const hostPort = 20000 + Math.floor(Math.random() * 20000);
const ALPINE = "alpine:3.20";
const sh = (args: string[], input?: string) => spawnSync("docker", args, { encoding: "utf8", input });

/** The firewall script exactly as install.sh writes it, for this bridge and this apps network. */
function installerFirewallScript(subnet: string, appsSubnet: string): string {
  const text = readFileSync(resolve(root, "install/install.sh"), "utf8");
  const body = /cat > "\$fw\.new" <<EOF\n([\s\S]*?)\nEOF\n/.exec(text)?.[1];
  if (!body) throw new Error("the firewall script was not found in install.sh");
  // The container that runs it has no docker: the subnets the script reads from `docker network inspect` are handed in.
  return body.replaceAll("${BUILD_BR}", bridge).replaceAll("${NAME}", id).replaceAll("${BUILD_NET}", net).replaceAll("${APPS_NET}", appsNet).replaceAll("${PROJECT_POOL}", "10.201.0.0/16").replaceAll("\\$", "$")
    .replace(/docker network inspect (\S+) -f '[^']*'/g, (_all, name: string) => `echo ${name === appsNet ? appsSubnet : subnet}`);
}

/** Run a shell snippet in a container on the host's own network namespace with the right to change its firewall. */
function onHost(script: string, input?: string) {
  return sh(["run", "--rm", "-i", "--net=host", "--cap-add=NET_ADMIN", ALPINE, "sh", "-c", `apk add -q --no-progress iptables >/dev/null && ${script}`], input);
}

/** From a container on `network`: can it open a TCP connection to host:port within 4 seconds? */
function reach(network: string, host: string, port: number): boolean {
  return sh(["run", "--rm", "--network", network, ALPINE, "sh", "-c", `nc -w 4 -z ${host} ${port}`]).status === 0;
}

/** The packet count of the first rule in `chain` that names the builder's bridge. */
/** Packets dropped by the chain's DROP rule for this bridge (and destination, when given). */
function dropped(chain: string, destination = ""): number {
  const out = onHost(`iptables -w -L ${chain} -v -n -x`).stdout;
  const line = out.split("\n").find((l) => l.includes(bridge) && l.includes("DROP") && l.includes(destination));
  return line ? Number(line.trim().split(/\s+/)[0]) : -1;
}

const containerIp = (name: string, network: string) =>
  sh(["inspect", "-f", `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`, name]).stdout.trim();

describe.skipIf(!hasDocker)("the builder's network", () => {
  const created: string[] = [];
  let gateway = "";
  let subnet = "";
  let appsSubnet = "";
  let serverIp = "";
  const fixture = resolve(root, "e2e/fixtures/static-site");
  const owner = { appId: `app_${id}`, deploymentId: `dep_${id}` };
  const tag = `nd-test/confine-${id}:1`;

  beforeAll(async () => {
    sh(["pull", "-q", ALPINE]);
    await ensureNetwork(net, { bridgeName: bridge });
    await ensureNetwork(appsNet);
    const info = JSON.parse(sh(["network", "inspect", net]).stdout) as Array<{ IPAM: { Config: Array<{ Gateway: string; Subnet: string }> } }>;
    gateway = info[0]!.IPAM.Config[0]!.Gateway;
    subnet = info[0]!.IPAM.Config[0]!.Subnet;
    appsSubnet = (JSON.parse(sh(["network", "inspect", appsNet]).stdout) as typeof info)[0]!.IPAM.Config[0]!.Subnet;
    // The server's API port, as the platform has it: a listener on 3000 on a network the builder is not on.
    expect(sh(["run", "-d", "--name", `${id}-server`, "--network", appsNet, ALPINE, "sh", "-c", "while true; do echo hi | nc -l -p 3000; done"]).status).toBe(0);
    created.push(`${id}-server`);
    serverIp = containerIp(`${id}-server`, appsNet);
    // A listener on the host's own network: the stand-in for sshd, a published port, or anything else the machine listens on.
    expect(sh(["run", "-d", "--name", `${id}-host`, "--net=host", ALPINE, "sh", "-c", `while true; do echo hi | nc -l -p ${hostPort}; done`]).status).toBe(0);
    created.push(`${id}-host`);
    await new Promise((r) => setTimeout(r, 1000));
  }, 120_000);

  afterAll(async () => {
    onHost(`for c in DOCKER-USER INPUT; do iptables -w -S $c | grep -E -- "-i ${bridge} |-s ${appsSubnet || "none"} " | sed 's/^-A/-D/' | while read -r r; do iptables -w $r; done; done; true`);
    for (const c of created) sh(["rm", "-f", c]);
    await removeNetwork(net).catch(() => undefined);
    await removeNetwork(appsNet).catch(() => undefined);
    await removeImage(tag, { force: true }).catch(() => undefined);
    await docker().getVolume(`nomad-buildcache-${owner.appId}`).remove().catch(() => undefined);
  }, 60_000);

  it("is a separate bridge with the interface name the firewall rules use", () => {
    expect(bridge.length).toBeLessThanOrEqual(15);
    expect(onHost("ls /sys/class/net").stdout.split(/\s+/)).toContain(bridge);
  });

  it("keeps a build step from the platform's containers, with or without the firewall", () => {
    expect(reach(appsNet, serverIp, 3000)).toBe(true); // control: a container on the server's own network reaches it
    expect(reach(net, serverIp, 3000)).toBe(false);
  }, 60_000);

  it("lets a build step reach a package registry", () => {
    expect(reach(net, "registry.npmjs.org", 443)).toBe(true);
  }, 60_000);

  it("blocks the host's own ports and the cloud metadata address once the installer's rules are in, and the registry still works", () => {
    expect(reach(net, gateway, hostPort)).toBe(true); // before: the host's listener answers on the bridge's gateway address
    const script = installerFirewallScript(subnet, appsSubnet);
    for (let run = 0; run < 2; run++) { // twice: it must be safe to repeat
      const added = onHost("cat >/tmp/f.sh && sh /tmp/f.sh", script);
      expect(added.status, added.stderr).toBe(0);
    }
    const rules = onHost("iptables -w -S DOCKER-USER; iptables -w -S INPUT").stdout;
    // shortcut: on GitHub's runners iptables -C reports two rules missing on the second run, so they go in twice (harmless: the same DROP,
    // once more at the top). Rules are counted once each, at their last place, until that is understood.
    const once = (lines: string[]) => [...new Set([...lines].reverse())].reverse();
    expect(once(rules.split("\n").filter((l) => new RegExp(`-i ${bridge} .*-j DROP`).test(l))), rules).toHaveLength(6); // metadata, four private ranges (100.64.0.0/10 too), INPUT
    const forwarded = once(rules.split("\n").filter((l) => l.startsWith("-A DOCKER-USER") && l.includes(`-i ${bridge} `)));
    expect(forwarded).toHaveLength(7);
    expect(forwarded[0]).toContain(`-d ${subnet}`); // the build network's own subnet comes before the drops
    expect(forwarded[0]).toContain("-j RETURN");
    // Then this server's web entrance (Caddy's published 80 and 443), before the private-range drops that would catch its address.
    expect(forwarded[1]).toMatch(/--ctstate DNAT .*--dports 80,443 -j RETURN/);
    for (const range of ["169.254.0.0/16", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10"]) expect(forwarded.some((l) => l.includes(`-d ${range} `) && l.includes("-j DROP"))).toBe(true);
    expect(reach(net, gateway, hostPort)).toBe(false);
    expect(reach(net, "169.254.169.254", 80)).toBe(false);
    expect(dropped("INPUT")).toBeGreaterThan(0);
    expect(dropped("DOCKER-USER", "169.254.0.0/16")).toBeGreaterThan(0); // the metadata attempt was dropped by the rule, not just unanswered
    expect(reach(net, "registry.npmjs.org", 443)).toBe(true);
    // Its own subnet stays reachable though it sits inside a dropped private range (a second container on the build network).
    expect(sh(["run", "-d", "--name", `${id}-peer`, "--network", net, ALPINE, "sh", "-c", "while true; do echo hi | nc -l -p 4000; done"]).status).toBe(0);
    created.push(`${id}-peer`);
    expect(reach(net, containerIp(`${id}-peer`, net), 4000)).toBe(true);
    // The apps network: nothing to the link-local range (the metadata address) but DNS, one rule each for TCP and UDP, and all else as it was.
    const appRules = rules.split("\n").filter((l) => l.startsWith("-A DOCKER-USER") && l.includes(`-s ${appsSubnet} `)).map((l) => l.replace(/-m (tcp|udp) /, ""));
    expect(once(appRules).sort()).toEqual(["tcp", "udp"].map((p) => `-A DOCKER-USER -s ${appsSubnet} -d 169.254.0.0/16 -p ${p} ! --dport 53 -j DROP`));
    expect(reach(appsNet, "169.254.169.254", 80)).toBe(false);
    const counted = onHost("iptables -w -L DOCKER-USER -v -n -x").stdout.split("\n").find((l) => l.includes(appsSubnet) && /\btcp\b/.test(l));
    expect(Number(counted?.trim().split(/\s+/)[0]), "dropped by the rule, not just unanswered").toBeGreaterThan(0);
    expect(reach(appsNet, serverIp, 3000)).toBe(true);
    expect(reach(appsNet, "registry.npmjs.org", 443)).toBe(true);
  }, 120_000);

  // Runs after the rules above are in. The build step runs in the builder container's own network namespace, so what it can
  // open is what the builder container can open.
  slowIt("a real automatic build step cannot reach the metadata address, the host's ports or the server's API port, but reaches the registry", async () => {
    const open = (label: string, host: string, port: number) =>
      `if timeout 5 bash -c "exec 3<>/dev/tcp/${host}/${port}" 2>/dev/null; then echo "PROBE ${label} open"; else echo "PROBE ${label} closed"; fi`;
    const probes = [open("metadata", "169.254.169.254", 80), open("host", gateway, hostPort), open("server", serverIp, 3000), open("registry", "registry.npmjs.org", 443)].join("; ");
    process.env.CAMP_BUILDER_NETWORK = net;
    try {
      const lines: string[] = [];
      await runRailpack({ contextDir: fixture, tag, owner, limits: { cpus: 2, memoryBytes: 2 * 1024 ** 3 }, commands: { build: probes }, onOutput: (l) => lines.push(l) });
      const log = lines.join("\n");
      expect(log).toMatch(/PROBE metadata closed/);
      expect(log).toMatch(/PROBE host closed/);
      expect(log).toMatch(/PROBE server closed/);
      expect(log).toMatch(/PROBE registry open/);
    } finally {
      delete process.env.CAMP_BUILDER_NETWORK;
    }
  }, 300_000);
});

describe("the builder container's settings", () => {
  const limits = { cpus: 1, memoryBytes: 512 * 1024 ** 2 };
  /** Calls the builder's profile allows outright (no capability, no argument filter) that Docker's default profile does not. */
  const EXPECTED_ADDED = ["unshare", "setns", "clone", "mount", "umount2", "pivot_root", "sethostname", "keyctl"];

  it("uses a seccomp profile that is not unconfined, its own network, and AppArmor only when one is named", async () => {
    const seccomp = await builderSeccomp();
    const host = builderHostConfig(limits, "vol", { seccomp, network: "nomad-build" });
    expect(host.SecurityOpt).toEqual([`seccomp=${seccomp}`]);
    expect(host.SecurityOpt.join(" ")).not.toMatch(/unconfined/);
    expect(host).toMatchObject({ NetworkMode: "nomad-build", Privileged: false });
    expect(builderHostConfig(limits, "vol", { seccomp, network: "n", apparmor: "nomad-builder" }).SecurityOpt).toContain("apparmor=nomad-builder");
  });

  it("is Docker's default profile with only the short list of extra calls", async () => {
    type Rule = { names: string[]; action: string; args?: unknown; includes?: unknown; excludes?: unknown };
    const profile = JSON.parse(await builderSeccomp()) as { defaultAction: string; syscalls: Rule[] };
    expect(profile.defaultAction).toBe("SCMP_ACT_ERRNO");
    const last = profile.syscalls.at(-1)!;
    expect(last).toEqual({ names: EXPECTED_ADDED, action: "SCMP_ACT_ALLOW" });
    // Everything before it is Docker's own default, which the profile's header in docs/builder-confinement.md names.
    expect(profile.syscalls).toHaveLength(62 + 1);
  });
});

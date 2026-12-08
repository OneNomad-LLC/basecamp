import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { brand } from "@onenomad/schema/brand";
import { deploymentFailureSchema } from "@onenomad/schema/entities/deployment";
import { newId } from "@onenomad/schema/ids";
import { diagnose, diagnosisKinds, matchers, printedAddress, withoutEchoedCommand, type DiagnoseFacts } from "./diagnose.ts";

const nd = brand.cliCommand;
const base: DiagnoseFacts = {
  step: "health_check",
  deploymentId: "dep_new",
  appSlug: "web",
  port: 3000,
  memoryLimitMb: 512,
  lastLines: [],
  liveDeploymentId: "dep_old",
};
const deploy = (over: Partial<DiagnoseFacts>): DiagnoseFacts => ({ ...base, ...over });
const running = { exited: false, exitCode: null, oomKilled: false };
const exited = (exitCode: number, oomKilled = false) => ({ exited: true, exitCode, oomKilled });
const refused = { port: 3000, path: "/", saw: "refused" as const, waitedSeconds: 60 };
const build = (buildStep: string, lastLines: string[], over: Partial<DiagnoseFacts> = {}): DiagnoseFacts =>
  deploy({ step: "build", buildStep, lastLines, ...over });

describe("result shape", () => {
  it("fills the public failure shape and adds kind, command and the serving deployment", () => {
    const d = diagnose(deploy({ container: running, check: refused, lastLines: ["Example app listening on port 8080"] }));
    // The fixture ids are not real ids, so check the shape with a real one in the serving slot.
    expect(deploymentFailureSchema.safeParse({ ...d, servingDeploymentId: newId("dep") }).success).toBe(true);
    expect(d.kind).toBe("wrong_port");
    expect(d.servingDeploymentId).toBe("dep_old");
    expect(d.reason).toContain("Production is unaffected: dep_old is still serving traffic.");
  });

  it("says plainly when nothing was live before", () => {
    const d = diagnose(deploy({ liveDeploymentId: null, container: exited(1), lastLines: ["boom"] }));
    expect(d.reason).toContain("nothing is serving traffic");
    expect(d.servingDeploymentId).toBeNull();
  });

  it("keeps only the last 30 lines", () => {
    const d = diagnose(deploy({ lastLines: Array.from({ length: 100 }, (_, i) => `line ${i}`) }));
    expect(d.lastLines).toHaveLength(30);
    expect(d.lastLines.at(-1)).toBe("line 99");
  });

  it("says a restart interrupted the deployment, and that the app is fine", () => {
    const d = diagnose(deploy({ step: "build", interrupted: true }));
    expect(d.kind).toBe("server_restarted");
    expect(d.reason).toContain("restarted");
    expect(d.reason).toContain("Production is unaffected: dep_old");
    expect(d.command).toBe(`${nd} deploy --prod`);
  });

  it("blames the proxy, not the app, when the route switch failed", () => {
    const d = diagnose(deploy({ step: "switch_traffic", container: running, lastLines: ["The proxy could not update route a.test: connection refused"] }));
    expect(d.kind).toBe("proxy_unavailable");
    expect(d.reason).toContain("Nothing is wrong with the app");
    expect(d.reason).toContain("Production is unaffected: dep_old");
    expect(d.command).toBe(`${nd} deploy --prod`);
    expect(d.nextAction).toContain("the command below");
  });

  it("address_conflict: names the address, says nothing changed, and does not blame the app", () => {
    const d = diagnose(deploy({ step: "switch_traffic", addressConflict: "a-b-c.203-0-113-5.sslip.io" }));
    expect(d.kind).toBe("address_conflict");
    expect(d.reason).toContain("a-b-c.203-0-113-5.sslip.io");
    expect(d.reason).toContain("nothing was changed");
    expect(d.nextAction).toContain("Rename");
  });

  it("route_not_serving: says the proxy could not reach the new version and that the route was put back", () => {
    const d = diagnose(deploy({ step: "switch_traffic", container: running, routeProbe: "the proxy answered HTTP 502" }));
    expect(d.kind).toBe("route_not_serving");
    expect(d.reason).toContain("HTTP 502");
    expect(d.reason).toContain("Nothing is wrong with the app");
    expect(d.nextAction).toContain("apps network");
  });

  it("certificate_not_issued: names the address and the wait, lists what to check in order, never blames the app, and wins over route_not_serving", () => {
    const d = diagnose(deploy({ step: "switch_traffic", container: running, certificateWait: { host: "web-proj.basecamp.example.com", waitedSeconds: 120 }, routeProbe: "the proxy answered HTTP 502" }));
    expect(d.kind).toBe("certificate_not_issued");
    expect(d.reason).toContain("web-proj.basecamp.example.com had no certificate after 120 seconds");
    expect(d.reason).toContain("Nothing is wrong with the app");
    expect(d.nextAction).toMatch(/wildcard.*not proxied/);
    expect(d.nextAction).toContain("ports 80 and 443");
    expect(d.nextAction).toContain("rate limit");
    expect(d.nextAction).toContain("docker logs nomad-caddy");
    expect(d.command).toBe(`${nd} deploy --prod`);
  });

  it("address_unavailable: says what was wrong and what to do, and does not blame the app", () => {
    const d = diagnose(deploy({ step: "start_container", addressProblem: '"deploy.example.com" is not an IP address, so no automatic address can be made from it.' }));
    expect(d.kind).toBe("address_unavailable");
    expect(d.reason).toContain("deploy.example.com");
    expect(d.reason).toContain("Nothing is wrong with the app.");
    expect(d.nextAction).toContain("--public-url");
  });

  it.each([
    ["no punctuation", "fatal: cannot read config file", "fatal: cannot read config file. Production"],
    ["a full stop", "fatal: cannot read config file.", "fatal: cannot read config file. Production"],
    ["an exclamation mark", "fatal: out of luck!", "fatal: out of luck! Production"],
    ["a colon", "fatal: details follow:", "fatal: details follow. Production"],
    ["trailing whitespace", "fatal: cannot read config file \t ", "fatal: cannot read config file. Production"],
    ["a closing quote", 'fatal: no such key "port"', 'fatal: no such key "port". Production'],
  ])("a quoted log line with %s still joins into well-formed sentences", (_name, line, expected) => {
    const d = diagnose(deploy({ container: exited(1), lastLines: [line] }));
    expect(d.reason).toContain(expected);
    expect(d.reason).not.toMatch(/[^.!?"] Production/);
    expect(d.reason).not.toMatch(/[:;,]\./);
    expect(d.reason).toMatch(/serving traffic\.$/);
  });

  it("every kind has a matcher except the fallback, and no matcher is listed twice", () => {
    const kinds = matchers.map((m) => m.kind);
    expect(new Set(kinds).size).toBe(kinds.length);
    expect([...kinds, "unrecognised"].sort()).toEqual([...diagnosisKinds].sort());
  });
});

describe("the disk is nearly full", () => {
  it("a refused build says how much is free and how to make room", () => {
    const d = diagnose(build("detect", [], { diskLow: { freeBytes: 3 * 1024 ** 3, totalBytes: 154 * 1024 ** 3 } }));
    expect(d.kind).toBe("disk_full");
    expect(d.reason).toContain("only 3.0 GB of the server's 154.0 GB disk is free");
    expect(d.nextAction).toContain(`${nd} apps set web --rollback-versions 3`);
  });
});

describe("the code could not be fetched from GitHub", () => {
  const source = (problem: NonNullable<DiagnoseFacts["source"]>["problem"], detail?: string) =>
    diagnose(build("", [], { source: { problem, repository: "acme/web", ...(detail && { detail }) } }));

  it.each([
    ["gone", "source_unavailable", "no repository acme/web"],
    ["access", "source_unavailable", "no longer lets this server read acme/web"],
    ["unavailable", "source_unavailable", "could not be reached"],
    ["unsafe", "source_unavailable", "not safe to unpack"],
    ["too_large", "source_too_large", "larger than this server accepts"],
  ] as const)("%s is %s, names the repository and says what to do next", (problem, kind, words) => {
    const d = source(problem);
    expect(d.kind).toBe(kind);
    expect(d.step).toBe("build");
    expect(d.reason).toContain(words);
    expect(d.reason).toContain("acme/web");
    expect(d.nextAction.length).toBeGreaterThan(20);
    expect(d.servingDeploymentId).toBe("dep_old");
  });

  it("points at the sync command where one command fixes it", () => {
    expect(source("access").command).toBe(`${nd} apps sync --app web --force`);
    expect(source("unavailable", "GitHub answered 502").reason).toContain("GitHub answered 502");
    expect(source("gone").command).toBeNull();
  });
});

describe("printedAddress", () => {
  it.each([
    ["Example app listening on port 8080", 8080, false],
    ["   - Local:        http://localhost:8080", 8080, true],
    ["  ▲ Next.js 14.2.3\n".trim() + " started server on 0.0.0.0:8080, url: http://localhost:8080", 8080, false],
    [" * Running on http://127.0.0.1:5000", 5000, true],
    ['{"level":30,"msg":"Server listening at http://127.0.0.1:8080"}', 8080, true],
    ["INFO:     Uvicorn running on http://0.0.0.0:8000 (Press CTRL+C to quit)", 8000, false],
    ["[2024-05-01] Listening at: http://0.0.0.0:8000 (7)", 8000, false],
  ])("reads %j", (line, port, loopback) => {
    expect(printedAddress([line])).toEqual({ port, loopback });
  });

  it("ignores lines that are not an announcement, and address-in-use errors", () => {
    expect(printedAddress(["connect ECONNREFUSED 127.0.0.1:5432"])).toBeNull();
    // The app's own output is not trusted: a number that is not a port is never suggested.
    expect(printedAddress(["Listening on http://0.0.0.0:99999"])).toBeNull();
    expect(printedAddress(["Server started, port 70000"])).toBeNull();
    expect(printedAddress(["Listening on port 8080", "Listening on http://0.0.0.0:99999"])).toEqual({ port: 8080, loopback: false });
    expect(printedAddress(["Error: listen EADDRINUSE: address already in use :::3000"])).toBeNull();
  });

  it("takes the last announcement", () => {
    expect(printedAddress(["Listening on port 1111", "Listening on port 2222"])?.port).toBe(2222);
  });
});

describe("deploy failures", () => {
  it("wrong_port: names both ports and the command that sets it (the approved design's case)", () => {
    const d = diagnose(deploy({
      container: running,
      check: refused,
      lastLines: ["> web@1.0.0 start", "> node server.js", "Example app listening on port 8080"],
    }));
    expect(d.kind).toBe("wrong_port");
    expect(d.reason).toContain("nothing answered on port 3000");
    expect(d.reason).toContain("listening on port 8080");
    expect(d.command).toBe(`${nd} apps set web --port 8080 && ${nd} deploy --prod`);
    expect(d.nextAction).toContain("the command below"); // the command is its own field, not repeated in the sentence
    expect(d.nextAction).not.toContain("--port 8080");
  });

  it("wrong_port: Next.js standalone output", () => {
    const d = diagnose(deploy({
      container: running,
      check: { ...refused, port: 3000 },
      lastLines: ["   ▲ Next.js 14.2.3", "   - Local:        http://localhost:8080", "   - Network:      http://0.0.0.0:8080", " ✓ Ready in 412ms"],
    }));
    expect(d.kind).toBe("wrong_port");
    expect(d.command).toContain("--port 8080");
    // It also says the app listens on loopback only.
    expect(d.reason).toContain("127.0.0.1");
  });

  it("localhost_only: the right port but only on 127.0.0.1", () => {
    const d = diagnose(deploy({
      container: running,
      check: refused,
      lastLines: ["{\"level\":30,\"msg\":\"Server listening at http://127.0.0.1:3000\"}"],
    }));
    expect(d.kind).toBe("localhost_only");
    expect(d.reason).toContain("127.0.0.1");
    expect(d.nextAction).toContain("0.0.0.0");
  });

  it("localhost_only: Flask development server", () => {
    const d = diagnose(deploy({
      port: 5000,
      container: running,
      check: { ...refused, port: 5000 },
      lastLines: [" * Serving Flask app 'app'", " * Running on http://127.0.0.1:5000", "Press CTRL+C to quit"],
    }));
    expect(d.kind).toBe("localhost_only");
  });

  it("health_refused: nothing answered and no port is visible", () => {
    const d = diagnose(deploy({ container: running, check: refused, lastLines: ["booting...", "loaded config"] }));
    expect(d.kind).toBe("health_refused");
    expect(d.reason).toContain("nothing answered on port 3000");
    expect(d.nextAction).toContain("PORT environment variable");
  });

  it("exited_early: reports the code and the last error line", () => {
    const d = diagnose(deploy({
      container: exited(1),
      check: refused,
      lastLines: [
        "/app/server.js:14",
        "    throw new Error('config is invalid');",
        "Error: config is invalid",
        "    at Object.<anonymous> (/app/server.js:14:11)",
        "Node.js v20.11.1",
      ],
    }));
    expect(d.kind).toBe("exited_early");
    expect(d.reason).toContain("exited with code 1");
    expect(d.reason).toContain("Error: config is invalid");
    expect(d.command).toBe(`${nd} logs web --deployment dep_new`);
    expect(d.nextAction).not.toContain(d.command!);
  });

  it("exited_early: exit code 0 says the app finished instead of staying up", () => {
    const d = diagnose(deploy({ container: exited(0), lastLines: ["done"] }));
    expect(d.kind).toBe("exited_early");
    expect(d.reason).toContain("code 0");
    expect(d.reason).toContain("keep running");
  });

  it("missing_env_var: names the variable", () => {
    const d = diagnose(deploy({
      container: exited(1),
      lastLines: ["Error: Environment variable not found: DATABASE_URL.", "  -->  schema.prisma:3"],
    }));
    expect(d.kind).toBe("missing_env_var");
    expect(d.reason).toContain("DATABASE_URL");
  });

  it("missing_env_var: a Python KeyError on os.environ", () => {
    const d = diagnose(deploy({
      container: exited(1),
      lastLines: ["Traceback (most recent call last):", '  File "/app/main.py", line 4, in <module>', "    key = os.environ['SECRET_KEY']", "KeyError: 'SECRET_KEY'"],
    }));
    expect(d.kind).toBe("missing_env_var");
    expect(d.reason).toContain("SECRET_KEY");
  });

  it("missing_module: a crashed Node process", () => {
    const d = diagnose(deploy({
      container: exited(1),
      lastLines: [
        "node:internal/modules/cjs/loader:1080",
        "  throw err;",
        "  ^",
        "Error: Cannot find module 'express'",
        "Require stack:",
        "- /app/server.js",
        "  code: 'MODULE_NOT_FOUND',",
      ],
    }));
    expect(d.kind).toBe("missing_module");
    expect(d.reason).toContain("express");
    expect(d.nextAction).toContain("dependencies");
  });

  it("missing_module: a missing local file is said as a file", () => {
    const d = diagnose(deploy({ container: exited(1), lastLines: ["Error: Cannot find module './dist/server.js'"] }));
    expect(d.kind).toBe("missing_module");
    expect(d.reason).toContain("file ./dist/server.js");
  });

  it("missing_module: Python", () => {
    const d = diagnose(deploy({ container: exited(1), lastLines: ["ModuleNotFoundError: No module named 'flask'"] }));
    expect(d.kind).toBe("missing_module");
    expect(d.reason).toContain("flask");
  });

  it("start_command_not_found: exit 127", () => {
    const d = diagnose(deploy({ container: exited(127), lastLines: ["/bin/sh: 1: gunicorn: not found"] }));
    expect(d.kind).toBe("start_command_not_found");
  });

  it("port_in_use", () => {
    const d = diagnose(deploy({ container: exited(1), lastLines: ["Error: listen EADDRINUSE: address already in use :::3000"] }));
    expect(d.kind).toBe("port_in_use");
  });

  it("out_of_memory at run time: states the limit and the command to raise it", () => {
    const d = diagnose(deploy({ container: exited(137, true), lastLines: ["<--- Last few GCs --->"], memoryLimitMb: 256 }));
    expect(d.kind).toBe("out_of_memory");
    expect(d.reason).toContain("256 MB");
    expect(d.command).toBe(`${nd} apps set web --memory 512 && ${nd} deploy --prod`);
  });

  it("out_of_memory when killed with 137 though Docker's out-of-memory flag was missed (cgroup v2)", () => {
    const d = diagnose(deploy({ container: exited(137), lastLines: ["allocating"], memoryLimitMb: 256 }));
    expect(d.kind).toBe("out_of_memory");
    expect(d.reason).toContain("256 MB");
    expect(d.reason).toContain("exit code 137");
    expect(diagnose(deploy({ container: exited(1), lastLines: ["allocating"] })).kind).toBe("exited_early");
  });

  it("health_path_not_found: 404", () => {
    const d = diagnose(deploy({ container: running, check: { port: 3000, path: "/healthz", saw: { status: 404 } }, lastLines: ["GET /healthz 404"] }));
    expect(d.kind).toBe("health_path_not_found");
    expect(d.reason).toContain("/healthz");
    expect(d.reason).toContain("404");
    expect(d.nextAction).toContain("--health-path");
  });

  it("health_status_error: 5xx means the app is failing", () => {
    const d = diagnose(deploy({ container: running, check: { port: 3000, path: "/", saw: { status: 500 } }, lastLines: ["TypeError: Cannot read properties of undefined (reading 'rows')"] }));
    expect(d.kind).toBe("health_status_error");
    expect(d.reason).toContain("the app itself is failing");
  });

  it("health_status_error: 401 says the path asks for a sign-in", () => {
    const d = diagnose(deploy({ container: running, check: { port: 3000, path: "/", saw: { status: 401 } } }));
    expect(d.kind).toBe("health_status_error");
    expect(d.reason).toContain("sign-in");
  });

  it("health_timeout: running but no answer in time", () => {
    const d = diagnose(deploy({ container: running, check: { port: 3000, path: "/", saw: "timeout", waitedSeconds: 60 }, lastLines: ["Compiling..."] }));
    expect(d.kind).toBe("health_timeout");
    expect(d.reason).toContain("within 60 seconds");
    expect(d.nextAction).toContain("lighter route");
  });

  it("wrong_port also covers a timeout when the port is visible", () => {
    const d = diagnose(deploy({ container: running, check: { port: 3000, path: "/", saw: "timeout" }, lastLines: ["Listening on port 4000"] }));
    expect(d.kind).toBe("wrong_port");
  });

  it("does not call a port wrong when the app answered on the configured port", () => {
    const d = diagnose(deploy({ container: running, check: { port: 3000, path: "/", saw: { status: 500 } }, lastLines: ["Listening on port 4000"] }));
    expect(d.kind).toBe("health_status_error");
  });
});

describe("build failures", () => {
  it("no_build_method: an unrecognisable folder", () => {
    const d = diagnose(build("detect", []));
    expect(d.kind).toBe("no_build_method");
    expect(d.nextAction).toContain("Dockerfile");
  });

  it("lockfile_missing: npm ci without a lockfile", () => {
    const d = diagnose(build("Step 4/7 : RUN npm ci", [
      "npm ERR! The `npm ci` command can only install with an existing package-lock.json or",
      "npm ERR! npm-shrinkwrap.json with lockfileVersion >= 1.",
    ]));
    expect(d.kind).toBe("lockfile_missing");
    expect(d.command).toBe(`npm install && ${nd} deploy --prod`);
  });

  it("a Dockerfile's own text echoed by Docker is not read as output (found on a real repository: its RUN had a lockfile fallback message)", () => {
    const cmd = `if [ -f yarn.lock ]; then yarn --frozen-lockfile;   elif [ -f package-lock.json ]; then npm ci;   elif [ -f pnpm-lock.yaml ]; then corepack enable pnpm && pnpm i --frozen-lockfile;   else echo "Lockfile not found." && exit 1;   fi`;
    const d = diagnose(build(`Step 5/12 : RUN ${cmd}`, [
      "Error: Cannot find module '/root/.cache/node/corepack/v1/pnpm/12.26.0/bin/pnpm.cjs'",
      "Node.js v22.17.0",
      ` ---> Removed intermediate container 05c7a326c207`,
      `Build of "nomad/app_x:dep_y" failed: The command '/bin/sh -c ${cmd}' returned a non-zero code: 1`,
    ]));
    expect(d.kind).not.toBe("lockfile_missing");
    expect(d.kind).toBe("package_manager_unavailable");
    expect(d.reason).toContain("pnpm");
    expect(d.nextAction).toContain("corepack use pnpm@");
  });

  it("a Dockerfile step that fails for its own reasons is still dockerfile_step_failed", () => {
    const d = diagnose(build("Step 5/12 : RUN ./setup.sh", ["setup failed: no such thing", `The command '/bin/sh -c ./setup.sh' returned a non-zero code: 1`]));
    expect(d.kind).toBe("dockerfile_step_failed");
  });

  it("withoutEchoedCommand hides the instruction in Docker's own lines and keeps the exit code", () => {
    expect(withoutEchoedCommand(`The command '/bin/sh -c echo "Lockfile not found."' returned a non-zero code: 137`)).toBe("The command '<command>' returned a non-zero code: 137");
    expect(withoutEchoedCommand(`ERROR: process "/bin/sh -c npm ci" did not complete successfully: exit code: 1`)).toBe('ERROR: process "<command>" did not complete successfully: exit code: 1');
    expect(withoutEchoedCommand("#12 [build 3/5] RUN echo missing lockfile")).toBe("#12 [build 3/5] RUN <command>");
    expect(withoutEchoedCommand(" > [build 3/5] RUN npm ci")).toBe(" > [build 3/5] RUN <command>");
    expect(withoutEchoedCommand("  12 | >>> RUN npm ci")).toBe("  12 | >>> RUN <command>");
    expect(withoutEchoedCommand("Step 4/7 : RUN npm ci")).toBe("Step 4/7 : RUN <command>");
    expect(withoutEchoedCommand("npm ERR! code ENOENT")).toBe("npm ERR! code ENOENT"); // output stays as it is
    expect(withoutEchoedCommand("Server running on port 4000")).toBe("Server running on port 4000");
  });

  it("lockfile_out_of_step: pnpm", () => {
    const d = diagnose(build("build: pnpm install --frozen-lockfile", [
      " ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with \"frozen-lockfile\" because pnpm-lock.yaml is not up to date with package.json",
    ]));
    expect(d.kind).toBe("lockfile_out_of_step");
    expect(d.command).toContain("pnpm install");
  });

  it("lockfile_out_of_step: npm ci", () => {
    const d = diagnose(build("Step 4/7 : RUN npm ci", [
      "npm ERR! `npm ci` can only install packages when your package.json and package-lock.json or npm-shrinkwrap.json are in sync.",
      "npm ERR! Missing: left-pad@1.3.0 from lock file",
    ]));
    expect(d.kind).toBe("lockfile_out_of_step");
  });

  it("install_network", () => {
    const d = diagnose(build("Step 4/7 : RUN npm ci", [
      "npm ERR! code ETIMEDOUT",
      "npm ERR! syscall connect",
      "npm ERR! errno ETIMEDOUT",
      "npm ERR! network request to https://registry.npmjs.org/express failed, reason: connect ETIMEDOUT 104.16.0.35:443",
    ]));
    expect(d.kind).toBe("install_network");
    expect(d.reason).toContain("ETIMEDOUT");
  });

  it("install_package_missing: names the package", () => {
    const d = diagnose(build("Step 4/7 : RUN npm install", [
      "npm ERR! code E404",
      "npm ERR! 404 Not Found - GET https://registry.npmjs.org/expresss - Not found",
      "npm ERR! 404  'expresss@^4.18.0' is not in this registry.",
    ]));
    expect(d.kind).toBe("install_package_missing");
    expect(d.reason).toContain("expresss@^4.18.0");
  });

  it("compile_error: TypeScript quotes the first error line", () => {
    const first = "src/server.ts(12,7): error TS2322: Type 'string' is not assignable to type 'number'.";
    const d = diagnose(build("build: npm run build", ["> web@1.0.0 build", "> tsc", first, "src/db.ts(3,1): error TS2307: Cannot find module 'pg'."]));
    expect(d.kind).toBe("compile_error");
    expect(d.reason).toContain(first);
    expect(d.reason).not.toContain("error TS2307");
  });

  it("compile_error: Next.js type error beats its banner", () => {
    const d = diagnose(build("build: npm run build", [
      "Failed to compile.",
      "",
      "./src/app/page.tsx:8:19",
      "Type error: Property 'name' does not exist on type '{}'.",
    ]));
    expect(d.kind).toBe("compile_error");
    expect(d.reason).toContain("Type error: Property 'name' does not exist");
  });

  it("build_script_missing", () => {
    const d = diagnose(build("build: npm run build", ['npm ERR! Missing script: "build"', "npm ERR!", "npm ERR! To see a list of scripts, run:"]));
    expect(d.kind).toBe("build_script_missing");
  });

  it("start_command_missing", () => {
    const d = diagnose(build("start", ["No start command was found for this app."]));
    expect(d.kind).toBe("start_command_missing");
  });

  it("dockerfile_step_failed: quotes the step", () => {
    const d = diagnose(build("Step 6/9 : RUN make assets", ["make: *** [assets] Error 2", "The command '/bin/sh -c make assets' returned a non-zero code: 2"]));
    expect(d.kind).toBe("dockerfile_step_failed");
    expect(d.reason).toContain("Step 6/9 : RUN make assets");
    expect(d.command).toBe(`${nd} logs web --deployment dep_new`);
  });

  it("dockerfile_step_failed: BuildKit step names", () => {
    const d = diagnose(build("[builder 4/6] RUN go build ./...", ["main.go:9:2: undefined: foo"]));
    expect(d.kind).toBe("dockerfile_step_failed");
  });

  it("build_out_of_memory: names the build limit and the command that raises it, not the app's", () => {
    const d = diagnose(build("out of memory", ["Killed"], { memoryLimitMb: 64, buildMemoryLimitMb: 1024 }));
    expect(d.kind).toBe("build_out_of_memory");
    expect(d.reason).toContain("build ran out of memory");
    expect(d.reason).toContain("build memory limit is 1024 MB");
    expect(d.reason).not.toContain("64 MB");
    expect(d.nextAction).toContain("2048 MB");
    expect(d.command).toBe(`${nd} apps set web --build-memory 2048 && ${nd} deploy --prod`);
  });

  it("build_out_of_memory: a Dockerfile step killed with exit code 137, and the default limit when none is recorded", () => {
    const d = diagnose(build("Step 3/4 : RUN make", ["The command '/bin/sh -c make' returned a non-zero code: 137"]));
    expect(d.kind).toBe("build_out_of_memory");
    expect(d.reason).toContain("2048 MB");
  });

  it("build_out_of_memory: the raised limit never goes past the largest allowed", () => {
    expect(diagnose(build("out of memory", [], { buildMemoryLimitMb: 60000 })).command).toContain("--build-memory 65536 ");
  });

  it("build_timeout: says how long it ran and the limit, the two likely causes, and points at the log", () => {
    const d = diagnose(build("build: npm run build", ["Creating an optimized production build"], { buildMemoryLimitMb: 512, buildTimeout: { ranSeconds: 1800.4, limitSeconds: 1800 } }));
    expect(d.kind).toBe("build_timeout");
    expect(d.step).toBe("build");
    expect(d.reason).toContain("ran for 30 minutes and was stopped at its time limit of 30 minutes");
    expect(d.nextAction).toMatch(/short of memory/);
    expect(d.nextAction).toMatch(/waiting for input or for the network/);
    expect(d.nextAction).toContain(`${nd} apps set web --build-memory 1024 && ${nd} deploy --prod`);
    expect(d.nextAction).toContain(`${nd} apps set web --build-timeout 60`);
    expect(d.command).toBe(`${nd} logs web --deployment dep_new`);
    expect(d.reason).toContain("Production is unaffected: dep_old");
  });

  it("build_timeout: wins over a cancel-shaped step (the stop can land before the builder started), and short limits read in seconds", () => {
    const d = diagnose(build("cancelled", [], { buildTimeout: { ranSeconds: 5.2, limitSeconds: 5 } }));
    expect(d.kind).toBe("build_timeout");
    expect(d.reason).toContain("ran for 5 seconds and was stopped at its time limit of 5 seconds");
  });

  it("out_of_memory stays the run-time kind: a build step that is not out of memory is not mistaken for it", () => {
    expect(diagnose(deploy({ container: exited(137, true) })).kind).toBe("out_of_memory");
    expect(diagnose(build("Step 2/3 : RUN false", ["The command returned a non-zero code: 1"])).kind).toBe("dockerfile_step_failed");
  });

  it("cancelled: not an error, and says by whom", () => {
    const d = diagnose(build("cancelled", [], { cancelled: true, cancelledBy: "Sam Rivera" }));
    expect(d.kind).toBe("cancelled");
    expect(d.reason).toContain("cancelled by Sam Rivera");
    expect(d.reason).toContain("Nothing is wrong");
  });

  it("cancelled without a name", () => {
    const d = diagnose(deploy({ cancelled: true }));
    expect(d.reason).toContain("was cancelled.");
  });
});

describe("the next action does not repeat the command (task 1.53)", () => {
  const cases: [string, DiagnoseFacts][] = [
    ["cancelled", deploy({ step: "build", cancelled: true })],
    ["server restarted", deploy({ step: "build", interrupted: true })],
    ["certificate not issued", deploy({ step: "switch_traffic", certificateWait: { host: "web.example.test", waitedSeconds: 120 } })],
    ["route not serving", deploy({ step: "switch_traffic", routeProbe: "a 502", container: running })],
    ["proxy unavailable", deploy({ step: "switch_traffic", container: running, lastLines: ["The proxy could not update route a.test: connection refused"] })],
    ["image missing", deploy({ step: "start_container", lastLines: ['image "nomad/app_1:dep_1" was not found.'] })],
    ["build out of memory", build("out of memory", [])],
    ["app out of memory", deploy({ container: exited(137, true), lastLines: ["Killed"] })],
    ["build timeout", build("build: npm run build", ["still going"], { buildTimeout: { ranSeconds: 1800, limitSeconds: 1800 } })],
    ["exited with 0", deploy({ container: exited(0), lastLines: ["done"] })],
    ["exited with an error", deploy({ container: exited(1), lastLines: ["Error: boom"] })],
    ["wrong port", deploy({ container: running, check: refused, lastLines: ["Example app listening on port 8080"] })],
    ["health 500", deploy({ container: running, check: { port: 3000, path: "/", saw: { status: 500 } }, lastLines: ["oops"] })],
    ["health timeout", deploy({ container: running, check: { port: 3000, path: "/", saw: "timeout", waitedSeconds: 60 }, lastLines: ["starting"] })],
    ["health refused", deploy({ container: running, check: refused, lastLines: ["booting"] })],
    ["unrecognised", build("build: npm run build", ["something odd happened"])],
  ];
  it.each(cases)("%s: the command is its own field and the sentence says \"the command below\" where it stood", (_name, facts) => {
    const d = diagnose(facts);
    expect(d.command, "this case has a command to check").toBeTruthy();
    expect(d.nextAction).not.toContain(d.command!);
    expect(d.nextAction).not.toContain("``"); // nothing is left of an emptied code span
  });
});

describe("unrecognised", () => {
  it("says so, points at the log, and does not guess", () => {
    const d = diagnose(build("build: npm run build", ["something odd happened", "exit status 3"]));
    expect(d.kind).toBe("unrecognised");
    expect(d.reason).toContain("cause was not recognised");
    expect(d.nextAction).not.toContain(`${nd} logs`);
    expect(d.command).toBe(`${nd} logs web --deployment dep_new`);
    expect(d.lastLines).toEqual(["something odd happened", "exit status 3"]);
  });

  it("an image that is no longer on the server is image_missing, with a way to see what can still be rolled back to", () => {
    const d = diagnose(deploy({ step: "start_container", lastLines: ['image "nomad/app_1:dep_1" was not found.'] }));
    expect(d.kind).toBe("image_missing");
    expect(d.command).toBe(`${nd} deployments list web`);
    expect(d.nextAction).not.toContain(`${nd} deployments list`);
    expect(d.reason).toContain("Production is unaffected");
  });

  it("a deploy failure with no facts about the container is unrecognised", () => {
    expect(diagnose(deploy({ step: "start_container", lastLines: ["could not start"] })).kind).toBe("unrecognised");
  });
});

describe("precedence", () => {
  it("out-of-memory beats a generic exit", () => {
    const d = diagnose(deploy({ container: exited(137, true), lastLines: ["Error: something"] }));
    expect(d.kind).toBe("out_of_memory");
  });

  it("out-of-memory beats a missing module in the same output", () => {
    expect(diagnose(deploy({ container: exited(137, true), lastLines: ["Error: Cannot find module 'x'"] })).kind).toBe("out_of_memory");
  });

  it("a visible wrong port beats a generic refused connection", () => {
    const lines = ["Listening on port 8080"];
    expect(diagnose(deploy({ container: running, check: refused, lastLines: lines })).kind).toBe("wrong_port");
    expect(diagnose(deploy({ container: running, check: refused, lastLines: [] })).kind).toBe("health_refused");
  });

  it("a missing variable beats a generic exit", () => {
    expect(diagnose(deploy({ container: exited(1), lastLines: ["Error: Missing required environment variable: API_KEY"] })).kind).toBe("missing_env_var");
  });

  it("a specific build cause beats the Dockerfile step it happened in", () => {
    const d = diagnose(build("Step 4/7 : RUN npm ci", ["npm ERR! code E404", "npm ERR! 404 Not Found - GET https://registry.npmjs.org/nope - Not found"]));
    expect(d.kind).toBe("install_package_missing");
  });

  it("cancelled beats everything", () => {
    expect(diagnose(deploy({ cancelled: true, container: exited(137, true) })).kind).toBe("cancelled");
  });
});

describe("safety and wording", () => {
  it("masks a secret in anything it echoes", () => {
    const d = diagnose(deploy({
      container: exited(1),
      secrets: ["hunter2-token"],
      lastLines: ["Error: auth failed for hunter2-token"],
    }));
    expect(JSON.stringify(d)).not.toContain("hunter2-token");
    expect(d.reason).toContain("***");
  });

  it("never types the CLI name: it comes only from brand", () => {
    const src = readFileSync(new URL("./diagnose.ts", import.meta.url), "utf8");
    const code = src.split("\n").filter((l) => !l.trim().startsWith("*") && !l.trim().startsWith("//")).join("\n");
    expect(code).not.toMatch(new RegExp(`["'\`\\s]${brand.cliCommand}\\s+(?:deploy|apps|logs)`));
    expect(code).toContain("brand.cliCommand");
  });
});

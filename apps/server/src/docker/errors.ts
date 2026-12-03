// Local error type. Task 1.3's shared error model can wrap this: `code` is a stable string, `message` is for humans.
export type DockerErrorCode =
  | "docker_unavailable"
  | "invalid_input"
  | "image_not_found"
  | "container_not_found"
  | "container_name_conflict"
  | "network_not_found"
  | "port_in_use"
  | "not_managed"
  | "build_failed"
  | "docker_error";

export class DockerError extends Error {
  code: DockerErrorCode;
  /** For build_failed: the last "Step N/M : ..." line seen before the failure. */
  step?: string;
  constructor(code: DockerErrorCode, message: string, options?: { cause?: unknown; step?: string }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "DockerError";
    this.code = code;
    if (options?.step !== undefined) this.step = options.step;
  }
}

interface DockerodeLikeError {
  statusCode?: number;
  code?: string;
  message?: string;
}

/** Map whatever dockerode threw to a DockerError. `what` names the thing acted on, e.g. `container "abc"`. */
export function mapDockerError(err: unknown, what: string): DockerError {
  if (err instanceof DockerError) return err;
  const e = (err ?? {}) as DockerodeLikeError;
  const raw = e.message ?? String(err);
  if (e.code === "ENOENT" || e.code === "ECONNREFUSED" || e.code === "EACCES" || e.code === "ECONNRESET") {
    return new DockerError(
      "docker_unavailable",
      `Cannot reach the Docker daemon (${e.code}). Is Docker running and is this user allowed to use it?`,
      { cause: err },
    );
  }
  if (e.statusCode === 404) {
    const code = /network/i.test(what) ? "network_not_found" : /image/i.test(what) ? "image_not_found" : "container_not_found";
    return new DockerError(code, `${what} was not found.`, { cause: err });
  }
  if (e.statusCode === 409 && /already in use|Conflict. The container name/i.test(raw)) {
    return new DockerError("container_name_conflict", `A container with that name already exists (${what}).`, { cause: err });
  }
  if (/port is already allocated|address already in use/i.test(raw)) {
    return new DockerError("port_in_use", `The port for ${what} is already in use on this host.`, { cause: err });
  }
  return new DockerError("docker_error", `Docker failed for ${what}: ${raw}`, { cause: err });
}

export function isNotFound(err: unknown): boolean {
  return (err as DockerodeLikeError | null)?.statusCode === 404;
}

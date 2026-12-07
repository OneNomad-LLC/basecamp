import Docker from "dockerode";

let client: Docker | undefined;

/** The one shared client. Default connection: DOCKER_HOST if set, else the platform's socket or named pipe. */
export function docker(): Docker {
  client ??= new Docker();
  return client;
}

import { doctorReportSchema } from "../entities/doctor.ts";
import { access, defineRoute } from "./define.ts";

// The server as a whole (F26). The owner's.
export const doctor = defineRoute({
  operationId: "serverDoctor",
  method: "GET",
  path: "/v1/server/doctor",
  summary: "Check the server's health: disk, memory, Docker, the builder image, certificates, the latest backup and its off-server copy, the version, migrations, services and object storage. Each check is ok, warn or fail, with a message and what to do. Answers 200 whatever it finds; read `ok`. Owner only.",
  access: access.scope("deploy"),
  response: doctorReportSchema,
});

import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// The flag of a whole-server restore (task 6.6): `camp-admin restore` runs inside the running server container, replaces the database the server is using and the
// key file it loaded, and so must keep the server from serving (the API answers 503, the job worker claims nothing) until the server is started again. The flag
// is a file in the data folder; the restore writes it first, removes it when it fails before changing anything, and otherwise leaves it: the server's own start
// removes it (main.ts), and the restart is the point where it has the restored key.

const flag = (dataDir: string): string => join(dataDir, "restoring");

export const isRestoring = (dataDir: string): boolean => existsSync(flag(dataDir));
export const setRestoring = (dataDir: string): void => writeFileSync(flag(dataDir), `${new Date().toISOString()}\n`, { mode: 0o600 });
export const clearRestoring = (dataDir: string): void => rmSync(flag(dataDir), { force: true });

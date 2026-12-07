import { DockerError } from "./errors.ts";

export const LABEL_MANAGED = "dev.nomad-deploy.managed";
export const LABEL_APP = "dev.nomad-deploy.app";
export const LABEL_DEPLOYMENT = "dev.nomad-deploy.deployment";
export const LABEL_PORT = "dev.nomad-deploy.port";
/** Set only while the test suite runs (CAMP_TEST_RUN holds the suite process's id), so a later run can sweep what an interrupted one left behind. */
export const LABEL_TEST_RUN = "dev.nomad-deploy.test-run";

export function testRunLabels(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return env.CAMP_TEST_RUN ? { [LABEL_TEST_RUN]: env.CAMP_TEST_RUN } : {};
}

/** Which app (and optionally which deployment) a Docker object belongs to. */
export interface Owner {
  appId: string;
  deploymentId?: string;
}

/** Product labels win over `extra`, so callers cannot spoof or strip them. */
export function ownerLabels(owner: Owner, extra: Record<string, string> = {}): Record<string, string> {
  if (!owner.appId) throw new DockerError("invalid_input", "appId is required to label a Docker object.");
  return {
    ...extra,
    [LABEL_MANAGED]: "true",
    [LABEL_APP]: owner.appId,
    ...(owner.deploymentId ? { [LABEL_DEPLOYMENT]: owner.deploymentId } : {}),
  };
}

/** Label filter for list calls. Always includes the managed label so nothing foreign is ever listed. */
export function ownerFilter(owner: Partial<Owner> = {}): string[] {
  return [
    `${LABEL_MANAGED}=true`,
    ...(owner.appId ? [`${LABEL_APP}=${owner.appId}`] : []),
    ...(owner.deploymentId ? [`${LABEL_DEPLOYMENT}=${owner.deploymentId}`] : []),
  ];
}

export function isManaged(labels: Record<string, string> | null | undefined): boolean {
  return labels?.[LABEL_MANAGED] === "true";
}

export function ownerFromLabels(labels: Record<string, string> | null | undefined): Owner | undefined {
  const appId = labels?.[LABEL_APP];
  if (!appId) return undefined;
  const deploymentId = labels?.[LABEL_DEPLOYMENT];
  return deploymentId ? { appId, deploymentId } : { appId };
}

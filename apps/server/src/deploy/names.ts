/** One container per deployment, found by this name on a second run. */
export const containerName = (deploymentId: string): string => `nd-${deploymentId}`;

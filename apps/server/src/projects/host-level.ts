// How far the installer on the host has set the server's host up (CAMP_HOST_LEVEL, written by install.sh). Raise REQUIRED_HOST_LEVEL together with
// HOST_LEVEL in install.sh when a release needs a host-side step the server depends on. Unset means 1: an installer from before the setting.

/** Per-project app networks need level 2: the firewall rules that keep apps from the cloud metadata address on them are written by the installer. */
export const REQUIRED_HOST_LEVEL = 2;

export const hostReady = (level: number | undefined): boolean => (level ?? 1) >= REQUIRED_HOST_LEVEL;

/** The one branch point for app networking: false keeps apps on the shared apps network, as before project networks. */
export const useProjectNetworks = hostReady;

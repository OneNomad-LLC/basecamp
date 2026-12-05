import { readFileSync } from "node:fs";
import { Reader, type CountryResponse } from "maxmind";

export { GEO_CREDIT } from "@onenomad/schema/geo";

/** The two-letter ISO code of the country an address is in, or null when it is unknown (private, unlisted, not an address, or no database). */
export type CountryLookup = (ip: string) => string | null;

/**
 * Opens the DB-IP Lite country file (task 10.1; the Dockerfile puts it at /opt/geo and CAMP_GEO_DB points at it). It is read once, whole, into memory
 * (about 8 MB); nothing is fetched at run time. A missing or unreadable file gives a lookup that always answers null, so a country rule simply never
 * matches rather than the server failing to start; `onError` says why, once.
 */
export function openCountryLookup(file: string, onError?: (message: string) => void): CountryLookup {
  let reader: Reader<CountryResponse>;
  try {
    reader = new Reader<CountryResponse>(readFileSync(file));
  } catch (e) {
    onError?.(`The country database at ${file} could not be read (${e instanceof Error ? e.message : String(e)}); no address will have a country.`);
    return () => null;
  }
  return (ip) => {
    try {
      return reader.get(ip)?.country?.iso_code ?? null;
    } catch {
      return null; // not an address, or an IPv6 address in a file that holds only IPv4
    }
  };
}

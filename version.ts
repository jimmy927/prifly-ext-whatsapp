/**
 * The WA Web version the socket announces. WhatsApp refuses (close code 405)
 * connections that announce a revision it has retired, so the live one is
 * fetched, kept for `VERSION_TTL_MS`, and the library's bundled one is the
 * fallback when the fetch fails.
 */

import type { WaVersion } from "./types";

export const VERSION_TTL_MS = 6 * 3_600_000;

export type VersionAnswer = { version: WaVersion; isLatest: boolean };

/**
 * `latest(force)` answers the cached live version, fetching when there is none
 * yet, it is older than `ttlMs`, or `force` is set. A fallback answer (the fetch
 * failed) is never kept, so the next connect tries again.
 */
export function versionCache(
  fetchVersion: () => Promise<VersionAnswer>,
  now: () => number,
  ttlMs: number = VERSION_TTL_MS,
): (force?: boolean) => Promise<WaVersion> {
  let kept: { version: WaVersion; at: number } | null = null;
  return async (force = false) => {
    if (!force && kept !== null && now() - kept.at < ttlMs) return kept.version;
    const answer = await fetchVersion();
    kept = answer.isLatest ? { version: answer.version, at: now() } : null;
    return answer.version;
  };
}

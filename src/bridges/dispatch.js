/**
 * Pluggable spotter bridge dispatcher.
 * Currently dispatches OHFD Schema 5 (SelfSpot) frames to the POTA bridge;
 * structured so SOTAwatch (src/bridges/sota.js) and WWFF drop right in.
 */

import { getPotaBridgeStats, processPotaSpot } from "./pota.js";

/**
 * Dispatch a newly stored spot to all matching external spotter bridges.
 * Never throws (errors are logged internally so spot ingestion is unaffected).
 */
export async function dispatchSpotBridges({ spot, ipHash, ipFamily, legacyV6Hash, spotTokenHash, env, nowSec, logEvent }) {
  if (!spot || spot.schema_id !== 5) return [];
  const results = [];
  try {
    const potaRes = await processPotaSpot({
      spot,
      ipHash,
      ipFamily,
      legacyV6Hash,
      spotTokenHash,
      env,
      nowSec,
      logEvent,
    });
    results.push({ bridge: "pota", ...potaRes });
  } catch (err) {
    logEvent?.("error", "bridge_dispatch_exception", {
      bridge: "pota",
      tx_call: spot?.tx_call,
      message: err instanceof Error ? err.message : String(err),
    });
    results.push({ bridge: "pota", action: "exception" });
  }
  return results;
}

/**
 * Collect public bridge telemetry for GET /api/v1/bridge/stats.
 */
export async function getAllBridgeStats(env, nowSec) {
  return {
    pota: await getPotaBridgeStats(env, nowSec),
  };
}

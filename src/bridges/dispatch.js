/**
 * Pluggable spotter bridge dispatcher.
 * Currently dispatches OHFD Schema 5 (SelfSpot) frames to the POTA bridge;
 * structured so SOTAwatch (src/bridges/sota.js) and WWFF drop right in.
 */

import {
  ACK_REASON_SPOT_OK,
  ACK_REASON_SPOT_REJECTED,
  enqueueSpotAck,
  getAckQueueStats,
} from "./ack_queue.js";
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
    // Only real live/canary POTA bridge outcomes may enqueue RF Spot-ACKs; never dry_run or sink (H1).
    const ackEligibleMode = potaRes.mode === "live" || potaRes.mode === "canary";
    if (ackEligibleMode && potaRes.action === "bridged_ok") {
      try {
        await enqueueSpotAck({
          env,
          nowSec,
          bridge: "pota",
          targetCallRaw: potaRes.payload?.activator || spot.tx_call,
          reason: ACK_REASON_SPOT_OK,
          band: spot.band,
          rxCall: spot.rx_call,
          rxSnrDb: spot.snr_db,
          txGrid: spot.tx_grid,
          reference: potaRes.payload?.reference || null,
          logEvent,
        });
      } catch (ackErr) {
        logEvent?.("error", "spot_ack_enqueue_exception", {
          bridge: "pota",
          tx_call: spot?.tx_call,
          message: ackErr instanceof Error ? ackErr.message : String(ackErr),
        });
      }
    } else if (ackEligibleMode && potaRes.action === "rejected_invalid_park") {
      try {
        await enqueueSpotAck({
          env,
          nowSec,
          bridge: "pota",
          targetCallRaw: potaRes.activator || spot.tx_call,
          reason: ACK_REASON_SPOT_REJECTED,
          band: spot.band,
          rxCall: spot.rx_call,
          rxSnrDb: spot.snr_db,
          txGrid: spot.tx_grid,
          reference: potaRes.reference || null,
          logEvent,
        });
      } catch (ackErr) {
        logEvent?.("error", "spot_ack_enqueue_exception", {
          bridge: "pota",
          tx_call: spot?.tx_call,
          message: ackErr instanceof Error ? ackErr.message : String(ackErr),
        });
      }
    }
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
    ack_queue: await getAckQueueStats(env, nowSec),
  };
}

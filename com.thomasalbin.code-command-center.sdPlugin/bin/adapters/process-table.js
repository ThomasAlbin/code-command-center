// @ts-check
import { parsePs } from "../core/parse-ps.js";
import { processTable } from "./exec.js";

/** @typedef {import("../core/parse-ps.js").ProcessEntry} ProcessEntry */

/** Concurrent or back-to-back callers within this window share one `ps` call. */
const CACHE_MS = 500;

/** @type {Promise<Map<number, ProcessEntry>> | undefined} */
let inFlight;
/** @type {{ at: number, table: Map<number, ProcessEntry> } | undefined} */
let cached;

/**
 * @returns {Promise<Map<number, ProcessEntry>>} empty when `ps` fails
 */
export async function readProcessTable() {
  const now = Date.now();
  if (cached !== undefined && now - cached.at < CACHE_MS) return cached.table;
  inFlight ??= processTable()
    .then((stdout) => {
      const table = parsePs(stdout);
      if (table.size > 0) cached = { at: Date.now(), table };
      return table;
    })
    .catch(() => new Map())
    .finally(() => {
      inFlight = undefined;
    });
  return inFlight;
}

/**
 * @param {number} pid
 * @returns {boolean}
 */
export function isAlive(pid) {
  try {
    process.kill(pid, 0); // signal 0 checks for existence without signalling
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === "EPERM";
  }
}

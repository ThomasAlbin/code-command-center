// @ts-check
import { lstatSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { hostOf, isAntigravityCli, parseQuota, parseStatus, parseUsageCommand, pidOfFile, sessionOf } from "../core/antigravity.js";
import { antigravityUsageJson } from "./exec.js";

/** @typedef {import("../core/antigravity.js").AgyStatus} AgyStatus */
/** @typedef {import("../core/parse-agents.js").SessionInfo} SessionInfo */
/** @typedef {import("../core/parse-ps.js").ProcessEntry} ProcessEntry */
/** @typedef {import("../core/usage.js").Reading} Reading */

/** The file the bridge keeps the plan's limits in. */
export const QUOTA_FILE = "quota.json";
/** The key under which `agy usage --json` readings sit in UsageMonitor. */
export const USAGE_COMMAND = "agy-usage";

/** A file of the bridge is a few dozen bytes; anything much larger is not one. */
const MAX_BYTES = 64 * 1024;
/** Re-confirm a verified CLI process in `ps` this often, in case a pid was recycled. */
const REVERIFY_MS = 5 * 60_000;

/**
 * The sessions of the Antigravity CLI on this Mac, as the bridge in
 * `mod/antigravity-bridge/` reports them: one file per CLI process. A file
 * stays when its CLI quits, so this removes the file of a process that is gone.
 */
export class AntigravityCli {
  #directory;
  #readProcessTable;
  #isAlive;
  #now;
  /** @type {Map<number, { host: string | undefined, verifiedAt: number }>} alive pids already confirmed in `ps` */
  #verified = new Map();

  /**
   * @param {string} directory where the bridge writes
   * @param {() => Promise<Map<number, ProcessEntry>>} readProcessTable
   * @param {(pid: number) => boolean} isAlive
   * @param {() => number} [now]
   */
  constructor(directory, readProcessTable, isAlive, now = Date.now) {
    this.#directory = directory;
    this.#readProcessTable = readProcessTable;
    this.#isAlive = isAlive;
    this.#now = now;
  }

  /**
   * @returns {Promise<SessionInfo[]>} empty when the bridge has written nothing, which is not a fault
   */
  async listSessions() {
    const found = this.#read();
    for (const pid of this.#verified.keys()) if (!found.has(pid)) this.#verified.delete(pid);
    if (found.size === 0) return [];

    const now = this.#now();
    /** @type {Array<[number, AgyStatus | null]>} */
    const alive = [];
    let needsTable = false;
    for (const [pid, status] of found) {
      if (!this.#isAlive(pid)) {
        this.#verified.delete(pid);
        this.#remove(pid);
        continue;
      }
      alive.push([pid, status]);
      const cached = this.#verified.get(pid);
      if (cached === undefined || now - cached.verifiedAt >= REVERIFY_MS) needsTable = true;
    }
    if (alive.length === 0) return [];

    // Only read `ps` when a new or stale pid needs to be confirmed and its terminal app found.
    const table = needsTable ? await this.#readProcessTable() : undefined;
    /** @type {SessionInfo[]} */
    const sessions = [];
    for (const [pid, status] of alive) {
      let cached = this.#verified.get(pid);
      if (table !== undefined && (cached === undefined || now - cached.verifiedAt >= REVERIFY_MS)) {
        if (table.size > 0) {
          const entry = table.get(pid);
          // A process id is used again once its process has ended. Without a table there is no telling, so the file stays.
          if (entry === undefined || !isAntigravityCli(entry.comm)) {
            this.#verified.delete(pid);
            this.#remove(pid);
            continue;
          }
          cached = { host: hostOf(pid, table), verifiedAt: now };
          this.#verified.set(pid, cached);
        }
      }
      if (status !== null) sessions.push(sessionOf(pid, status, cached?.host));
    }
    return sessions;
  }

  /**
   * @returns {Map<number, AgyStatus | null>} process id → what the bridge wrote; `null` for a file that is not one of the bridge's
   */
  #read() {
    /** @type {Map<number, AgyStatus | null>} */
    const found = new Map();
    let names;
    try {
      names = readdirSync(this.#directory);
    } catch {
      return found;
    }
    for (const name of names) {
      const pid = pidOfFile(name);
      if (pid === undefined) continue;
      try {
        const stats = lstatSync(path.join(this.#directory, name));
        if (!stats.isFile()) continue; // never follow a link out of this folder
        found.set(pid, stats.size > MAX_BYTES ? null : parseStatus(readFileSync(path.join(this.#directory, name), "utf8")));
      } catch {
        // Removed between listing the folder and reading it: its CLI has quit.
      }
    }
    return found;
  }

  /** @param {number} pid */
  #remove(pid) {
    const file = path.join(this.#directory, `${pid}.json`);
    try {
      if (lstatSync(file).isFile()) unlinkSync(file);
    } catch {
      // Already gone.
    }
  }
}

/**
 * Reads the plan's limits, as the bridge last wrote them. Every CLI writes
 * the same file, since the limits belong to the account.
 *
 * @param {string} directory where the bridge writes
 * @returns {Map<string, Reading | null>} the file's name → its reading, or `null` for a file that could not be read just now; empty without a file
 */
export function readQuota(directory) {
  const file = path.join(directory, QUOTA_FILE);
  try {
    const stats = lstatSync(file);
    if (!stats.isFile()) return new Map(); // never follow a link out of this folder
    return new Map([[QUOTA_FILE, stats.size > MAX_BYTES ? null : parseQuota(readFileSync(file, "utf8"), stats.mtimeMs)]]);
  } catch {
    return new Map();
  }
}

/**
 * Asks the Antigravity CLI for the account's current plan limits, so the quota
 * keys stay current even when using the Antigravity desktop app with no CLI
 * session running.
 *
 * @param {() => Promise<string>} [run]
 * @param {() => number} [now]
 * @returns {Promise<Map<string, Reading>>}
 */
export async function fetchUsage(run = antigravityUsageJson, now = Date.now) {
  const reading = parseUsageCommand(await run(), now());
  if (reading === null) throw new Error("no quota limits in agy usage output");
  return new Map([[USAGE_COMMAND, reading]]);
}

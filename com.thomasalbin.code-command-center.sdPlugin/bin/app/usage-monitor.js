// @ts-check
import { paceOf } from "../core/pace.js";
import { EXPIRED_AFTER_MS, STALE_AFTER_MS, viewLimit } from "../core/usage.js";

/** @typedef {import("../core/pace.js").Pace} Pace */
/** @typedef {import("../core/usage.js").LimitView} LimitView */
/** @typedef {import("../core/usage.js").Reading} Reading */

/**
 * @typedef {object} UsageDeps
 * @property {() => Map<string, Reading | null>} read file name → reading; `null` for a file that could not be read just now
 * @property {(onChange: () => void) => { close(): void }} watch signals that a reading was written
 * @property {() => void} prepare makes sure the folder to watch exists
 * @property {() => number} now
 * @property {() => Promise<Map<string, Reading>>} [readElsewhere] readings that are not files on this Mac: Dev Containers or `agy usage --json`
 * @property {number} [elsewhereMs] base interval for `readElsewhere` while a quota key is visible
 * @property {number} [elsewhereMaxMs] upper bound when backing off unchanged or failing `readElsewhere` polls
 * @property {number} [skipElsewhereIfLocalFreshMs] skip scheduled `readElsewhere` when a local file was written more recently than this
 */

const DEBOUNCE_MS = 200;
/** More past readings than a week of work leaves behind. */
const MAX_PAST = 5_000;
/** How often readings are fetched from elsewhere by default. */
const ELSEWHERE_MS = 20_000;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** Cached pace computations stay valid for this long between data updates. */
const PACE_CACHE_MS = 15_000;

/** Keeps the latest plan usage that sessions or CLI commands reported. */
export class UsageMonitor {
  #deps;
  /** @type {Map<string, Reading>} */
  #readings = new Map();
  /** @type {Map<string, Reading>} readings fetched from elsewhere, by where they came from */
  #elsewhere = new Map();
  /** @type {Promise<void> | undefined} a fetch from elsewhere that is still running */
  #fetching;
  /** @type {NodeJS.Timeout | undefined} */
  #fetchTimer;
  #fetchDelayMs;
  #lastElsewhereSignature = "";
  /**
   * Every reading seen while the plugin runs, by the time it was written. A
   * session's file only holds its latest one, and pace needs the earlier ones.
   * @type {Map<number, Reading>}
   */
  #past = new Map();
  #version = 0;
  /** @type {Map<string, { version: number, at: number, pace: Pace | undefined }>} */
  #paceCache = new Map();
  /** @type {{ version: number, at: number, kinds: Set<string> } | undefined} */
  #kindsCache;
  /** @type {Set<() => void>} */
  #listeners = new Set();
  #users = 0;
  /** @type {{ close(): void } | undefined} */
  #watcher;
  /** @type {NodeJS.Timeout | undefined} */
  #debounce;
  /** @type {NodeJS.Timeout | undefined} */
  #tick;

  /** @param {UsageDeps} deps */
  constructor(deps) {
    this.#deps = deps;
    this.#fetchDelayMs = deps.elsewhereMs ?? ELSEWHERE_MS;
  }

  /** @param {() => void} listener */
  onChange(listener) {
    this.#listeners.add(listener);
  }

  /**
   * @param {string} kind `five_hour` or `seven_day`
   * @returns {LimitView}
   */
  view(kind) {
    return viewLimit([...this.#readings.values(), ...this.#elsewhere.values()], kind, this.#deps.now());
  }

  /**
   * @param {string} kind `five_hour` or `seven_day`
   * @returns {Pace | undefined}
   */
  pace(kind) {
    const now = this.#deps.now();
    const cached = this.#paceCache.get(kind);
    if (cached !== undefined && cached.version === this.#version && now >= cached.at && now - cached.at < PACE_CACHE_MS) {
      return cached.pace;
    }
    const pace = paceOf([...this.#past.values()], kind, now);
    this.#paceCache.set(kind, { version: this.#version, at: now, pace });
    return pace;
  }

  /** @returns {Set<string>} the kinds of limit the newest non-expired reading reports */
  kinds() {
    const now = this.#deps.now();
    if (
      this.#kindsCache !== undefined &&
      this.#kindsCache.version === this.#version &&
      now >= this.#kindsCache.at &&
      now - this.#kindsCache.at < PACE_CACHE_MS
    ) {
      return this.#kindsCache.kinds;
    }
    /** @type {Reading | undefined} */
    let newest;
    for (const reading of [...this.#readings.values(), ...this.#elsewhere.values()]) {
      if (now - reading.writtenAt > EXPIRED_AFTER_MS) continue;
      if (newest === undefined || reading.writtenAt > newest.writtenAt) newest = reading;
    }
    const kinds = new Set(newest === undefined ? [] : newest.limits.map((limit) => limit.kind));
    this.#kindsCache = { version: this.#version, at: now, kinds };
    return kinds;
  }

  /** @returns {number} age in milliseconds of the newest known reading, or `Infinity` when none exist */
  newestAgeMs() {
    let newest = -Infinity;
    for (const reading of [...this.#readings.values(), ...this.#elsewhere.values()]) {
      if (reading.writtenAt > newest) newest = reading.writtenAt;
    }
    return newest === -Infinity ? Infinity : Math.max(0, this.#deps.now() - newest);
  }

  /** A quota key became visible. The first one starts the watching. */
  acquire() {
    this.#users += 1;
    if (this.#users > 1) return;
    this.#fetchDelayMs = this.#deps.elsewhereMs ?? ELSEWHERE_MS;
    try {
      this.#deps.prepare();
    } catch {
      // Without the folder there is simply no data.
    }
    this.#watcher = this.#deps.watch(() => {
      clearTimeout(this.#debounce);
      this.#debounce = setTimeout(() => this.refresh(), DEBOUNCE_MS);
      this.#debounce.unref();
    });
    this.refresh();
    void this.#pollElsewhere(false);
  }

  /** A quota key disappeared. The last one stops the watching. */
  release() {
    this.#users = Math.max(0, this.#users - 1);
    if (this.#users > 0) return;
    this.#watcher?.close();
    this.#watcher = undefined;
    clearTimeout(this.#debounce);
    clearTimeout(this.#tick);
    clearTimeout(this.#fetchTimer);
  }

  /**
   * Fetches the readings that are kept elsewhere and tells the keys if they
   * changed. A call made while one is running waits for that one.
   *
   * @param {{ force?: boolean }} [options] `force` bypasses local-freshness skipping and resets backoff
   * @returns {Promise<void>}
   */
  fetchElsewhere({ force = false } = {}) {
    const { readElsewhere, skipElsewhereIfLocalFreshMs } = this.#deps;
    if (readElsewhere === undefined || this.#users === 0) return Promise.resolve();
    if (!force && skipElsewhereIfLocalFreshMs !== undefined && this.#localFreshWithin(skipElsewhereIfLocalFreshMs)) {
      return Promise.resolve();
    }
    if (force) this.#fetchDelayMs = this.#deps.elsewhereMs ?? ELSEWHERE_MS;
    this.#fetching ??= readElsewhere()
      .then((found) => {
        const before = [...this.#elsewhere].map(([name, reading]) => `${name}@${reading.writtenAt}`).join();
        const after = [...found].map(([name, reading]) => `${name}@${reading.writtenAt}`).join();
        const signature = limitsSignature(found.values());
        const valuesChanged = signature !== this.#lastElsewhereSignature;
        this.#lastElsewhereSignature = signature;
        this.#adjustBackoff(valuesChanged);
        this.#elsewhere = found;
        this.#remember(found.values());
        this.#invalidate();
        if (after !== before) {
          this.#emit();
          this.#scheduleTick();
        }
      })
      .catch(() => {
        // What was fetched before stays until the next try.
        this.#adjustBackoff(false);
      })
      .finally(() => {
        this.#fetching = undefined;
      });
    return this.#fetching;
  }

  /** Reads the readings again and tells the keys. */
  refresh() {
    const read = this.#deps.read();
    /** @type {Map<string, Reading>} */
    const next = new Map();
    for (const [name, reading] of read) {
      // A file caught half written keeps its previous reading until it can be read again.
      const usable = reading ?? this.#readings.get(name);
      if (usable !== undefined) next.set(name, usable);
    }
    this.#readings = next;
    this.#remember(next.values());
    this.#invalidate();
    this.#fetchDelayMs = this.#deps.elsewhereMs ?? ELSEWHERE_MS;
    this.#emit();
    this.#scheduleTick();
  }

  /**
   * @param {boolean} force
   * @returns {Promise<void>}
   */
  async #pollElsewhere(force) {
    if (this.#deps.readElsewhere === undefined || this.#users === 0) return;
    await this.fetchElsewhere({ force });
    if (this.#users === 0) return;
    clearTimeout(this.#fetchTimer);
    this.#fetchTimer = setTimeout(() => void this.#pollElsewhere(false), this.#fetchDelayMs);
    this.#fetchTimer.unref();
  }

  /** @param {number} windowMs */
  #localFreshWithin(windowMs) {
    const now = this.#deps.now();
    for (const reading of this.#readings.values()) {
      if (now - reading.writtenAt < windowMs) return true;
    }
    return false;
  }

  /** @param {boolean} active */
  #adjustBackoff(active) {
    const base = this.#deps.elsewhereMs ?? ELSEWHERE_MS;
    const max = this.#deps.elsewhereMaxMs ?? base;
    this.#fetchDelayMs = active ? base : Math.min(max, this.#fetchDelayMs * 2);
  }

  /**
   * Schedules the next redraw for the exact moment a displayed countdown,
   * staleness label, or reset boundary changes — instead of ticking blindly.
   */
  #scheduleTick() {
    clearTimeout(this.#tick);
    if (this.#users === 0) return;
    const now = this.#deps.now();
    const readings = [...this.#readings.values(), ...this.#elsewhere.values()];
    const kinds = new Set(readings.flatMap((reading) => reading.limits.map((limit) => limit.kind)));
    let nextMs = Infinity;
    for (const kind of kinds) {
      const view = viewLimit(readings, kind, now);
      if (view.status !== "ok") continue;
      if (!view.stale) {
        nextMs = Math.min(nextMs, Math.max(1_000, view.writtenAt + STALE_AFTER_MS - now + 50));
      }
      if (view.resetsAt !== undefined && view.resetsInMs !== undefined) {
        nextMs = Math.min(nextMs, Math.max(1_000, view.resetsInMs + 50));
        if (!view.stale) {
          const pace = this.pace(kind);
          if (pace?.fullAt !== undefined) {
            nextMs = Math.min(nextMs, MINUTE_MS);
          } else {
            const step = view.resetsInMs >= DAY_MS ? HOUR_MS : MINUTE_MS;
            const untilStep = view.resetsInMs % step;
            nextMs = Math.min(nextMs, (untilStep === 0 ? step : untilStep) + 50);
          }
        }
      }
    }
    if (!Number.isFinite(nextMs)) return;
    this.#tick = setTimeout(() => {
      this.#emit();
      this.#scheduleTick();
    }, Math.min(nextMs, HOUR_MS));
    this.#tick.unref(); // the link to Stream Deck keeps the process alive, not this
  }

  #invalidate() {
    this.#version += 1;
    this.#paceCache.clear();
    this.#kindsCache = undefined;
  }

  /** @param {Iterable<Reading>} readings */
  #remember(readings) {
    for (const reading of readings) this.#past.set(reading.writtenAt, reading);
    const now = this.#deps.now();
    for (const writtenAt of this.#past.keys()) {
      if (now - writtenAt > EXPIRED_AFTER_MS) this.#past.delete(writtenAt);
    }
    if (this.#past.size > MAX_PAST) {
      const oldestFirst = [...this.#past.keys()].sort((a, b) => a - b);
      for (const writtenAt of oldestFirst.slice(0, this.#past.size - MAX_PAST)) this.#past.delete(writtenAt);
    }
  }

  #emit() {
    for (const listener of this.#listeners) listener();
  }
}

/**
 * Content-based summary of limit values, ignoring `writtenAt`, so backoff can
 * tell whether quota usage actually moved between polls.
 *
 * @param {Iterable<Reading>} readings
 * @returns {string}
 */
function limitsSignature(readings) {
  return [...readings]
    .flatMap((reading) => reading.limits.map((limit) => `${limit.kind}:${Math.round(limit.percentUsed * 10)}:${limit.resetsAt ?? ""}`))
    .sort()
    .join("|");
}

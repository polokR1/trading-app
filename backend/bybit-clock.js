"use strict";

const CLOCK_TTL_MS = 60_000;
const MAX_ROUND_TRIP_MS = 1_200;
const MAX_WALL_CHANGE_MS = 250;
const MAX_OFFSET_MS = 10_000;
const BYBIT_TIME_SYNC_MESSAGE = "Nie udało się uzgodnić czasu z Bybit. Sprawdź połączenie i synchronizację zegara urządzenia.";

async function waitForSample(promise, signal) {
  if (!signal) return promise;
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try { return await Promise.race([promise, aborted]); }
  finally { signal.removeEventListener("abort", onAbort); }
}

class BybitClock {
  #now;
  #monotonicNow;
  #readTime;
  #samples = new Map();
  #pending = new Map();

  constructor({ now, monotonicNow, readTime }) {
    this.#now = now;
    this.#monotonicNow = monotonicNow;
    this.#readTime = readTime;
  }

  #isCurrent(sample, wall, monotonic) {
    if (!sample) return false;
    const elapsed = monotonic - sample.monotonic;
    return elapsed >= 0 && elapsed < CLOCK_TTL_MS &&
      Math.abs(wall - sample.wall - elapsed) <= MAX_WALL_CHANGE_MS;
  }

  async #measure(origin) {
    const startedWall = this.#now();
    const started = this.#monotonicNow();
    const { time } = await this.#readTime(origin);
    const wall = this.#now();
    const monotonic = this.#monotonicNow();
    const roundTrip = monotonic - started;
    const offset = time + roundTrip / 2 - wall;
    const detail = !Number.isSafeInteger(time) || time <= 0 ? "invalid-time"
      : !(roundTrip >= 0 && roundTrip <= MAX_ROUND_TRIP_MS) ? "round-trip"
      : Math.abs(wall - startedWall - roundTrip) > MAX_WALL_CHANGE_MS ? "clock-jump"
      : !(Math.abs(offset) <= MAX_OFFSET_MS) ? "offset" : null;
    if (detail) throw Object.assign(new Error(BYBIT_TIME_SYNC_MESSAGE), { clockDetail: detail });
    return { wall, monotonic, offset };
  }

  async timestamp(origin, signal) {
    signal?.throwIfAborted();
    let sample = this.#samples.get(origin);
    if (!this.#isCurrent(sample, this.#now(), this.#monotonicNow())) {
      let pending = this.#pending.get(origin);
      if (!pending) {
        pending = this.#measure(origin).then(measured => {
          this.#samples.set(origin, measured);
          return measured;
        }).finally(() => this.#pending.delete(origin));
        this.#pending.set(origin, pending);
      }
      sample = await waitForSample(pending, signal);
    }
    const wall = this.#now();
    if (!this.#isCurrent(sample, wall, this.#monotonicNow())) throw new Error(BYBIT_TIME_SYNC_MESSAGE);
    return { time: Math.floor(wall + sample.offset), sample };
  }

  estimatedNow(origin) {
    const sample = this.#samples.get(origin);
    const wall = this.#now();
    return this.#isCurrent(sample, wall, this.#monotonicNow()) ? Math.floor(wall + sample.offset) : wall;
  }

  invalidate(origin, sample) {
    // A concurrent request may already have replaced this sample.
    if (this.#samples.get(origin) === sample) this.#samples.delete(origin);
  }
}

module.exports = { BybitClock, BYBIT_TIME_SYNC_MESSAGE };

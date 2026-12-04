"use strict";

// Network callbacks only deliver a result. The service applies it on its own tick.
class RequestSlot {
  constructor() {
    this.pending = null;
    this.result = null;
    this.nextAt = 0;
    this.failures = 0;
  }

  get busy() {
    return this.pending !== null || this.result !== null;
  }

  start(now, interval, read) {
    if (this.busy || now < this.nextAt) return false;
    const controller = new AbortController();
    this.pending = controller;
    this.nextAt = now + interval;
    const finish = result => {
      if (this.pending === controller) {
        this.pending = null;
        this.result = result;
      }
    };
    Promise.resolve().then(() => {
      if (!controller.signal.aborted) return read(controller.signal);
    }).then(value => finish({ ok: true, value }), error => finish({ ok: false, error }));
    return true;
  }

  take() {
    const result = this.result;
    this.result = null;
    return result;
  }

  noteFailure(now, interval, cap) {
    this.failures = Math.min(8, this.failures + 1);
    // An isolated failure keeps the normal cadence. Repeated transport errors
    // progressively defer only this read, never the processing of fresh data.
    if (this.failures > 1) {
      const delay = Math.min(cap, interval * 2 ** (this.failures - 1));
      this.nextAt = Math.max(this.nextAt, now + delay);
    }
  }

  noteSuccess() { this.failures = 0; }

  cancel() {
    const pending = this.pending;
    this.pending = null;
    this.result = null;
    pending?.abort();
  }
}

module.exports = { RequestSlot };

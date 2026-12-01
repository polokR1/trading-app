"use strict";

const { EventEmitter } = require("node:events");

const unavailable = () => ({ ok: false, error: {
  code: "SERVICE_UNAVAILABLE",
  message: "Silnik jest niedostępny. Zlecenie nie będzie ponawiane. Zamknij aplikację i sprawdź stan po ponownym uruchomieniu."
} });

class ServiceClient extends EventEmitter {
  constructor(child, { timeoutMs = 5000 } = {}) {
    super();
    this.child = child;
    this.timeoutMs = timeoutMs;
    this.pending = new Map();
    this.nextId = 1;
    this.status = { state: "starting", message: "Uruchamianie lokalnego silnika…" };
    this.startupTimer = setTimeout(() => this.fail("Silnik nie odpowiedział podczas uruchamiania."), timeoutMs);
    child.on("message", message => this.receive(message));
    child.on("exit", () => {
      this.exited = true;
      if (this.status.state === "stopping") this.finishStop();
      else this.fail("Proces silnika zakończył pracę. Handel jest zablokowany.");
    });
    child.on("error", () => this.fail("Nie udało się uruchomić procesu silnika."));
  }

  setStatus(state, message) {
    this.status = { state, message };
    this.emit("status", this.status);
  }

  receive(message) {
    if (!message || typeof message !== "object") return this.fail("Nieprawidłowa odpowiedź silnika.");
    if (message.kind === "ready" && this.status.state === "starting") {
      clearTimeout(this.startupTimer);
      this.setStatus("ready", "Silnik działa. Stan handlu sprawdzisz w zakładce Automat Bybit.");
      return;
    }
    if (message.kind === "fatal") return this.fail("Błąd silnika lub zapisu. Handel jest zablokowany; uruchom aplikację ponownie po sprawdzeniu danych.");
    if (message.kind === "stopped" && this.status.state === "stopping") return;
    if (message.kind !== "reply" || !Number.isSafeInteger(message.id)) return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    const response = message.response;
    if (!response || typeof response.ok !== "boolean" || (response.ok && !response.snapshot)) {
      return this.fail("Nieprawidłowa odpowiedź silnika.");
    }
    clearTimeout(pending.timer);
    this.pending.delete(message.id);
    pending.resolve(response);
  }

  command(command) {
    if (this.status.state !== "ready") return Promise.resolve(unavailable());
    const id = this.nextId++;
    return new Promise(resolve => {
      let timeout = this.timeoutMs;
      if (command.type === "marketHistory" || (command.type === "exchangeConnection" && command.action === "status")) {
        timeout = Math.max(15_000, timeout);
      } else if (command.type === "exchangeConnection") {
        timeout = Math.max(315_000, timeout);
      }
      const timer = setTimeout(() => this.fail("Przekroczono czas odpowiedzi silnika. Handel jest zablokowany; zlecenie nie będzie ponawiane."), timeout);
      this.pending.set(id, { resolve, timer });
      try { this.child.postMessage({ kind: "command", id, command }); }
      catch { this.fail("Nie udało się skontaktować z silnikiem. Handel jest zablokowany."); }
    });
  }

  settlePending() {
    for (const { resolve, timer } of this.pending.values()) {
      clearTimeout(timer);
      resolve(unavailable());
    }
    this.pending.clear();
  }

  fail(message) {
    if (this.status.state === "failed" || this.status.state === "stopping") return;
    clearTimeout(this.startupTimer);
    this.setStatus("failed", message);
    this.settlePending();
    if (!this.exited) this.child.kill();
  }

  stop() {
    if (this.stopPromise) return this.stopPromise;
    clearTimeout(this.startupTimer);
    this.setStatus("stopping", "Zatrzymywanie silnika i zamykanie zapisu…");
    this.settlePending();
    this.stopPromise = new Promise(resolve => { this.resolveStop = resolve; });
    if (this.exited) this.finishStop();
    else {
      this.stopTimer = setTimeout(() => {
        if (!this.exited) this.child.kill();
      }, this.timeoutMs);
      try { this.child.postMessage({ kind: "stop" }); }
      catch { this.child.kill(); }
    }
    return this.stopPromise;
  }

  finishStop() {
    clearTimeout(this.stopTimer);
    this.resolveStop?.();
  }
}

module.exports = { ServiceClient };

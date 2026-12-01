// A simulated charger that behaves like a real one, in OCPP 1.6J, 2.0.1 or 2.1: a port of the Python engine
// (simulator/engine.py) to run in a browser. Behaviour is the same; see that file's docstring for the cases.
//
// The charger outlives its connection, as real hardware does:
//   - Charger: connectors, cable, card reader, meter, running transactions, and an outbox of messages waiting
//     for a connection.
//   - Messages: the OCPP payloads for one version (messages.ts).
//   - Link: one WebSocket connection (link.ts). A supervisor opens a new one whenever it drops, until the charger
//     is removed.
//
// What a browser cannot do, and how the port behaves instead:
//   - No HTTP Basic auth: a browser WebSocket cannot send an Authorization header.
//   - No reason for a refused handshake: the browser reports a 401, a refused subprotocol, a bad certificate and
//     an unreachable host all as the same failure, so the charger keeps retrying with backoff instead of giving
//     up on a refusal.
//   - No socket abort: a network drop or power cut stops the charger reading and writing that socket at once and
//     closes it just before the next connection. Until then the backend still sees it open (the browser answers
//     its pings), as it would until its own timeout noticed a real drop.
import { handlersFor, type Controls } from "./handlers";
import { Link } from "./link";
import { messagesFor, type Messages, type StatusHow } from "./messages";
import { Connector, type Outgoing, type Settings } from "./model";
import { SUBPROTOCOL, Validator } from "./schemas";
import { Cancelled, clock, describe, Flag, isLinkError, now, Offline, Scope, Timeout } from "./util";

const LOG_LIMIT = 500;
const OUTBOX_LIMIT = 5000; // a real charger's storage is finite too; the oldest readings go first
const BACKOFF_MAX_S = 30;
const OPEN_TIMEOUT_S = 15;

export type State = "connecting" | "connected" | "offline" | "disconnected" | "failed";

export interface Frame {
  seq: number;
  at: string;
  direction: "in" | "out";
  raw: string;
}

/** The connection could not be opened. The message is shown as it is. */
class ConnectError extends Error {}

/** The URL itself was refused by the browser: retrying the same thing would only repeat it. */
class Refused extends Error {}

export class Charger implements Controls {
  readonly connectors = new Map<number, Connector>();
  readonly messages: Messages;
  readonly config = new Map<string, string>();
  frames: Frame[] = [];
  outbox: Outgoing[] = [];
  state: State = "disconnected";
  error: string | null = null;
  offlineReason: string | null = null;
  retryAt: number | null = null; // clock() time of the next connection attempt
  heartbeatS = 60;
  boots = 0;
  private seq = 0;
  private link: Link | null = null;
  private opening: WebSocket | null = null;
  private stale: { ws: WebSocket; code: number; reason: string }[] = []; // closed before the next connection
  private booted = false; // BootNotification sent since the last power-up
  private wantOnline = false;
  private resumeAt = 0; // clock() time before which the link stays down (network drop, power cut)
  private wake = new Flag();
  private supervisor: Promise<void> | null = null;
  private scope = new Scope(); // charging work; a power cut or removal cancels it

  private constructor(
    readonly settings: Settings,
    private validator: Validator,
  ) {
    for (let n = 1; n <= settings.connectors; n++) this.connectors.set(n, new Connector(n));
    this.messages = messagesFor(settings);
  }

  static async create(settings: Settings): Promise<Charger> {
    return new Charger(settings, await Validator.load(settings.version));
  }

  // --- tasks

  private record(direction: "in" | "out", raw: string): void {
    this.frames.push({ seq: ++this.seq, at: now(), direction, raw });
    if (this.frames.length > LOG_LIMIT) this.frames.splice(0, this.frames.length - LOG_LIMIT);
  }

  private spawn(work: () => Promise<unknown>): void {
    work().catch((e: unknown) => {
      if (isLinkError(e)) return; // the link went away mid-call; the supervisor reports and reconnects
      console.warn("simulator task failed", e);
      this.error = describe(e);
    });
  }

  get online(): boolean {
    return this.link !== null && this.state === "connected";
  }

  // --- connection

  /** Go online and stay online: the supervisor reconnects whenever the link drops, until disconnect(). */
  start(): void {
    this.wantOnline = true;
    this.state = "connecting";
    this.error = null;
    if (!this.supervisor) this.supervisor = this.supervise().finally(() => (this.supervisor = null));
  }

  private async supervise(): Promise<void> {
    let backoff = 1;
    while (this.wantOnline) {
      const wait = this.resumeAt - clock();
      if (wait > 0) {
        this.retryAt = this.resumeAt;
        await this.sleep(wait);
        continue;
      }
      this.state = "connecting";
      this.retryAt = null;
      let connected = false;
      try {
        connected = await this.connectOnce();
      } catch (e) {
        if (e instanceof Refused) {
          this.state = "failed";
          this.error = e.message;
          this.wantOnline = false;
          return;
        }
        this.error = e instanceof ConnectError ? e.message : describe(e);
        this.offlineReason ??= "could not reach the backend";
      }
      if (!this.wantOnline) break;
      if (connected) backoff = 1;
      if (this.resumeAt > clock()) continue; // a deliberate outage: wait it out, then reconnect at once
      this.state = "offline";
      this.retryAt = clock() + backoff;
      await this.sleep(backoff);
      backoff = Math.min(backoff * 2, BACKOFF_MAX_S);
    }
    this.state = "disconnected";
    this.retryAt = null;
  }

  /** Sleep, unless reconnect() asks to try now. */
  private async sleep(seconds: number): Promise<void> {
    this.wake.clear();
    await this.wake.wait(seconds);
  }

  private async closeStale(): Promise<void> {
    const sockets = this.stale;
    this.stale = [];
    await Promise.all(sockets.map(({ ws, code, reason }) => closeAndWait(ws, code, reason)));
  }

  /** One connection, from handshake to drop. Returns whether it got as far as connected. */
  private async connectOnce(): Promise<boolean> {
    await this.closeStale();
    const s = this.settings;
    let ws: WebSocket;
    try {
      ws = new WebSocket(`${s.url.replace(/\/+$/, "")}/${s.chargePointId}`, [SUBPROTOCOL[s.version]]);
    } catch (e) {
      // A malformed URL, or ws:// from an https page (mixed content).
      throw new Refused(`the browser refused the URL: ${e instanceof Error ? e.message : e}`);
    }
    this.opening = ws;
    try {
      await opened(ws);
    } finally {
      this.opening = null;
    }
    if (!this.wantOnline) {
      ws.close();
      return false;
    }
    const link = new Link(ws, this.validator, handlersFor(s.version, this), (d, raw) => this.record(d, raw));
    this.link = link;
    this.state = "connected";
    this.error = null;
    // Coming online runs beside the reader, so a link that dies mid-boot fails its calls at once.
    this.spawn(() => this.comeOnline(link));
    await link.lost.wait();
    if (link.closeEvent) this.offlineReason ??= closed(link.closeEvent);
    this.link = null;
    if (this.wantOnline && this.state === "connected") this.state = "offline";
    return true;
  }

  /** What a charger does on a fresh connection: boot only after a power-up, send what waited, say how each
   * connector is, then heartbeat. */
  private async comeOnline(link: Link): Promise<void> {
    if (!this.booted) {
      const reply = await link.call(this.messages.boot());
      if (reply == null) throw new Error("the backend answered BootNotification with a CallError");
      this.heartbeatS = Number(reply.interval) || 60;
      this.booted = true;
      this.boots += 1;
    }
    await this.flush(link);
    for (const c of this.connectors.values()) if (c.saved) await this.endSaved(c);
    for (const c of this.connectors.values()) await this.status(c);
    this.offlineReason = null;
    this.spawn(() => this.heartbeats(link));
    for (const c of this.connectors.values()) {
      // a start that was waiting for the backend
      if (c.plugged && c.idTag && c.transaction == null) this.spawn(() => this.charge(c));
    }
  }

  private async flush(link: Link): Promise<void> {
    while (this.outbox.length) {
      await link.call(this.outbox[0]);
      this.outbox.shift();
    }
  }

  private async heartbeats(link: Link): Promise<void> {
    while (!(await link.lost.wait(this.heartbeatS))) await link.call(this.messages.heartbeat());
  }

  /** A call that needs the backend's answer now: Authorize, a start. Fails when offline. */
  private call(out: Outgoing) {
    if (!this.link) throw new Offline("the charger is offline");
    return this.link.call(out);
  }

  /** A message the backend must get eventually: readings, stops. Queued when offline, or when the link dies
   * while sending (it may have arrived; the backend treats a repeat as the same message). */
  private async deliver(out: Outgoing): Promise<void> {
    const scope = this.scope;
    if (this.link && !this.outbox.length) {
      try {
        await this.link.call(out);
        return;
      } catch (e) {
        if (!isLinkError(e)) throw e;
      }
    }
    if (scope.cancelled) return; // a power cut ended this work mid-send
    this.outbox.push(out);
    if (this.outbox.length > OUTBOX_LIMIT) this.outbox.shift();
  }

  /** Report a connector's status now. Offline it is skipped: the next connection reports every connector's
   * current status anyway. */
  private async status(c: Connector, how?: StatusHow): Promise<void> {
    c.status = this.messages.statusName(c, how);
    if (!this.link) return;
    try {
      await this.link.call(this.messages.status(c));
    } catch (e) {
      if (!isLinkError(e)) throw e;
    }
  }

  /** Close the connection cleanly and open a new one at once. Running transactions carry on. */
  reconnect(): void {
    this.resumeAt = 0;
    this.offlineReason = "reconnecting";
    this.dropLink(1000, ""); // closed cleanly, and fully, before the new connection opens
    this.wake.set();
    if (!this.wantOnline) this.start();
  }

  /** Stop using the link at once: no more reading or writing. The socket closes before the next connection. */
  private dropLink(code = 4000, reason = "simulated outage"): void {
    if (!this.link) return;
    this.stale.push({ ws: this.link.ws, code, reason });
    this.link.lose();
  }

  /** The network goes away for `seconds`. The charger keeps charging and queues what it would send. */
  networkDrop(seconds = 30): void {
    this.resumeAt = clock() + seconds;
    this.offlineReason = `network drop (${seconds} s)`;
    this.dropLink();
  }

  /** Lose power for `backAfterS`. Charging stops at once. With keepTransactions the charger saved its
   * transactions and outbox and ends them with PowerLoss after the reboot; without, both are lost. */
  powerCut(backAfterS = 3, keepTransactions = false): void {
    this.resumeAt = clock() + backAfterS;
    this.offlineReason = `power cut, transactions ${keepTransactions ? "saved" : "lost"}`;
    this.booted = false;
    this.dropLink(); // the power goes first: the link dies before anything else can be sent on it
    this.scope.cancel();
    this.scope = new Scope();
    if (!keepTransactions) this.outbox = [];
    for (const c of this.connectors.values()) {
      c.powerW = 0;
      c.stop = null;
      c.starting = false;
      if (keepTransactions && c.transaction != null) {
        c.saved = true;
        c.note = "power cut: transaction saved";
      } else {
        if (c.transaction != null) c.note = "power cut: transaction lost";
        c.transaction = c.idTag = c.remoteStartId = null;
        c.startWh = null;
        c.startedAt = null;
      }
    }
  }

  /** Remove the charger: go offline for good. */
  async disconnect(): Promise<void> {
    this.wantOnline = false;
    this.wake.set();
    this.opening?.close();
    this.dropLink(1000, "");
    this.scope.cancel();
    await Promise.all([this.closeStale(), this.supervisor]);
    this.state = "disconnected";
  }

  // --- what a person does at the charger

  private connector(no: number): Connector {
    const c = this.connectors.get(no);
    if (!c) throw new Error("no such connector");
    return c;
  }

  async plugIn(no: number): Promise<void> {
    const c = this.connector(no);
    if (c.plugged) return;
    c.plugged = true;
    c.note = "cable plugged in";
    await this.status(c);
    if (c.idTag && c.transaction == null && this.online) this.spawn(() => this.charge(c));
  }

  async unplug(no: number): Promise<void> {
    const c = this.connector(no);
    if (c.transaction != null && c.stop) {
      c.stopReason = "EVDisconnected";
      c.stop.set();
      while (c.transaction != null) await new Promise((r) => setTimeout(r, 50));
    }
    c.plugged = false;
    c.idTag = c.remoteStartId = null;
    c.note = "cable unplugged";
    await this.status(c);
  }

  /** A card on the reader. Returns the backend's answer, or "Offline". */
  async tap(no: number, idTag: string): Promise<string> {
    const c = this.connector(no);
    if (c.transaction != null && idTag.toUpperCase() === (c.idTag ?? "").toUpperCase()) {
      this.stop(no); // the same card again is the driver stopping, online or not
      return "Accepted";
    }
    if (!this.online) {
      c.note = `card ${idTag}: no connection, cannot authorize`;
      return "Offline";
    }
    const status = this.messages.authorizeStatus(await this.call(this.messages.authorize(idTag)));
    c.note = `card ${idTag}: ${status}`;
    if (status !== "Accepted" || c.transaction != null) return status;
    c.idTag = idTag;
    c.remoteStartId = null;
    if (c.plugged) this.spawn(() => this.charge(c));
    else await this.status(c, { waiting: true });
    return status;
  }

  /** The driver's own stop (the charger's button). */
  stop(no: number): void {
    const c = this.connector(no);
    if (c.transaction != null && c.stop) {
      c.stopReason = "Local";
      c.stop.set();
    }
  }

  // --- what the backend asks, called by the links

  remoteStart(idTag: string, no: number | null, remoteStartId: number | null = null): boolean {
    const free = [...this.connectors.values()].filter((c) => c.transaction == null && !c.idTag);
    const c = no ? this.connectors.get(no) : free[0];
    if (!c || c.transaction != null) return false;
    c.idTag = idTag;
    c.remoteStartId = remoteStartId;
    c.note = c.plugged ? "remote start" : "remote start: plug in to begin";
    if (c.plugged) this.spawn(() => this.charge(c));
    else this.spawn(() => this.status(c, { waiting: true }));
    return true;
  }

  remoteStop(transaction: string | number): boolean {
    for (const c of this.connectors.values()) {
      if (c.transaction != null && String(c.transaction) === String(transaction) && c.stop) {
        c.stopReason = "Remote";
        c.stop.set();
        return true;
      }
    }
    return false;
  }

  triggeredReadings(no: number | null): void {
    for (const c of this.connectors.values()) {
      if (no == null || no === c.no) {
        this.spawn(() => this.deliver(this.messages.reading(c, { inTransaction: false, offline: false })));
      }
    }
  }

  // --- a transaction

  private async charge(c: Connector): Promise<void> {
    if (c.idTag == null || c.transaction != null || c.starting) return;
    const scope = this.scope; // a power cut cancels everything below: check it after every wait
    const stop = new Flag();
    c.stop = stop;
    c.stopReason = "Local";
    c.seq = 0;
    c.starting = true;
    let tx: string | number, status: string;
    try {
      [tx, status] = await this.messages.start(c, (out) => this.call(out));
    } catch (e) {
      if (scope.cancelled) throw new Cancelled();
      if (e instanceof Offline || e instanceof Timeout) {
        c.note = "start waits for the connection";
        return;
      }
      throw e;
    } finally {
      c.starting = false;
    }
    scope.check();
    if (status !== "Accepted") {
      // StopTransactionOnInvalidId / StopTxOnInvalidId: a refused start ends at once.
      c.note = `start refused: ${status}`;
      c.transaction = tx;
      await this.deliver(this.messages.stop(c, "DeAuthorized", { offline: !this.online }));
      scope.check();
      c.transaction = c.idTag = c.remoteStartId = null;
      c.stop = null;
      await this.status(c);
      return;
    }
    c.transaction = tx;
    c.powerW = this.settings.powerW;
    c.startWh = c.registerWh;
    c.startedAt = now();
    c.note = `charging: transaction ${tx}`;
    await this.status(c, { charging: true });
    scope.check();
    let last = clock();
    let carry = 0; // energy below 1 Wh, in W·s, so nothing is lost to rounding
    while (!stop.isSet) {
      await stop.wait(this.settings.meterIntervalS, scope);
      const t = clock();
      carry += Math.round(c.powerW * (t - last) * this.settings.speed);
      last = t;
      c.registerWh += Math.floor(carry / 3600);
      carry %= 3600;
      if (!stop.isSet) {
        await this.deliver(this.messages.reading(c, { inTransaction: true, offline: !this.online }));
        scope.check();
      }
    }
    c.powerW = 0;
    await this.deliver(this.messages.stop(c, c.stopReason, { offline: !this.online }));
    scope.check();
    c.note = `stopped (${c.stopReason}) at ${c.registerWh} Wh${this.online ? "" : ", sent when back online"}`;
    c.startWh = null;
    c.startedAt = null;
    c.transaction = c.idTag = c.remoteStartId = null;
    c.stop = null;
    await this.status(c, { finished: true });
  }

  /** After the reboot: end the transaction the power cut interrupted, with the register as it stood. */
  private async endSaved(c: Connector): Promise<void> {
    await this.deliver(this.messages.stop(c, "PowerLoss", { offline: false }));
    c.note = `ended after the power cut (PowerLoss) at ${c.registerWh} Wh`;
    c.saved = false;
    c.startWh = null;
    c.startedAt = null;
    c.transaction = c.idTag = c.remoteStartId = null;
  }

  // --- for the page (snake_case, the same shape as the Python API returns)

  snapshot(): ChargerSnapshot {
    const s = this.settings;
    return {
      charge_point_id: s.chargePointId,
      version: s.version,
      url: s.url,
      state: this.state,
      error: this.error,
      offline_reason: this.offlineReason,
      retry_in_s: this.retryAt != null ? Math.max(0, Math.round((this.retryAt - clock()) * 10) / 10) : null,
      queued: this.outbox.length,
      boots: this.boots,
      power_w: s.powerW,
      speed: s.speed,
      connectors: [...this.connectors.values()].map((c) => ({
        no: c.no,
        status: c.status,
        plugged: c.plugged,
        id_tag: c.idTag,
        transaction: c.transaction,
        saved: c.saved,
        register_wh: c.registerWh,
        session_wh: c.startWh != null ? c.registerWh - c.startWh : null,
        started_at: c.startedAt,
        power_w: c.powerW,
        note: c.note,
      })),
      last_frame: this.frames.length ? this.frames[this.frames.length - 1].seq : 0,
    };
  }
}

export interface ChargerSnapshot {
  charge_point_id: string;
  version: string;
  url: string;
  state: State;
  error: string | null;
  offline_reason: string | null;
  retry_in_s: number | null;
  queued: number;
  boots: number;
  power_w: number;
  speed: number;
  connectors: {
    no: number;
    status: string;
    plugged: boolean;
    id_tag: string | null;
    transaction: string | number | null;
    saved: boolean;
    register_wh: number;
    session_wh: number | null;
    started_at: string | null;
    power_w: number;
    note: string;
  }[];
  last_frame: number;
}

/** Resolve once the socket is open; reject if it closes first or the handshake takes too long. */
function opened(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.close();
      reject(new ConnectError(`the handshake took longer than ${OPEN_TIMEOUT_S} s`));
    }, OPEN_TIMEOUT_S * 1000);
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.addEventListener("close", () => {
      clearTimeout(timer);
      reject(
        new ConnectError(
          "could not open the connection. The browser does not say why: the backend may be unreachable, " +
            "refuse this charge point ID or subprotocol, or present a certificate the browser does not trust.",
        ),
      );
    });
  });
}

function closeAndWait(ws: WebSocket, code: number, reason: string): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 2000); // never let a slow close handshake hold up the reconnect
    ws.addEventListener("close", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.close(code, reason);
  });
}

function closed(ev: CloseEvent): string {
  if (ev.code === 1006 || ev.code === 1005) return "the connection dropped";
  return `the backend closed the connection (${ev.code}${ev.reason ? `: ${ev.reason}` : ""})`;
}

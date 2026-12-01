// One WebSocket connection: carries the charger's calls and answers the backend's, as the Python `ocpp`
// package's ChargePoint does. One call at a time (the spec's rule, and the package's lock), a 30 s response
// timeout, and every payload checked against the schemas in both directions.
import type { Outgoing, Reply } from "./model";
import { CALL, CALL_ERROR, CALL_RESULT, OcppError, ocppError, type Validator } from "./schemas";
import { Flag, Offline, Timeout } from "./util";

const RESPONSE_TIMEOUT_S = 30;

export type Handler = (payload: Record<string, unknown>) => Record<string, unknown>;

interface Pending {
  resolve: (msg: unknown[]) => void;
  reject: (e: Error) => void;
}

export class Link {
  /** Set when the link is gone: every call still waiting on it fails at once. */
  readonly lost = new Flag();
  closeEvent: CloseEvent | null = null;
  private pending = new Map<string, Pending>();
  private lock: Promise<void> = Promise.resolve();

  constructor(
    readonly ws: WebSocket,
    private validator: Validator,
    private handlers: Record<string, Handler>,
    private record: (direction: "in" | "out", raw: string) => void,
  ) {
    ws.addEventListener("message", (ev) => this.receive(ev.data));
    ws.addEventListener("close", (ev) => {
      this.closeEvent = ev;
      this.lose();
    });
  }

  /** The link is gone, or treated as gone (a simulated outage): fail every call, read and send nothing more. */
  lose(): void {
    if (this.lost.isSet) return;
    this.lost.set();
    for (const p of this.pending.values()) p.reject(new Offline("the connection dropped"));
    this.pending.clear();
  }

  private send(raw: string): void {
    if (this.lost.isSet || this.ws.readyState !== WebSocket.OPEN) throw new Offline("the connection dropped");
    this.record("out", raw);
    this.ws.send(raw);
  }

  /** Send a call and wait for its answer. Resolves null when the backend answers with a CallError. */
  async call({ action, payload }: Outgoing): Promise<Reply> {
    this.validator.check(CALL, action, payload); // a bad outgoing payload is the simulator's bug: fail loudly
    const previous = this.lock;
    let release!: () => void;
    this.lock = new Promise((r) => (release = r));
    try {
      await Promise.race([previous, this.lost.wait()]);
      if (this.lost.isSet) throw new Offline("the connection dropped");
      const id = crypto.randomUUID();
      const answer = new Promise<unknown[]>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Timeout(`waited ${RESPONSE_TIMEOUT_S}s for the answer to ${action}`));
        }, RESPONSE_TIMEOUT_S * 1000);
        const settle = <T>(fn: (v: T) => void) => (v: T) => {
          clearTimeout(timer);
          fn(v);
        };
        this.pending.set(id, { resolve: settle(resolve), reject: settle(reject) });
      });
      try {
        this.send(JSON.stringify([CALL, id, action, payload]));
      } catch (e) {
        this.pending.get(id)?.reject(e as Error); // fail this call's answer, so its timer never fires
        this.pending.delete(id);
      }
      const msg = await answer;
      if (msg[0] === CALL_ERROR) return null; // as the package does by default: logged, no result
      this.validator.check(CALL_RESULT, action, msg[2]);
      return msg[2];
    } finally {
      release();
    }
  }

  private receive(data: unknown): void {
    if (this.lost.isSet) return; // an outage: the charger no longer hears this socket
    const raw = typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer);
    this.record("in", raw);
    let msg: unknown;
    try {
      msg = JSON.parse(raw);
    } catch {
      return; // not OCPP; the package logs and ignores it
    }
    if (!Array.isArray(msg)) return;
    if (msg[0] === CALL) {
      this.answer(msg);
    } else if (msg[0] === CALL_RESULT || msg[0] === CALL_ERROR) {
      const pending = this.pending.get(String(msg[1]));
      if (!pending) return; // an answer to nothing we asked: ignored
      this.pending.delete(String(msg[1]));
      pending.resolve(msg);
    }
  }

  private answer(msg: unknown[]): void {
    const [, id, action, payload] = msg as [number, string, string, Record<string, unknown>];
    let reply: string;
    try {
      const handler = this.handlers[action];
      if (!handler) {
        throw this.validator.actions.has(action)
          ? ocppError("NotImplemented", `No handler for ${action} registered.`)
          : ocppError("NotSupported", `${action} not supported by OCPP${this.validator.version}.`);
      }
      this.validator.check(CALL, action, payload);
      let result: Record<string, unknown>;
      try {
        result = clean(handler(payload ?? {}));
      } catch (e) {
        console.warn(`error while handling ${action}`, e);
        throw ocppError("InternalError");
      }
      this.validator.check(CALL_RESULT, action, result);
      reply = JSON.stringify([CALL_RESULT, id, result]);
    } catch (e) {
      const err = e instanceof OcppError ? e : ocppError("InternalError");
      reply = JSON.stringify([CALL_ERROR, id, err.code, err.description, err.details]);
    }
    try {
      this.send(reply);
    } catch {
      // the link died while answering; the backend times out, as with real hardware
    }
  }
}

/** Drop undefined fields, as the package drops None. */
function clean<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

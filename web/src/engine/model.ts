import type { Version } from "./schemas";
import type { Flag } from "./util";

export interface Settings {
  url: string; // backend base, e.g. wss://csms.example.com/ocpp; the charge point ID is appended
  chargePointId: string;
  version: Version;
  connectors: number;
  powerW: number;
  meterIntervalS: number;
  speed: number; // energy fast-forward: 60 charges an hour's energy in a minute
  vendor: string;
  model: string;
}

export class Connector {
  status = "Available"; // as the charger reports it in its version
  plugged = false;
  idTag: string | null = null; // an accepted token waiting for the cable, or the running transaction's
  remoteStartId: number | null = null; // 2.x: the app's start request this transaction answers
  transaction: string | number | null = null; // 1.6: the backend's integer; 2.x: our own name
  registerWh = 0;
  startWh: number | null = null; // the register when the running transaction started
  startedAt: string | null = null;
  powerW = 0;
  stop: Flag | null = null; // set to end the running transaction
  stopReason = "Local";
  saved = false; // the transaction survived a power cut and must be ended after the reboot
  starting = false; // a start is waiting for the backend's answer; never start twice
  seq = 0; // 2.x seqNo, the next one to use
  note = ""; // the last thing that happened, for the page

  constructor(readonly no: number) {}

  nextSeq(): number {
    return this.seq++;
  }
}

/** A call the charger sends: the action and its camelCase payload, as on the wire. */
export interface Outgoing {
  action: string;
  payload: Record<string, unknown>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Reply = any; // the backend's answer, already checked against its schema; null after a CallError

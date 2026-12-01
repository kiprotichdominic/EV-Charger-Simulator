// Build the OCPP payloads for one version. Field for field what the Python engine's Messages16 / Messages201
// send; the payloads are camelCase here because there is no snake_case layer in between.
import type { Connector, Outgoing, Reply, Settings } from "./model";
import type { Version } from "./schemas";
import { now } from "./util";

const ENERGY = "Energy.Active.Import.Register";
const POWER = "Power.Active.Import";

export interface StatusHow {
  charging?: boolean;
  waiting?: boolean;
  finished?: boolean;
}

export type Call = (out: Outgoing) => Promise<Reply>;

export interface Messages {
  boot(): Outgoing;
  heartbeat(): Outgoing;
  statusName(c: Connector, how?: StatusHow): string;
  status(c: Connector): Outgoing;
  authorize(idTag: string): Outgoing;
  authorizeStatus(reply: Reply): string;
  start(c: Connector, call: Call): Promise<[string | number, string]>;
  reading(c: Connector, opts: { inTransaction: boolean; offline: boolean }): Outgoing;
  stop(c: Connector, reason: string, opts: { offline: boolean }): Outgoing;
}

/** The backend answered with a CallError: the call has no result to read. */
function need(reply: Reply, action: string): Reply {
  if (reply == null) throw new Error(`the backend answered ${action} with a CallError`);
  return reply;
}

/** One meterValue entry: the energy register, and power while charging. 1.6J sends text, 2.x numbers. */
function sample(wh: number, opts: { context?: string; powerW?: number; v2: boolean }): Record<string, unknown> {
  const energy: Record<string, unknown> = { measurand: ENERGY };
  if (opts.context) energy.context = opts.context;
  const sampled = [energy];
  const values: [number, string][] = [[wh, "Wh"]];
  if (opts.powerW !== undefined) {
    sampled.push({ measurand: POWER });
    values.push([opts.powerW, "W"]);
  }
  sampled.forEach((s, i) => {
    const [value, unit] = values[i];
    if (opts.v2) {
      s.value = value;
      s.unitOfMeasure = { unit };
    } else {
      s.value = String(value);
      s.unit = unit;
    }
  });
  return { timestamp: now(), sampledValue: sampled };
}

class Messages16 implements Messages {
  constructor(private settings: Settings) {}

  boot(): Outgoing {
    const s = this.settings;
    return {
      action: "BootNotification",
      payload: { chargePointVendor: s.vendor, chargePointModel: s.model, firmwareVersion: "sim-1.0" },
    };
  }

  heartbeat(): Outgoing {
    return { action: "Heartbeat", payload: {} };
  }

  statusName(c: Connector, how: StatusHow = {}): string {
    if (how.charging || c.transaction != null) return "Charging";
    if (c.plugged && how.finished) return "Finishing"; // the cable is still in after the transaction
    return c.plugged || how.waiting || c.idTag ? "Preparing" : "Available";
  }

  status(c: Connector): Outgoing {
    return {
      action: "StatusNotification",
      payload: { connectorId: c.no, errorCode: "NoError", status: c.status, timestamp: now() },
    };
  }

  authorize(idTag: string): Outgoing {
    return { action: "Authorize", payload: { idTag } };
  }

  authorizeStatus(reply: Reply): string {
    return String(need(reply, "Authorize").idTagInfo.status);
  }

  async start(c: Connector, call: Call): Promise<[number, string]> {
    const reply = need(
      await call({
        action: "StartTransaction",
        payload: { connectorId: c.no, idTag: c.idTag, meterStart: c.registerWh, timestamp: now() },
      }),
      "StartTransaction",
    );
    return [reply.transactionId, String(reply.idTagInfo.status)];
  }

  reading(c: Connector, { inTransaction }: { inTransaction: boolean; offline: boolean }): Outgoing {
    const payload: Record<string, unknown> = { connectorId: c.no };
    if (inTransaction && c.transaction != null) payload.transactionId = c.transaction;
    payload.meterValue = [sample(c.registerWh, { powerW: inTransaction ? c.powerW : undefined, v2: false })];
    return { action: "MeterValues", payload };
  }

  stop(c: Connector, reason: string): Outgoing {
    const allowed = new Set(["EVDisconnected", "Remote", "DeAuthorized", "PowerLoss"]);
    const payload: Record<string, unknown> = {
      transactionId: c.transaction,
      meterStop: c.registerWh,
      timestamp: now(),
      reason: allowed.has(reason) ? reason : "Local",
    };
    if (c.idTag != null) payload.idTag = c.idTag;
    return { action: "StopTransaction", payload };
  }
}

/** 2.0.1, and 2.1, which keeps 2.0.1's model for everything the simulator does. */
class Messages2 implements Messages {
  constructor(private settings: Settings) {}

  boot(): Outgoing {
    const s = this.settings;
    return {
      action: "BootNotification",
      payload: {
        chargingStation: { vendorName: s.vendor, model: s.model, firmwareVersion: "sim-1.0" },
        reason: "PowerUp",
      },
    };
  }

  heartbeat(): Outgoing {
    return { action: "Heartbeat", payload: {} };
  }

  statusName(c: Connector, how: StatusHow = {}): string {
    // 2.x reports only whether the connector is in use; charging shows in TransactionEvent.
    return c.plugged || how.charging || c.transaction != null ? "Occupied" : "Available";
  }

  status(c: Connector): Outgoing {
    return {
      action: "StatusNotification",
      payload: { timestamp: now(), connectorStatus: c.status, evseId: c.no, connectorId: 1 },
    };
  }

  authorize(idTag: string): Outgoing {
    return { action: "Authorize", payload: { idToken: { idToken: idTag, type: "ISO14443" } } };
  }

  authorizeStatus(reply: Reply): string {
    return String(need(reply, "Authorize").idTokenInfo.status);
  }

  private token(c: Connector): Record<string, string> {
    return { idToken: c.idTag ?? "", type: c.remoteStartId ? "Central" : "ISO14443" };
  }

  async start(c: Connector, call: Call): Promise<[string, string]> {
    const tx = crypto.randomUUID();
    const info: Record<string, unknown> = { transactionId: tx, chargingState: "Charging" };
    if (c.remoteStartId != null) info.remoteStartId = c.remoteStartId;
    const reply = need(
      await call({
        action: "TransactionEvent",
        payload: {
          eventType: "Started",
          timestamp: now(),
          triggerReason: c.remoteStartId ? "RemoteStart" : "Authorized",
          seqNo: c.nextSeq(),
          transactionInfo: info,
          evse: { id: c.no, connectorId: 1 },
          idToken: this.token(c),
          meterValue: [sample(c.registerWh, { context: "Transaction.Begin", v2: true })],
        },
      }),
      "TransactionEvent",
    );
    return [tx, String(reply.idTokenInfo?.status ?? "Accepted")];
  }

  reading(c: Connector, { inTransaction, offline }: { inTransaction: boolean; offline: boolean }): Outgoing {
    if (!inTransaction || c.transaction == null) {
      return { action: "MeterValues", payload: { evseId: c.no, meterValue: [sample(c.registerWh, { v2: true })] } };
    }
    const payload: Record<string, unknown> = {
      eventType: "Updated",
      timestamp: now(),
      triggerReason: "MeterValuePeriodic",
      seqNo: c.nextSeq(),
      transactionInfo: { transactionId: String(c.transaction) },
      evse: { id: c.no, connectorId: 1 },
      meterValue: [sample(c.registerWh, { context: "Sample.Periodic", powerW: c.powerW, v2: true })],
    };
    if (offline) payload.offline = true;
    return { action: "TransactionEvent", payload };
  }

  stop(c: Connector, reason: string, { offline }: { offline: boolean }): Outgoing {
    const trigger: Record<string, string> = {
      EVDisconnected: "EVCommunicationLost",
      Remote: "RemoteStop",
      DeAuthorized: "Deauthorized",
      PowerLoss: "AbnormalCondition",
    };
    const payload: Record<string, unknown> = {
      eventType: "Ended",
      timestamp: now(),
      triggerReason: trigger[reason] ?? "StopAuthorized",
      seqNo: c.nextSeq(),
      transactionInfo: { transactionId: String(c.transaction), chargingState: "Idle", stoppedReason: reason },
      evse: { id: c.no, connectorId: 1 },
      meterValue: [sample(c.registerWh, { context: "Transaction.End", v2: true })],
    };
    if (offline) payload.offline = true;
    return { action: "TransactionEvent", payload };
  }
}

export function messagesFor(settings: Settings): Messages {
  const versions: Record<Version, new (s: Settings) => Messages> = {
    "1.6": Messages16,
    "2.0.1": Messages2,
    "2.1": Messages2,
  };
  return new versions[settings.version](settings);
}

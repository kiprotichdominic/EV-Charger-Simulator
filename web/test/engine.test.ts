import { afterEach, describe, expect, it } from "vitest";
import { Charger } from "../src/engine/charger";
import type { Version } from "../src/engine/schemas";
import { CALL_ERROR, CALL_RESULT, Csms, until } from "./csms";

let csms: Csms | null = null;
let charger: Charger | null = null;

afterEach(async () => {
  await charger?.disconnect();
  await csms?.close();
  charger = csms = null;
});

async function setup(version: Version, connectors = 2) {
  csms = await Csms.start(version);
  charger = await Charger.create({
    url: csms.url,
    chargePointId: "SIM-001",
    version,
    connectors,
    powerW: 7400,
    meterIntervalS: 0.05,
    speed: 3600,
    vendor: "CCMS",
    model: "Simulator",
  });
  charger.start();
  await until(() => csms!.received.filter((r) => r.action === "StatusNotification").length === connectors, "boot");
  return { csms, charger };
}

describe("OCPP 1.6J", () => {
  it("boots, charges on card and cable, and stops remotely", async () => {
    const { csms, charger } = await setup("1.6");
    expect(csms.actions().slice(0, 3)).toEqual(["BootNotification", "StatusNotification", "StatusNotification"]);
    expect(charger.heartbeatS).toBe(300);

    expect(await charger.tap(1, "RFID0001")).toBe("Accepted");
    await charger.plugIn(1);
    // The charger takes the transaction ID from the backend's answer, a moment after the request arrives.
    await until(() => charger.connectors.get(1)!.transaction != null, "start");
    expect(charger.connectors.get(1)!.transaction).toBe(100);
    await until(() => csms.received.filter((r) => r.action === "MeterValues").length >= 2, "readings");
    const reading = csms.last("MeterValues")!;
    expect(reading.transactionId).toBe(100);
    expect(reading.meterValue[0].sampledValue[0]).toMatchObject({ measurand: "Energy.Active.Import.Register", unit: "Wh" });
    expect(typeof reading.meterValue[0].sampledValue[0].value).toBe("string");

    const answer = await csms.call("RemoteStopTransaction", { transactionId: 100 });
    expect(answer).toEqual([CALL_RESULT, answer[1], { status: "Accepted" }]);
    await until(() => csms.last("StopTransaction"), "stop");
    const stop = csms.last("StopTransaction")!;
    expect(stop.reason).toBe("Remote");
    expect(stop.meterStop).toBeGreaterThan(0);
    await until(() => csms.last("StatusNotification", (p) => p.status === "Finishing"), "Finishing");
    expect(csms.invalid).toEqual([]);
  });

  it("answers configuration and reports bad requests as CallErrors", async () => {
    const { csms } = await setup("1.6", 1);
    expect((await csms.call("ChangeConfiguration", { key: "MeterValueSampleInterval", value: "60" }))[2]).toEqual({
      status: "Accepted",
    });
    expect((await csms.call("GetConfiguration", { key: ["MeterValueSampleInterval", "Nope"] }))[2]).toEqual({
      configurationKey: [{ key: "MeterValueSampleInterval", readonly: false, value: "60" }],
      unknownKey: ["Nope"],
    });
    const missing = await csms.call("RemoteStartTransaction", {});
    expect(missing.slice(0, 3)).toEqual([CALL_ERROR, missing[1], "ProtocolError"]);
    const wrongType = await csms.call("RemoteStartTransaction", { idTag: 5 });
    expect(wrongType[2]).toBe("TypeConstraintViolation");
    const extra = await csms.call("Reset", { type: "Soft", extra: 1 });
    expect(extra[2]).toBe("FormatViolation");
    expect((await csms.call("UnlockConnector", { connectorId: 1 }))[2]).toBe("NotImplemented");
    expect((await csms.call("MadeUp", {}))[2]).toBe("NotSupported");
  });

  it("refuses a card the backend refuses, and fails loudly on a CallError", async () => {
    const { csms, charger } = await setup("1.6", 1);
    csms.answers.Authorize = () => ({ idTagInfo: { status: "Blocked" } });
    expect(await charger.tap(1, "BAD")).toBe("Blocked");
    csms.answers.Authorize = () => ({ error: "InternalError" });
    await expect(charger.tap(1, "ERR")).rejects.toThrow(/CallError/);
  });
});

describe("OCPP 2.0.1", () => {
  it("starts remotely, survives a network drop with queued offline events, and reconnects without booting", async () => {
    const { csms, charger } = await setup("2.0.1", 1);
    const accepted = await csms.call("RequestStartTransaction", {
      idToken: { idToken: "APP-1", type: "Central" },
      remoteStartId: 42,
      evseId: 1,
    });
    expect(accepted[2]).toEqual({ status: "Accepted" });
    await charger.plugIn(1);
    await until(() => csms.last("TransactionEvent", (p) => p.eventType === "Started"), "started");
    const started = csms.last("TransactionEvent", (p) => p.eventType === "Started")!;
    expect(started.triggerReason).toBe("RemoteStart");
    expect(started.transactionInfo.remoteStartId).toBe(42);
    expect(started.seqNo).toBe(0);

    charger.networkDrop(0.8);
    // Frames sent before the drop may still be on the wire: let them land, then count.
    await new Promise((r) => setTimeout(r, 100));
    const before = csms.received.length;
    await until(() => charger.outbox.length >= 3, "queued readings");
    expect(csms.received.length).toBe(before); // nothing reaches the backend while the link is down
    await until(() => charger.online && charger.outbox.length === 0, "reconnected and flushed");
    expect(csms.connections).toBe(2);
    expect(csms.actions().filter((a) => a === "BootNotification")).toHaveLength(1); // it never rebooted
    const offline = csms.received.slice(before).filter((r) => r.payload.offline);
    expect(offline.length).toBeGreaterThan(0);

    const tx = charger.connectors.get(1)!.transaction as string;
    await csms.call("RequestStopTransaction", { transactionId: tx });
    await until(() => csms.last("TransactionEvent", (p) => p.eventType === "Ended"), "ended");
    const ended = csms.received.filter((r) => r.action === "TransactionEvent").map((r) => r.payload);
    expect(ended.at(-1)!.transactionInfo.stoppedReason).toBe("Remote");
    expect(ended.map((p) => p.seqNo)).toEqual(ended.map((_, i) => i)); // seqNo runs on without gaps
    expect(csms.invalid).toEqual([]);
  });

  it("stores and returns variables", async () => {
    const { csms } = await setup("2.0.1", 1);
    const component = { name: "OCPPCommCtrlr" };
    const variable = { name: "HeartbeatInterval" };
    expect(
      (await csms.call("SetVariables", { setVariableData: [{ component, variable, attributeValue: "120" }] }))[2],
    ).toEqual({ setVariableResult: [{ attributeStatus: "Accepted", component, variable }] });
    expect(
      (await csms.call("GetVariables", { getVariableData: [{ component, variable }, { component, variable: { name: "X" } }] }))[2],
    ).toEqual({
      getVariableResult: [
        { component, variable, attributeStatus: "Accepted", attributeValue: "120" },
        { component, variable: { name: "X" }, attributeStatus: "UnknownVariable" },
      ],
    });
  });
});

describe("OCPP 2.1", () => {
  it("ends a saved transaction with PowerLoss after the reboot", async () => {
    const { csms, charger } = await setup("2.1", 1);
    await charger.tap(1, "RFID0001");
    await charger.plugIn(1);
    await until(() => csms.last("TransactionEvent", (p) => p.eventType === "Updated"), "charging");
    charger.powerCut(0.3, true);
    expect(charger.connectors.get(1)!.saved).toBe(true);
    await until(() => csms.last("TransactionEvent", (p) => p.eventType === "Ended"), "PowerLoss stop");
    const ended = csms.last("TransactionEvent", (p) => p.eventType === "Ended")!;
    expect(ended.transactionInfo.stoppedReason).toBe("PowerLoss");
    expect(csms.actions().filter((a) => a === "BootNotification")).toHaveLength(2); // it rebooted
    // The charger clears the transaction once the backend has answered the stop, a moment after it arrives.
    await until(() => charger.connectors.get(1)!.transaction == null && !charger.connectors.get(1)!.saved, "cleared");
    expect(csms.invalid).toEqual([]);
  });

  it("forgets a lost transaction, and the meter never goes down", async () => {
    const { csms, charger } = await setup("2.1", 1);
    await charger.tap(1, "RFID0001");
    await charger.plugIn(1);
    await until(() => csms.last("TransactionEvent", (p) => p.eventType === "Updated"), "charging");
    const wh = charger.connectors.get(1)!.registerWh;
    charger.powerCut(0.3, false);
    await until(() => csms.actions().filter((a) => a === "BootNotification").length === 2 && charger.online, "reboot");
    await new Promise((r) => setTimeout(r, 200));
    expect(csms.last("TransactionEvent", (p) => p.eventType === "Ended")).toBeUndefined();
    expect(charger.connectors.get(1)!.transaction).toBeNull();
    expect(charger.connectors.get(1)!.registerWh).toBeGreaterThanOrEqual(wh);
    expect(charger.outbox).toEqual([]);
  });

  it("reconnects with backoff when the backend drops the connection", async () => {
    const { csms, charger } = await setup("2.1", 1);
    csms.socket!.close(1001, "restart");
    await until(() => charger.state === "offline", "offline");
    expect(charger.offlineReason).toBe("the backend closed the connection (1001: restart)");
    await until(() => charger.online && csms.connections === 2, "back online", 4);
    expect(csms.actions().filter((a) => a === "BootNotification")).toHaveLength(1);
  });
});

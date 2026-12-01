// What the charger answers when the backend asks, per version: the Python engine's Link16 / Link201 handlers.
// Anything without a handler is answered NotImplemented (a known action) or NotSupported (an unknown one).
import type { Handler } from "./link";

/** The part of the charger the handlers drive. */
export interface Controls {
  config: Map<string, string>;
  remoteStart(idTag: string, no: number | null, remoteStartId?: number | null): boolean;
  remoteStop(transaction: string | number): boolean;
  triggeredReadings(no: number | null): void;
}

type P = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const accepted = (ok: boolean) => ({ status: ok ? "Accepted" : "Rejected" });

function handlers16(charger: Controls): Record<string, Handler> {
  return {
    RemoteStartTransaction: (p: P) => accepted(charger.remoteStart(p.idTag, p.connectorId ?? null)),
    RemoteStopTransaction: (p: P) => accepted(charger.remoteStop(p.transactionId)),
    ChangeConfiguration: (p: P) => {
      charger.config.set(p.key, p.value);
      return { status: "Accepted" };
    },
    GetConfiguration: (p: P) => {
      const keys: string[] | undefined = p.key?.length ? p.key : undefined;
      const known = [...charger.config]
        .filter(([k]) => !keys || keys.includes(k))
        .map(([key, value]) => ({ key, readonly: false, value }));
      const unknown = (keys ?? []).filter((k) => !charger.config.has(k));
      return { configurationKey: known, unknownKey: unknown.length ? unknown : undefined };
    },
    TriggerMessage: (p: P) => {
      if (p.requestedMessage !== "MeterValues") return { status: "NotImplemented" };
      charger.triggeredReadings(p.connectorId ?? null);
      return { status: "Accepted" };
    },
    Reset: () => ({ status: "Accepted" }), // accepted; the simulator does not reboot on its own
  };
}

function handlers2(charger: Controls): Record<string, Handler> {
  const key = (item: P) => `${item.component.name}.${item.variable.name}`;
  return {
    RequestStartTransaction: (p: P) =>
      accepted(charger.remoteStart(p.idToken.idToken, p.evseId ?? null, p.remoteStartId)),
    RequestStopTransaction: (p: P) => accepted(charger.remoteStop(p.transactionId)),
    SetVariables: (p: P) => ({
      setVariableResult: (p.setVariableData as P[]).map((item) => {
        charger.config.set(key(item), item.attributeValue);
        return { attributeStatus: "Accepted", component: item.component, variable: item.variable };
      }),
    }),
    GetVariables: (p: P) => ({
      getVariableResult: (p.getVariableData as P[]).map((item) => {
        const value = charger.config.get(key(item));
        return value === undefined
          ? { component: item.component, variable: item.variable, attributeStatus: "UnknownVariable" }
          : { component: item.component, variable: item.variable, attributeStatus: "Accepted", attributeValue: value };
      }),
    }),
    TriggerMessage: (p: P) => {
      if (p.requestedMessage !== "MeterValues") return { status: "NotImplemented" };
      charger.triggeredReadings(p.evse?.id ?? null);
      return { status: "Accepted" };
    },
    Reset: () => ({ status: "Accepted" }), // accepted; the simulator does not reboot on its own
  };
}

export function handlersFor(version: string, charger: Controls): Record<string, Handler> {
  return version === "1.6" ? handlers16(charger) : handlers2(charger);
}

// The page's side of the engine worker: the same operations as the Python simulator's HTTP API, as messages.
import type { ChargerSnapshot, Frame } from "./engine/charger";
import type { Version } from "./engine/schemas";

export interface ConnectIn {
  url: string;
  charge_point_id: string;
  version: Version;
  connectors: number;
  power_w: number;
  meter_interval_s: number;
  speed: number;
}

export type Outage = "network_drop" | "power_cut_lost" | "power_cut_saved";
export type Action = "plug_in" | "unplug" | "tap" | "stop";

export interface Ops {
  list: { args: Record<string, never>; result: ChargerSnapshot[] };
  add: { args: ConnectIn; result: ChargerSnapshot };
  remove: { args: { cpid: string }; result: null };
  reconnect: { args: { cpid: string }; result: ChargerSnapshot };
  outage: { args: { cpid: string; kind: Outage; seconds: number }; result: ChargerSnapshot };
  act: {
    args: { cpid: string; action: Action; connector: number; id_tag?: string };
    result: { result: string | null; charger: ChargerSnapshot };
  };
  frames: { args: { cpid: string; after: number }; result: Frame[] };
}

export type Request = { [K in keyof Ops]: { id: number; op: K; args: Ops[K]["args"] } }[keyof Ops];
export type Response = { id: number; ok: true; value: unknown } | { id: number; ok: false; error: string };

export function connect(worker: Worker) {
  let next = 0;
  const waiting = new Map<number, (r: Response) => void>();
  worker.addEventListener("message", (ev: MessageEvent<Response>) => {
    waiting.get(ev.data.id)?.(ev.data);
    waiting.delete(ev.data.id);
  });
  return function call<K extends keyof Ops>(op: K, args: Ops[K]["args"]): Promise<Ops[K]["result"]> {
    const id = ++next;
    return new Promise((resolve, reject) => {
      waiting.set(id, (r) => (r.ok ? resolve(r.value as Ops[K]["result"]) : reject(new Error(r.error))));
      worker.postMessage({ id, op, args } as Request);
    });
  };
}

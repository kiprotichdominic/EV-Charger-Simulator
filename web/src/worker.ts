// The engine's home: a Web Worker, so charging, heartbeats and backoff keep their timing when the tab is in the
// background (the browser throttles timers on a hidden page far more than in a dedicated worker). It holds
// the chargers and answers the page, as the Python simulator's web.py does over HTTP.
import type { ConnectIn, Ops, Request, Response } from "./api";
import { Charger } from "./engine/charger";

const chargers = new Map<string, Charger>();

class BadRequest extends Error {}

function get(cpid: string): Charger {
  const c = chargers.get(cpid);
  if (!c) throw new BadRequest("no such simulated charger");
  return c;
}

function between(name: string, value: number, min: number, max: number): number {
  if (!Number.isFinite(value) || value < min || value > max) throw new BadRequest(`${name} must be ${min} to ${max}`);
  return value;
}

/** The checks web.py's ConnectIn model makes. */
function checkConnect(body: ConnectIn): ConnectIn {
  if (!/^wss?:\/\/./.test(body.url)) throw new BadRequest("the backend URL starts with ws:// or wss://");
  if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(body.charge_point_id)) {
    throw new BadRequest("use 1 to 64 letters, digits, and . _ : - in the charge point ID");
  }
  if (!["1.6", "2.0.1", "2.1"].includes(body.version)) throw new BadRequest("unsupported OCPP version");
  between("Connectors", body.connectors, 1, 8);
  if (!Number.isInteger(body.connectors)) throw new BadRequest("Connectors must be a whole number");
  between("Power", body.power_w, 1, 400_000);
  between("Reading interval", body.meter_interval_s, 0.05, 900);
  between("Energy speed", body.speed, 1, 3600);
  return body;
}

const ops: { [K in keyof Ops]: (args: Ops[K]["args"]) => Promise<Ops[K]["result"]> } = {
  async list() {
    return [...chargers.values()].map((c) => c.snapshot());
  },
  async add(args) {
    const body = checkConnect(args);
    const old = chargers.get(body.charge_point_id);
    if (old) {
      chargers.delete(body.charge_point_id);
      await old.disconnect();
    }
    const charger = await Charger.create({
      url: body.url,
      chargePointId: body.charge_point_id,
      version: body.version,
      connectors: body.connectors,
      powerW: Math.round(body.power_w),
      meterIntervalS: body.meter_interval_s,
      speed: body.speed,
      vendor: "CCMS",
      model: "Simulator",
    });
    chargers.set(body.charge_point_id, charger);
    charger.start();
    return charger.snapshot();
  },
  async remove({ cpid }) {
    await get(cpid).disconnect();
    chargers.delete(cpid);
    return null;
  },
  async reconnect({ cpid }) {
    const c = get(cpid);
    c.reconnect();
    return c.snapshot();
  },
  async outage({ cpid, kind, seconds }) {
    const c = get(cpid);
    between("Outage length", seconds, 0.1, 3600);
    if (kind === "network_drop") c.networkDrop(seconds);
    else c.powerCut(seconds, kind === "power_cut_saved");
    return c.snapshot();
  },
  async act({ cpid, action, connector, id_tag }) {
    const c = get(cpid);
    if (!c.connectors.has(connector)) throw new BadRequest("no such connector");
    let result: string | null = null;
    if (action === "plug_in") await c.plugIn(connector);
    else if (action === "unplug") await c.unplug(connector);
    else if (action === "tap") {
      if (!id_tag) throw new BadRequest("a card ID is required");
      if (id_tag.length > 36) throw new BadRequest("a card ID has at most 36 characters");
      result = await c.tap(connector, id_tag);
    } else c.stop(connector);
    return { result, charger: c.snapshot() };
  },
  async frames({ cpid, after }) {
    return get(cpid).frames.filter((f) => f.seq > after);
  },
};

self.addEventListener("message", async (ev: MessageEvent<Request>) => {
  const { id, op, args } = ev.data;
  let reply: Response;
  try {
    const run = ops[op] as (a: typeof args) => Promise<unknown>;
    reply = { id, ok: true, value: await run(args) };
  } catch (e) {
    reply = { id, ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  self.postMessage(reply);
});

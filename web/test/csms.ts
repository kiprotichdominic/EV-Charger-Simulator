// A minimal backend for the tests: accepts chargers on /ocpp/<id>, answers their calls, checks every call
// against the OCPP schemas, and can call the charger.
import { WebSocket as WsClient, WebSocketServer, type WebSocket } from "ws";
import { CALL, CALL_ERROR, CALL_RESULT, SUBPROTOCOL, Validator, type Version } from "../src/engine/schemas";

// The engine expects a browser WebSocket; `ws` offers the same interface in Node.
(globalThis as { WebSocket?: unknown }).WebSocket ??= WsClient;

export interface Received {
  action: string;
  payload: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

type Answer = (payload: Record<string, any>) => Record<string, unknown> | { error: string }; // eslint-disable-line @typescript-eslint/no-explicit-any

export class Csms {
  received: Received[] = [];
  invalid: string[] = []; // calls from the charger that break the schema
  connections = 0;
  closes = 0;
  socket: WebSocket | null = null;
  answers: Record<string, Answer> = {};
  private server!: WebSocketServer;
  private validator!: Validator;
  private waiting = new Map<string, (msg: unknown[]) => void>();
  private nextTx = 100;

  static async start(version: Version): Promise<Csms> {
    const csms = new Csms();
    csms.validator = await Validator.load(version);
    csms.server = new WebSocketServer({
      port: 0,
      handleProtocols: (protocols) => (protocols.has(SUBPROTOCOL[version]) ? SUBPROTOCOL[version] : false),
    });
    csms.server.on("connection", (ws) => {
      csms.connections += 1;
      csms.socket = ws;
      ws.on("close", () => (csms.closes += 1));
      ws.on("message", (data) => csms.receive(ws, String(data)));
    });
    await new Promise((r) => csms.server.once("listening", r));
    return csms;
  }

  get url(): string {
    const { port } = this.server.address() as { port: number };
    return `ws://127.0.0.1:${port}/ocpp`;
  }

  private defaultAnswer(action: string, p: Record<string, any>): Record<string, unknown> { // eslint-disable-line @typescript-eslint/no-explicit-any
    const v16 = this.validator.version === "1.6";
    const time = new Date().toISOString();
    switch (action) {
      case "BootNotification":
        return { status: "Accepted", currentTime: time, interval: 300 };
      case "Heartbeat":
        return { currentTime: time };
      case "Authorize":
        return v16 ? { idTagInfo: { status: "Accepted" } } : { idTokenInfo: { status: "Accepted" } };
      case "StartTransaction":
        return { transactionId: this.nextTx++, idTagInfo: { status: "Accepted" } };
      case "StopTransaction":
        return {};
      case "TransactionEvent":
        return p.idToken ? { idTokenInfo: { status: "Accepted" } } : {};
      default:
        return {};
    }
  }

  private receive(ws: WebSocket, raw: string): void {
    const msg = JSON.parse(raw) as unknown[];
    if (msg[0] !== CALL) {
      this.waiting.get(String(msg[1]))?.(msg);
      return;
    }
    const [, id, action, payload] = msg as [number, string, string, Record<string, unknown>];
    try {
      this.validator.check(CALL, action, payload);
    } catch (e) {
      this.invalid.push(`${action}: ${(e as Error).message}`);
    }
    this.received.push({ action, payload });
    const answer = this.answers[action]?.(payload) ?? this.defaultAnswer(action, payload);
    if ("error" in answer) ws.send(JSON.stringify([CALL_ERROR, id, answer.error, "test", {}]));
    else ws.send(JSON.stringify([CALL_RESULT, id, answer]));
  }

  /** Call the charger; resolves with the raw answer frame. */
  call(action: string, payload: unknown): Promise<unknown[]> {
    const id = `csms-${Math.random().toString(36).slice(2)}`;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.socket!.send(JSON.stringify([CALL, id, action, payload]));
    });
  }

  actions(): string[] {
    return this.received.map((r) => r.action);
  }

  last(action: string, where: (p: Received["payload"]) => boolean = () => true): Received["payload"] | undefined {
    return this.received.filter((r) => r.action === action && where(r.payload)).at(-1)?.payload;
  }

  async close(): Promise<void> {
    for (const ws of this.server.clients) ws.terminate();
    await new Promise((r) => this.server.close(r));
  }
}

/** Wait until `check` holds, polling. */
export async function until(check: () => unknown, what = "condition", seconds = 8): Promise<void> {
  const end = Date.now() + seconds * 1000;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

export { CALL_ERROR, CALL_RESULT };

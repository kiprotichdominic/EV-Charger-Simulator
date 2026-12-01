// The control page: simulator/page.html's script, driving the engine worker instead of the Python HTTP API.
import { connect, type Action, type Outage } from "./api";
import type { ChargerSnapshot, Frame } from "./engine/charger";
import type { Version } from "./engine/schemas";
import { accessState, addressSpace, isBrave, requestAccess, type AccessState, type AddressSpace } from "./local-access";

type Conn = ChargerSnapshot["connectors"][number];
type Described = { title: string; kind: "call" | "result" | "err"; body: unknown };
type LogFrame = Frame & { d: Described };

const api = connect(new Worker(new URL("./worker.ts", import.meta.url), { type: "module" }));

const $ = <T extends HTMLElement = HTMLElement>(s: string, el: ParentNode = document) => el.querySelector(s) as T;
const $$ = <T extends HTMLElement = HTMLElement>(s: string) => [...document.querySelectorAll<T>(s)];
const icon = (id: string) => `<svg class="i" aria-hidden="true"><use href="#i-${id}"/></svg>`;
const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
const store = {
  get<T>(k: string, d: T): T {
    try {
      const v = localStorage.getItem(k);
      return v === null ? d : (JSON.parse(v) as T);
    } catch {
      return d;
    }
  },
  set(k: string, v: unknown) {
    try {
      localStorage.setItem(k, JSON.stringify(v));
    } catch {
      /* private mode or blocked storage: settings are simply not remembered */
    }
  },
};

// --- theme: system, light, dark
const themes = ["system", "light", "dark"];
function applyTheme(t: string) {
  if (t === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
  $("#theme-label").textContent = t[0].toUpperCase() + t.slice(1);
  try {
    localStorage.setItem("sim-theme", t);
  } catch {
    /* not remembered */
  }
}
applyTheme(
  (() => {
    try {
      return localStorage.getItem("sim-theme") || "system";
    } catch {
      return "system";
    }
  })(),
);
$("#theme").addEventListener("click", () => {
  const cur = $("#theme-label").textContent!.toLowerCase();
  applyTheme(themes[(themes.indexOf(cur) + 1) % themes.length]);
});

// --- connect form, remembered between visits
let version: Version = "1.6";
const input = (id: string) => $<HTMLInputElement>("#" + id);
const form = store.get<Record<string, string>>("sim-form", {});
input("url").value = form.url ?? "ws://localhost:8000/ocpp";
input("cpid").value = form.cpid ?? "SIM-001";
for (const k of ["connectors", "power", "interval", "speed"]) if (form[k]) input(k).value = form[k];
setVersion((form.version as Version) ?? "1.6");
function setVersion(v: Version) {
  version = v;
  $$(".seg button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.version === v)));
}
$$(".seg button").forEach((b) => b.addEventListener("click", () => setVersion(b.dataset.version as Version)));

/** Browsers block ws:// from an https page, except to the machine itself. */
function urlProblem(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "That is not a valid URL.";
  }
  if (u.protocol !== "ws:" && u.protocol !== "wss:") return "The backend URL starts with wss:// (or ws:// for localhost).";
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname) || u.hostname.endsWith(".localhost");
  if (u.protocol === "ws:" && location.protocol === "https:" && !loopback) {
    return "Use wss://. This page is served over HTTPS, so the browser blocks unencrypted ws:// except to localhost.";
  }
  return null;
}

/** Under the URL field: say up front that a backend on this machine or the local network needs the user's OK. */
async function updateLocalNote() {
  const note = $("#url-local");
  const url = input("url").value.trim();
  const target = addressSpace(url, location.hostname);
  if (!target) {
    note.hidden = true;
    return;
  }
  const where = target === "loopback" ? "your computer" : "your local network";
  const state = await accessState(target);
  if (url !== input("url").value.trim()) return; // the field changed while we asked
  note.hidden = false;
  note.textContent =
    state === "granted"
      ? `This backend is on ${where}, and this site is allowed to reach it.`
      : state === "denied"
        ? `This backend is on ${where}, and your browser is blocking this site from reaching it. Allow "${isBrave() ? "Localhost access" : "Local network access"}" in Site settings (the icon left of the address bar).`
        : `This backend is on ${where}. When you connect, your browser asks to allow ${isBrave() ? "localhost" : "local network"} access: choose Allow. It asks only once.`;
}
input("url").addEventListener("input", () => void updateLocalNote());
void updateLocalNote();

let toastTimer: ReturnType<typeof setTimeout> | undefined;
function toast(text: string, bad = false) {
  const t = $("#toast");
  t.textContent = text;
  t.className = "toast show" + (bad ? " bad" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = "toast" + (bad ? " bad" : "")), 3200);
}

$("#connect").addEventListener("submit", async (e) => {
  e.preventDefault();
  const msg = $("#connect-msg"),
    btn = $<HTMLButtonElement>("#connect-btn");
  const url = input("url").value.trim(),
    cpid = input("cpid").value.trim();
  const problem = urlProblem(url);
  if (problem) {
    msg.textContent = problem;
    input("url").focus();
    return;
  }
  if (!/^[A-Za-z0-9_.:-]+$/.test(cpid)) {
    msg.textContent = "Use letters, digits, and . _ : - in the charge point ID.";
    input("cpid").focus();
    return;
  }
  msg.textContent = "";
  btn.disabled = true;
  btn.lastChild!.textContent = "Connecting…";
  const values = {
    url,
    cpid,
    version,
    connectors: input("connectors").value,
    power: input("power").value,
    interval: input("interval").value,
    speed: input("speed").value,
  };
  store.set("sim-form", values);
  try {
    // A public page reaching this machine or the local network needs the user's OK; ask before connecting.
    const target = addressSpace(url, location.hostname);
    if (target) {
      btn.lastChild!.textContent = "Waiting for local access…";
      const state = await askLocalAccess(url, target);
      if (state === "cancelled") {
        msg.textContent = "Not connected: your browser blocks this site from reaching a backend on your computer.";
        return;
      }
      access.set(url, state);
      void updateLocalNote();
      btn.lastChild!.textContent = "Connecting…";
    }
    const c = await api("add", {
      url,
      charge_point_id: cpid,
      version,
      connectors: +values.connectors,
      power_w: +values.power,
      meter_interval_s: +values.interval,
      speed: +values.speed,
    });
    showForm(false);
    select(c.charge_point_id);
    await refresh();
  } catch (err) {
    msg.textContent = (err as Error).message;
  } finally {
    btn.disabled = false;
    btn.lastChild!.textContent = "Connect";
  }
});

function showForm(show: boolean) {
  $("#form-panel").hidden = !show && chargers.length > 0;
  if (show) input("cpid").focus();
}
$("#add-another").addEventListener("click", () => {
  $("#form-panel").hidden = false;
  input("cpid").select();
});

// Everything lives in this tab: warn before a reload or close throws running chargers away.
window.addEventListener("beforeunload", (e) => {
  if (chargers.some((c) => c.state !== "disconnected" && c.state !== "failed")) e.preventDefault();
});

// --- state
let chargers: ChargerSnapshot[] = [];
let selected: string | null = null;
let lastFrame = 0;
let frames: LogFrame[] = [];
const names = new Map<string, string>(); // CALL id -> action, to name replies
const open = new Set<number>(); // expanded frame seqs
let filter = "all",
  query = "",
  paused = false;
const typed: Record<string, string> = {}; // "cpid/no" -> card value
let recentCards = store.get<string[]>("sim-cards", ["RFID0001"]);
let confirmRemove = 0; // when Remove was first pressed; a second press within 3 s removes
const access = new Map<string, AccessState>(); // backend URL -> local network permission, for local backends
let asking = false; // a local network permission request is waiting for the user

function siteSettingName() {
  return isBrave() ? "Localhost access" : "Local network access";
}
function blockedText(url: string) {
  return (
    `Your browser is blocking this site from reaching ${new URL(url).host}. Allow it: click the icon left of the ` +
    `address bar, open Site settings, set "${siteSettingName()}" to Allow, then press Reconnect.`
  );
}

/** Get local access the way a user expects: the browser's own prompt, straight away (nothing to click first).
 * Only when the browser already blocks this site, and so will not ask, explain how to unblock it. Resolves with
 * the final state, or "cancelled" when the user closed that explanation. */
async function askLocalAccess(url: string, target: AddressSpace): Promise<AccessState | "cancelled"> {
  let state = await accessState(target);
  if (state === "granted") return state;
  if (state !== "denied") return requestAccess(url, target); // the browser asks (or, without the permission, lets it through)
  const dialog = $<HTMLDialogElement>("#local-dialog");
  const host = esc(new URL(url).host);
  const where = target === "loopback" ? "your computer" : "a device on your local network";
  const site = esc(location.origin);
  const brave = isBrave();
  const setting = brave ? "Localhost access" : "Local network access";
  const settingsUrl = brave ? "brave://settings/content/localhostAccess" : "chrome://settings/content/localNetworkAccess";

  const render = (note = "") => {
    $("#local-title").textContent = "Your browser is blocking local access";
    $("#local-body").innerHTML = `<p>The backend at <b>${host}</b> is on ${where}, and your browser has blocked
         ${site} from reaching it, so it will not ask again and the charger cannot connect. A page cannot change
         this; you can, once:</p>
         <ol>
           <li>Click the icon left of the address bar, open <b>Site settings</b>.</li>
           <li>Set <b>${setting}</b> to <b>Ask</b> or <b>Allow</b>.</li>
           <li>Or open <code>${settingsUrl}</code> and remove this site from the blocked list.</li>
         </ol>
         <p class="risk"><b>What allowing does.</b> Pages on ${site} can connect to services on ${where}, not just
           this backend. The simulator only connects to the URL you enter. You can take it back in Site settings.</p>
         <p class="status" role="status">${esc(note)}</p>`;
    $("#local-actions").innerHTML = `<button class="btn" value="cancel" type="submit">Close</button>
         <button class="btn" value="copy" type="submit">Copy settings link</button>
         <button class="btn primary" value="check" type="submit" autofocus>Check again</button>`;
  };

  const choice = () =>
    new Promise<string>((resolve) => {
      dialog.addEventListener("close", () => resolve(dialog.returnValue || "cancel"), { once: true });
      dialog.returnValue = "";
      if (!dialog.open) dialog.showModal();
    });

  render();
  for (;;) {
    const answer = await choice();
    if (answer === "cancel") return "cancelled";
    if (answer === "copy") {
      try {
        await navigator.clipboard.writeText(settingsUrl);
        render("Copied. Paste it into the address bar.");
      } catch {
        render(`Copy is not available here: type ${settingsUrl} into the address bar.`);
      }
      continue;
    }
    // check again
    state = await accessState(target);
    if (state === "granted") return state;
    if (state !== "denied") return requestAccess(url, target); // set back to Ask: the browser asks now
    render("Still blocked. Change the setting, then press Check again.");
  }
}

/** Why a charger on this machine or the local network cannot connect, and what to do: null if not that case. */
function localAccessBanner(c: ChargerSnapshot): string | null {
  const target = addressSpace(c.url, location.hostname);
  const unreachable = c.error?.startsWith("could not open the connection") || c.error?.startsWith("the handshake took");
  if (!target || c.state === "connected" || c.state === "disconnected" || !unreachable) return null;
  const host = esc(new URL(c.url).host);
  const state = access.get(c.url) ?? "unknown";
  const allow = `<button class="btn" data-op="allow-local" type="button" style="margin-left:8px;height:28px" ${asking ? "disabled" : ""}>${asking ? "Waiting for your answer…" : "Allow access"}</button>`;
  if (state === "denied") return `<div class="banner">${icon("alert")}<span>${esc(blockedText(c.url))}</span></div>`;
  if (state === "prompt") {
    return `<div class="banner warn">${icon("alert")}<span><b>This site needs your permission to reach ${host}.</b> Press Allow access, then choose Allow when the browser asks.${allow}</span></div>`;
  }
  const where = target === "loopback" ? "this computer" : "your local network";
  const granted = state === "granted" ? "Access is allowed, so check that" : `Check that`;
  return `<div class="banner warn">${icon("alert")}<span><b>Cannot reach ${host} on ${where}.</b> ${granted} the backend is running at that address and accepts OCPP ${esc(c.version)}. ${
    state === "granted"
      ? ""
      : `Your browser may also be blocking this site: allow "${siteSettingName()}" in Site settings (the icon left of the address bar), or press Allow access.${allow}`
  }</span></div>`;
}

function select(cpid: string | null) {
  if (selected === cpid) return;
  selected = cpid;
  lastFrame = 0;
  frames = [];
  names.clear();
  open.clear();
  renderLog();
}

// --- charger board
const STATE: Record<string, [string, string]> = {
  connected: ["ok", "Connected"],
  connecting: ["warn", "Connecting"],
  offline: ["warn", "Offline"],
  failed: ["bad", "Not connected"],
  disconnected: ["", "Disconnected"],
};
const OUTAGES: [Outage, string, string][] = [
  ["network_drop", "Network drop", "The link dies; charging continues and messages queue until it is back. No reboot."],
  [
    "power_cut_lost",
    "Power cut, session lost",
    "Charging stops, the charger reboots and has forgotten its sessions. The backend recovers them.",
  ],
  [
    "power_cut_saved",
    "Power cut, session saved",
    "Charging stops; after the reboot the charger ends its saved sessions with PowerLoss.",
  ],
];
let outageSecs = 30;
function ledFor(k: Conn) {
  if (k.transaction != null) return "charging";
  if (k.status === "Faulted") return "fault";
  if (k.plugged || k.id_tag) return "ready";
  return "";
}
function nextStep(k: Conn, present: boolean, online: boolean) {
  if (!present) return "Waiting for the connection.";
  if (k.saved) return "Saved through the power cut. The charger ends it with PowerLoss once it has rebooted.";
  if (!online && k.transaction != null) return "Charging offline. Readings are queued and sent when the charger is back.";
  if (!online) return "Offline. Cards cannot be checked until the charger is back.";
  if (k.transaction != null) return "Charging. Stop from the app, press Stop, or unplug.";
  if (k.plugged && k.id_tag) return "Starting…";
  if (k.plugged) return "Cable in. Tap a card, or start from the app.";
  if (k.id_tag) return "Authorized. Plug in to start charging.";
  return "Plug in, or tap a card first.";
}
function elapsed(iso: string | null) {
  if (!iso) return "–";
  const s = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  const h = Math.floor(s / 3600),
    m = Math.floor((s % 3600) / 60),
    r = s % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(r).padStart(2, "0");
}
const kwh = (wh: number) => (wh / 1000).toFixed(3);

function renderList() {
  $("#list-panel").hidden = chargers.length === 0;
  $("#list").innerHTML = chargers
    .map((c) => {
      const [tone] = STATE[c.state] ?? [""];
      return `<button type="button" data-select="${esc(c.charge_point_id)}" aria-current="${c.charge_point_id === selected}">
      <span class="chip ${tone}" style="padding:0 6px;height:18px" aria-label="${esc(c.state)}"><span class="dot"></span></span>
      <span class="name">${esc(c.charge_point_id)}</span><span class="ver">${esc(c.version)}</span></button>`;
    })
    .join("");
}

function renderBoard() {
  const board = $("#board");
  const c = chargers.find((x) => x.charge_point_id === selected);
  if (!c) {
    board.innerHTML = `<div class="empty">${icon("plug")}<h3>No charger connected</h3>
      <p>Start the backend, then connect a charger on the left.</p>
      <ol><li>The charge point ID must exist in the backend.</li>
      <li>Pick 1.6J, 2.0.1 or 2.1, the same way a real charger would.</li>
      <li>Press Start in the app, then Plug in here.</li></ol></div>`;
    return;
  }
  const online = c.state === "connected";
  const present = ["connected", "offline", "connecting"].includes(c.state);
  let [tone, label] = STATE[c.state] ?? ["", c.state];
  if (c.state === "offline" && c.retry_in_s != null) label += ` · retry in ${Math.ceil(c.retry_in_s)} s`;
  let banner = localAccessBanner(c) ?? "";
  if (banner) {
    // the local network case explains itself
  } else if (c.state === "failed")
    banner = `<div class="banner">${icon("alert")}<span>${esc(c.error ?? "Could not connect.")} It will not retry on its own; fix it and press Reconnect.</span></div>`;
  else if (!online && present && c.offline_reason) {
    const why = c.offline_reason.startsWith("network drop")
      ? "Charging carries on and messages wait to be sent."
      : c.offline_reason.endsWith("lost")
        ? "Running sessions are lost; the backend recovers them after the reboot."
        : c.offline_reason.endsWith("saved")
          ? "Running sessions were saved; they end with PowerLoss after the reboot."
          : "The charger reconnects by itself, backing off from 1 s to 30 s.";
    const queued = c.queued ? ` ${c.queued} message${c.queued === 1 ? "" : "s"} waiting.` : "";
    const detail = c.error && c.offline_reason === "could not reach the backend" ? ` ${esc(c.error)}` : "";
    banner = `<div class="banner warn">${icon(c.offline_reason.startsWith("power") ? "power" : "alert")}<span><b>${esc(c.offline_reason[0].toUpperCase() + c.offline_reason.slice(1))}.</b> ${why}${queued}${detail}</span></div>`;
  } else if (c.queued)
    banner = `<div class="banner info">${icon("refresh")}<span>Sending ${c.queued} queued message${c.queued === 1 ? "" : "s"}…</span></div>`;
  else if (online && c.error) banner = `<div class="banner">${icon("alert")}<span>${esc(c.error)}</span></div>`;
  board.innerHTML = `
    <div class="charger-head">
      <h2>${esc(c.charge_point_id)}</h2>
      <span class="chip">OCPP ${esc(c.version)}</span>
      <span class="chip ${tone}"><span class="dot"></span>${label}</span>
      <span class="endpoint" title="${esc(c.url)}/${esc(c.charge_point_id)}">${esc(c.url)}/${esc(c.charge_point_id)}</span>
      <div class="charger-actions">
        <button class="btn" data-op="reconnect" type="button" title="Close the connection and open a new one. Running sessions carry on.">${icon("refresh")}Reconnect</button>
        ${
          Date.now() - confirmRemove < 3000
            ? `<button class="btn danger" data-op="remove" type="button">${icon("trash")}Remove?</button>`
            : `<button class="btn ghost danger" data-op="remove" type="button" aria-label="Remove ${esc(c.charge_point_id)}">${icon("trash")}</button>`
        }
      </div>
    </div>
    <div class="outage" role="group" aria-label="Simulate an outage">
      <span class="label">Simulate</span>
      <label class="sr" for="outage-secs">Outage length</label>
      <select id="outage-secs" data-outage-secs>${(
        [
          [10, "10 s"],
          [30, "30 s"],
          [120, "2 min"],
          [300, "5 min"],
        ] as const
      )
        .map(([v, t]) => `<option value="${v}" ${v === outageSecs ? "selected" : ""}>${t}</option>`)
        .join("")}</select>
      ${OUTAGES.map(([kind, text, help]) => `<button class="btn" type="button" data-outage="${kind}" title="${help}" ${online ? "" : "disabled"}>${icon(kind === "network_drop" ? "alert" : "power")}${text}</button>`).join("")}
    </div>
    ${banner}
    <div class="connectors">${c.connectors.map((k) => connectorCard(c, k, present, online)).join("")}</div>`;
}

function connectorCard(c: ChargerSnapshot, k: Conn, live: boolean, online: boolean) {
  const key = `${c.charge_point_id}/${k.no}`;
  const charging = k.transaction != null;
  const primary = charging
    ? `<button class="btn primary" data-act="stop" data-no="${k.no}" type="button" ${live ? "" : "disabled"}>${icon("stop")}Stop charging</button>`
    : k.plugged
      ? `<button class="btn" data-act="unplug" data-no="${k.no}" type="button" ${live ? "" : "disabled"}>${icon("plug")}Unplug</button>`
      : `<button class="btn primary" data-act="plug_in" data-no="${k.no}" type="button" ${live ? "" : "disabled"}>${icon("plug")}Plug in</button>`;
  const secondary = charging
    ? `<button class="btn" data-act="unplug" data-no="${k.no}" type="button" ${live ? "" : "disabled"}>Unplug</button>`
    : `<span></span>`;
  return `<article class="conn" aria-label="Connector ${k.no}">
    <div class="conn-top"><span class="led ${ledFor(k)}" aria-hidden="true"></span><strong>Connector ${k.no}</strong><span class="status">${esc(k.status)}</span></div>
    <div class="display" aria-label="Meter">
      <div class="big">${charging && k.session_wh != null ? kwh(k.session_wh) : kwh(k.register_wh)}<small>${charging ? "kWh this session" : "kWh register"}</small></div>
      <div class="row"><span>Power <b>${k.power_w ? (k.power_w / 1000).toFixed(1) + " kW" : "–"}</b></span><span>Time <b data-since="${esc(k.started_at ?? "")}">${elapsed(k.started_at)}</b></span><span>Meter <b>${kwh(k.register_wh)}</b></span></div>
    </div>
    <dl class="facts">
      <dt>Token</dt><dd>${esc(k.id_tag ?? "–")}</dd>
      <dt>Transaction</dt><dd title="${esc(k.transaction ?? "")}">${esc(k.transaction ?? "–")}</dd>
    </dl>
    <p class="next">${k.note && !charging ? `<span style="color:var(--text)">${esc(k.note[0].toUpperCase() + k.note.slice(1))}.</span> ` : ""}${esc(nextStep(k, live, online))}</p>
    <div class="conn-actions">${primary}${secondary}</div>
    <form class="tap" data-tap="${k.no}">
      <label class="sr" for="card-${esc(key)}">Card for connector ${k.no}</label>
      <input id="card-${esc(key)}" placeholder="Card ID, e.g. RFID0001" spellcheck="false" autocomplete="off" data-card="${esc(key)}" value="${esc(typed[key] ?? "")}" ${online ? "" : "disabled"}>
      <button class="btn" type="submit" ${online ? "" : "disabled"} ${online ? "" : 'title="Cards are checked with the backend"'}>${icon("card")}Tap</button>
    </form>
    ${recentCards.length ? `<div class="recent">${recentCards.map((t) => `<button type="button" data-fill="${esc(key)}" data-card-value="${esc(t)}" ${online ? "" : "disabled"}>${esc(t)}</button>`).join("")}</div>` : ""}
  </article>`;
}

// timers tick between polls
setInterval(
  () =>
    $$("[data-since]").forEach((el) => {
      if (el.dataset.since) el.textContent = elapsed(el.dataset.since);
    }),
  1000,
);

$("#list").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>("[data-select]");
  if (!b) return;
  select(b.dataset.select!);
  render();
});
$("#board").addEventListener("input", (e) => {
  const t = e.target as HTMLInputElement;
  if (t.dataset.card) typed[t.dataset.card] = t.value;
});
$("#board").addEventListener("change", (e) => {
  const t = e.target as HTMLSelectElement;
  if (t.dataset.outageSecs !== undefined) outageSecs = +t.value;
});
$("#board").addEventListener("submit", async (e) => {
  const f = (e.target as HTMLElement).closest<HTMLFormElement>("form[data-tap]");
  if (!f) return;
  e.preventDefault();
  const no = +f.dataset.tap!,
    field = f.querySelector("input")!;
  const tag = field.value.trim().toUpperCase();
  if (!tag) {
    toast("Type a card ID first.", true);
    field.focus();
    return;
  }
  await act("tap", no, tag);
});
$("#board").addEventListener("click", async (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button");
  if (!b || b.type === "submit" || !selected) return;
  if (b.dataset.fill) {
    typed[b.dataset.fill] = b.dataset.cardValue!;
    await act("tap", +b.dataset.fill.split("/").pop()!, b.dataset.cardValue!);
    return;
  }
  const cpid = selected;
  try {
    if (b.dataset.op === "reconnect") {
      await api("reconnect", { cpid });
      toast("Reconnecting…");
    } else if (b.dataset.op === "allow-local") {
      const c = chargers.find((x) => x.charge_point_id === cpid);
      const target = c && addressSpace(c.url, location.hostname);
      if (c && target && !asking) {
        asking = true;
        renderBoard();
        const state = await askLocalAccess(c.url, target).finally(() => (asking = false));
        if (state !== "cancelled") access.set(c.url, state);
        if (state === "cancelled" || state === "denied") renderBoard();
        else {
          await api("reconnect", { cpid }); // try now instead of waiting out the backoff
          toast("Reconnecting…");
        }
      }
    } else if (b.dataset.outage) {
      const kind = b.dataset.outage as Outage;
      await api("outage", { cpid, kind, seconds: outageSecs });
      const name = OUTAGES.find(([k]) => k === kind)![1];
      toast(`${name} for ${outageSecs >= 60 ? outageSecs / 60 + " min" : outageSecs + " s"}.`);
    } else if (b.dataset.op === "remove") {
      if (Date.now() - confirmRemove >= 3000) {
        confirmRemove = Date.now();
        renderBoard();
        setTimeout(renderBoard, 3000);
        return;
      }
      confirmRemove = 0;
      await api("remove", { cpid });
      toast(`Removed ${cpid}.`);
      selected = null;
    } else if (b.dataset.act) await act(b.dataset.act as Action, +b.dataset.no!);
  } catch (err) {
    toast((err as Error).message, true);
  }
  refresh();
});

async function act(action: Action, no: number, tag?: string) {
  if (!selected) return;
  try {
    const r = await api("act", { cpid: selected, action, connector: no, ...(tag ? { id_tag: tag } : {}) });
    if (action === "tap" && tag) {
      recentCards = [tag, ...recentCards.filter((t) => t !== tag)].slice(0, 4);
      store.set("sim-cards", recentCards);
      typed[`${selected}/${no}`] = "";
      toast(
        r.result === "Accepted"
          ? `Card ${tag} accepted.`
          : r.result === "Offline"
            ? "Offline: the card cannot be checked."
            : `Card ${tag} refused: ${r.result}.`,
        r.result !== "Accepted",
      );
    }
  } catch (err) {
    toast((err as Error).message, true);
  }
  refresh();
}

// --- message log
function describe(f: Frame): Described {
  let msg: unknown[];
  try {
    msg = JSON.parse(f.raw);
  } catch {
    return { title: "Unreadable frame", kind: "err", body: f.raw };
  }
  const [type, id] = msg as [number, string];
  if (type === 2) {
    names.set(id, msg[2] as string);
    return { title: msg[2] as string, kind: "call", body: msg[3] };
  }
  const action = names.get(id) || "Reply";
  if (type === 3) return { title: action, kind: "result", body: msg[2] };
  return { title: `${action} rejected: ${msg[2]}`, kind: "err", body: { description: msg[3], ...(msg[4] as object) } };
}
function visible(f: LogFrame) {
  if (filter === "calls" && f.d.kind !== "call") return false;
  if (filter === "errors" && f.d.kind !== "err") return false;
  return !query || f.raw.toLowerCase().includes(query);
}
function pretty(raw: string) {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}
function renderLog() {
  const log = $("#log");
  const shown = frames.filter(visible);
  const errors = frames.filter((f) => f.d.kind === "err").length;
  $("#log-count").textContent = frames.length ? `${frames.length} frames${errors ? ` · ${errors} rejected` : ""}` : "";
  if (!selected) {
    log.innerHTML = `<div class="empty">Messages between the charger and the backend appear here.</div>`;
    return;
  }
  if (!shown.length) {
    log.innerHTML = `<div class="empty">${frames.length ? "Nothing matches this filter." : "No messages yet."}</div>`;
    return;
  }
  log.innerHTML = shown
    .slice()
    .reverse()
    .map((f) => {
      const out = f.direction === "out";
      const body = f.d.body;
      const summary = body && typeof body === "object" && Object.keys(body).length ? JSON.stringify(body) : "";
      const isOpen = open.has(f.seq);
      return `<div class="frame ${f.d.kind === "err" ? "err" : ""}">
      <button type="button" data-frame="${f.seq}" aria-expanded="${isOpen}">
        <span class="t">${new Date(f.at).toLocaleTimeString([], { hour12: false })}</span>
        <span class="dir ${out ? "out" : "in"}" title="${out ? "Charger to backend" : "Backend to charger"}">${icon(out ? "out" : "in")}</span>
        <span class="what"><b>${esc(f.d.title)}</b>${f.d.kind === "result" ? '<span class="ok">reply</span> ' : ""}<span class="payload">${esc(summary)}</span></span>
      </button>
      ${isOpen ? `<pre>${esc(pretty(f.raw))}<button class="btn ghost copy" type="button" data-copy="${f.seq}">${icon("copy")}Copy</button></pre>` : ""}
    </div>`;
    })
    .join("");
}
$("#log").addEventListener("click", async (e) => {
  const target = e.target as HTMLElement;
  const c = target.closest<HTMLElement>("[data-copy]");
  if (c) {
    const f = frames.find((x) => x.seq === +c.dataset.copy!);
    try {
      await navigator.clipboard.writeText(f!.raw);
      toast("Frame copied.");
    } catch {
      toast("Copy is not available here.", true);
    }
    return;
  }
  const b = target.closest<HTMLElement>("[data-frame]");
  if (!b) return;
  const seq = +b.dataset.frame!;
  if (open.has(seq)) open.delete(seq);
  else open.add(seq);
  renderLog();
});
$$(".filters button").forEach((b) =>
  b.addEventListener("click", () => {
    filter = b.dataset.filter!;
    $$(".filters button").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    renderLog();
  }),
);
$("#search").addEventListener("input", (e) => {
  query = (e.target as HTMLInputElement).value.trim().toLowerCase();
  renderLog();
});
$("#pause").addEventListener("click", () => {
  paused = !paused;
  $("#pause").setAttribute("aria-pressed", String(paused));
  $("#pause").innerHTML = paused ? `${icon("play")}<span>Resume</span>` : `${icon("pause")}<span>Pause</span>`;
  if (!paused) renderLog();
});
$("#clear").addEventListener("click", () => {
  frames = [];
  open.clear();
  renderLog();
});

// --- polling the worker, as the Python page polls its API
function render() {
  renderList();
  const editing = (document.activeElement as HTMLElement | null)?.closest?.(
    "#board form, #board .recent, #board .outage select",
  );
  if (!editing) renderBoard();
}
async function refresh() {
  try {
    chargers = await api("list", {});
    // Keep the local network permission current (the user may change it in Site settings at any time).
    for (const url of new Set(chargers.map((c) => c.url))) {
      const target = addressSpace(url, location.hostname);
      if (target) access.set(url, await accessState(target));
    }
    if (chargers.length && !chargers.some((c) => c.charge_point_id === selected)) select(chargers[0].charge_point_id);
    if (!chargers.length) {
      select(null);
      $("#form-panel").hidden = false;
    }
    render();
    if (selected) {
      const fresh = await api("frames", { cpid: selected, after: lastFrame });
      for (const f of fresh) {
        frames.push({ ...f, d: describe(f) });
        lastFrame = Math.max(lastFrame, f.seq);
      }
      if (frames.length > 1000) frames = frames.slice(-1000);
      if (fresh.length && !paused) renderLog();
    }
  } catch (e) {
    console.warn("refresh failed", e);
  }
}
renderBoard();
renderLog();
refresh();
setInterval(refresh, 1000);

// Local Network Access: a public site (like the GitHub Pages copy of this simulator) may only reach the user's
// own machine (localhost) or local network after the user allows it. Chrome asks with a permission prompt, Brave
// with its "Localhost access" permission. A worker cannot trigger the first prompt, and the engine's WebSocket
// lives in a worker, so the page asks first, from the main thread; once the site is allowed, the worker's
// connection goes through too. https://developer.chrome.com/blog/local-network-access

export type AddressSpace = "loopback" | "local";
/** granted / denied / prompt as the browser reports them; unknown when it cannot say (other browsers, Brave). */
export type AccessState = "granted" | "denied" | "prompt" | "unknown";

function space(hostname: string): AddressSpace | "public" {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127\./.test(h)) return "loopback";
  if (
    h.endsWith(".local") ||
    /^10\./.test(h) ||
    /^192\.168\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
    /^169\.254\./.test(h) ||
    /^f[cd][0-9a-f]{2}:/.test(h) || // IPv6 unique local
    /^fe[89ab][0-9a-f]:/.test(h) // IPv6 link local
  ) {
    return "local";
  }
  return "public";
}

/** The permission a page on `pageHost` needs to open `url`, or null when it needs none. */
export function addressSpace(url: string, pageHost: string): AddressSpace | null {
  let target: string;
  try {
    target = new URL(url).hostname;
  } catch {
    return null;
  }
  const to = space(target);
  if (to === "public") return null;
  const from = space(pageHost);
  // Only a step towards the user's machine needs asking: public → local/loopback, or local → loopback.
  if (from === "loopback" || from === to) return null;
  return to;
}

export const isBrave = (): boolean => "brave" in navigator;

const PERMISSIONS: Record<AddressSpace, string[]> = {
  loopback: ["loopback-network", "local-network-access"],
  local: ["local-network", "local-network-access"],
};

/** What the browser says about this site's permission, without asking the user. */
export async function accessState(target: AddressSpace): Promise<AccessState> {
  for (const name of PERMISSIONS[target]) {
    try {
      const status = await navigator.permissions.query({ name: name as PermissionName });
      return status.state;
    } catch {
      // this browser does not know the permission name; try the next
    }
  }
  return "unknown";
}

/** Ask for access: a request to the backend's host that declares where it is going, which makes Chrome show its
 * prompt (and Brave its localhost one). Resolves once the user has answered or the request settled. */
export async function requestAccess(url: string, target: AddressSpace, timeoutS = 60): Promise<AccessState> {
  const u = new URL(url);
  u.protocol = u.protocol === "wss:" ? "https:" : "http:";
  u.pathname = "/";
  u.search = u.hash = "";
  const init = { mode: "no-cors", cache: "no-store", targetAddressSpace: target } as RequestInit;
  const timer = new Promise((resolve) => setTimeout(resolve, timeoutS * 1000));
  // Any answer, even an error page, means the browser let the request through. A failure can mean "denied" or
  // simply "nothing is listening", so the permission state decides.
  await Promise.race([fetch(u, init).catch(() => undefined), timer]);
  return accessState(target);
}

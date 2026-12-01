// Small async building blocks standing in for what asyncio gives the Python engine: events, sleeps, and task
// cancellation (JavaScript cannot cancel a promise, so long-running work checks a Scope instead).

export const now = (): string => new Date().toISOString(); // 2026-01-01T00:00:00.000Z, as the Python engine sends

/** Monotonic seconds, like asyncio's loop.time(). */
export const clock = (): number => performance.now() / 1000;

/** The action needs the backend and there is no connection, or the connection died mid-call. */
export class Offline extends Error {
  override name = "Offline";
}

/** No answer within the response timeout. */
export class Timeout extends Error {
  override name = "TimeoutError";
}

/** The work was cancelled: a power cut, or the charger was removed. Never reported. */
export class Cancelled extends Error {
  override name = "Cancelled";
}

/** Failures that only mean the link went away: the supervisor reports those and reconnects. */
export const isLinkError = (e: unknown): boolean => e instanceof Offline || e instanceof Timeout || e instanceof Cancelled;

/** asyncio.Event: set once, awaited by many, cleared to wait again. */
export class Flag {
  private _set = false;
  private waiters: (() => void)[] = [];

  get isSet(): boolean {
    return this._set;
  }

  set(): void {
    if (this._set) return;
    this._set = true;
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w();
  }

  clear(): void {
    this._set = false;
  }

  /** Resolves true once set, or false after `seconds` (when given). Rejects with Cancelled if the scope ends. */
  wait(seconds?: number, scope?: Scope): Promise<boolean> {
    if (this._set) return Promise.resolve(true);
    if (scope?.cancelled) return Promise.reject(new Cancelled());
    return new Promise<boolean>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (value: boolean) => {
        clearTimeout(timer);
        this.waiters = this.waiters.filter((w) => w !== onSet);
        off?.();
        resolve(value);
      };
      const onSet = () => done(true);
      this.waiters.push(onSet);
      if (seconds !== undefined) timer = setTimeout(() => done(false), Math.max(0, seconds * 1000));
      const off = scope?.onCancel(() => {
        clearTimeout(timer);
        this.waiters = this.waiters.filter((w) => w !== onSet);
        reject(new Cancelled());
      });
    });
  }
}

/** A group of tasks that can be cancelled together, like the Python engine's task sets. */
export class Scope {
  private _cancelled = false;
  private listeners = new Set<() => void>();

  get cancelled(): boolean {
    return this._cancelled;
  }

  cancel(): void {
    if (this._cancelled) return;
    this._cancelled = true;
    for (const l of [...this.listeners]) l();
    this.listeners.clear();
  }

  /** Throws Cancelled once the scope has ended: call after every await in cancellable work. */
  check(): void {
    if (this._cancelled) throw new Cancelled();
  }

  onCancel(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

export function sleep(seconds: number, scope?: Scope): Promise<void> {
  return new Flag().wait(seconds, scope).then(() => undefined);
}

export function describe(e: unknown): string {
  if (e instanceof Error) return `${e.name}: ${e.message}`;
  return String(e);
}

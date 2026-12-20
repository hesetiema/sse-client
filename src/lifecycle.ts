import type { SuspendReason } from "./state.js";

export interface LifecycleSettings {
  pauseWhenHidden: boolean;
  /** Whether a resume point needs flushing when the page goes away. */
  persists: boolean;
  /** Current suspension, read when a wake-up event arrives. */
  suspended: () => SuspendReason | null;
  suspend: (reason: SuspendReason) => void;
  resume: () => void;
  flush: () => void;
}

/**
 * Browser signals that park and wake a connection: offline/online, page
 * visibility and `pagehide`. Every access is guarded so the same code runs in
 * Node, workers and tests without a DOM.
 */
export class Lifecycle {
  private bound = false;
  private onOffline?: () => void;
  private onOnline?: () => void;
  private onPageHide?: () => void;
  private onVisibilityChange?: () => void;

  constructor(private readonly settings: LifecycleSettings) {}

  /** Whether the page is hidden and the client was asked to pause for that. */
  get hidden(): boolean {
    return this.settings.pauseWhenHidden && typeof document !== "undefined" && document.hidden;
  }

  bind(): void {
    if (this.bound) {
      return;
    }
    this.bound = true;
    const s = this.settings;

    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      // Network state is always observed: no reconnects while offline, an immediate one when back.
      this.onOffline = () => s.suspend("offline");
      this.onOnline = () => {
        if (s.suspended() === "offline") {
          s.resume();
        }
      };
      window.addEventListener("offline", this.onOffline);
      window.addEventListener("online", this.onOnline);

      if (s.persists) {
        // `pagehide` also fires on entering the back/forward cache: the last moment
        // a synchronous storage write is guaranteed to complete.
        this.onPageHide = () => s.flush();
        window.addEventListener("pagehide", this.onPageHide);
      }
    }

    if (
      s.pauseWhenHidden &&
      typeof document !== "undefined" &&
      typeof document.addEventListener === "function"
    ) {
      this.onVisibilityChange = () => {
        if (document.hidden) {
          s.suspend("hidden");
        } else if (s.suspended() === "hidden") {
          s.resume();
        }
      };
      document.addEventListener("visibilitychange", this.onVisibilityChange);
    }
  }

  unbind(): void {
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      if (this.onOffline) window.removeEventListener("offline", this.onOffline);
      if (this.onOnline) window.removeEventListener("online", this.onOnline);
      if (this.onPageHide) window.removeEventListener("pagehide", this.onPageHide);
    }
    if (this.onVisibilityChange && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onVisibilityChange);
    }
    this.onOffline = undefined;
    this.onOnline = undefined;
    this.onPageHide = undefined;
    this.onVisibilityChange = undefined;
    this.bound = false;
  }
}

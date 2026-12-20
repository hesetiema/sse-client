export interface WatchdogSettings {
  /** Silence, in ms, after which `onIdle` fires; `0` disables the idle timer. */
  idleTimeout: number;
  /** Time, in ms, an open connection lives before `onRotate` fires; `0` disables it. */
  rotateInterval: number;
  /** No bytes arrived for `idleTimeout`: the connection is a zombie. */
  onIdle: () => void;
  /** The connection reached its scheduled age. */
  onRotate: () => void;
}

/**
 * The two timers that police an open connection. Both are one-shot and re-armed
 * by their owner: idle on every chunk (so it measures silence), rotate once per
 * connection (so it measures age). Arming an already armed timer restarts it.
 */
export class Watchdog {
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private rotateTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly settings: WatchdogSettings) {}

  armIdle(): void {
    if (!this.settings.idleTimeout) {
      return;
    }
    this.clearIdle();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.settings.onIdle();
    }, this.settings.idleTimeout);
  }

  armRotate(): void {
    if (!this.settings.rotateInterval) {
      return;
    }
    this.clearRotate();
    this.rotateTimer = setTimeout(() => {
      this.rotateTimer = null;
      this.settings.onRotate();
    }, this.settings.rotateInterval);
  }

  clearIdle(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  clearRotate(): void {
    if (this.rotateTimer) {
      clearTimeout(this.rotateTimer);
      this.rotateTimer = null;
    }
  }

  clear(): void {
    this.clearIdle();
    this.clearRotate();
  }
}

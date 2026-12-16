/** Simulated time: real time by default, or paused, or sped up. */
export class SimClock {
  private anchorSim = Date.now();
  private anchorReal = performance.now();
  private _rate = 1;
  private _paused = false;
  private listeners = new Set<() => void>();

  now(): number {
    if (this._paused) return this.anchorSim;
    return this.anchorSim + (performance.now() - this.anchorReal) * this._rate;
  }

  get rate(): number {
    return this._rate;
  }

  get paused(): boolean {
    return this._paused;
  }

  /** True when showing the present moment at normal speed. */
  get live(): boolean {
    return !this._paused && this._rate === 1 && Math.abs(this.now() - Date.now()) < 2000;
  }

  private reanchor(): void {
    this.anchorSim = this.now();
    this.anchorReal = performance.now();
  }

  setRate(rate: number): void {
    this.reanchor();
    this._rate = rate;
    this._paused = false;
    this.emit();
  }

  togglePause(): void {
    this.reanchor();
    this._paused = !this._paused;
    this.emit();
  }

  /** Jump back to the present at normal speed. */
  goLive(): void {
    this.anchorSim = Date.now();
    this.anchorReal = performance.now();
    this._rate = 1;
    this._paused = false;
    this.emit();
  }

  onChange(fn: () => void): void {
    this.listeners.add(fn);
  }

  private emit(): void {
    this.listeners.forEach((fn) => fn());
  }
}

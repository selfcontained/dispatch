export * from "../../src/transport/websocket.js";
import type { Clock } from "../../src/transport/websocket.js";
export class ManualClock implements Clock {
  now = 0;
  private timers = new Map<object, { at: number; run: () => void }>();
  after(ms: number, run: () => void) {
    const id = {};
    this.timers.set(id, { at: this.now + ms, run });
    return () => {
      this.timers.delete(id);
    };
  }
  advance(ms: number) {
    this.now += ms;
    for (const [id, timer] of [...this.timers])
      if (timer.at <= this.now) {
        this.timers.delete(id);
        timer.run();
      }
  }
  get pending() {
    return this.timers.size;
  }
}

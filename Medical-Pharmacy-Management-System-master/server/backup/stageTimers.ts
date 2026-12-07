/**
 * Phase 9A.4 (M1): the backup worker's timeouts, aware of the stage the worker reports.
 *
 * - The overall timeout (60 minutes by default) runs from start to finish and is never paused.
 * - The idle timeout (120 seconds by default) fires when the worker sends no message for that long, EXCEPT while the
 *   worker is in a blocking stage ('snapshot', 'inspect'): those run as one native SQLite call (the one-step copy,
 *   integrity_check, row counts) during which the worker thread cannot send anything. Entering a blocking stage
 *   pauses the idle timer; the next message that reports any other stage re-arms it.
 * - The worker announces every stage with a progress message before starting it (stage-start messages are never
 *   throttled), so stage transitions are explicit; a worker stuck in a blocking stage is stopped by the overall
 *   timeout.
 * The clock is injectable for deterministic tests.
 */
export const BLOCKING_STAGES: ReadonlySet<string> = new Set(['snapshot', 'inspect']);

export type TimeoutKind = 'overall' | 'idle';

export interface TimerClock {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
const realClock: TimerClock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

export class StageTimers {
  private overall: unknown = null;
  private idle: unknown = null;
  private paused = false;
  private stopped = false;
  private currentStage: string | null = null;
  private readonly clock: TimerClock;

  constructor(private readonly o: { overallMs: number; idleMs: number; onTimeout: (kind: TimeoutKind) => void; clock?: TimerClock }) {
    for (const ms of [o.overallMs, o.idleMs]) if (!Number.isSafeInteger(ms) || ms <= 0) throw new TypeError('timeouts must be positive integers');
    this.clock = o.clock ?? realClock;
  }

  /** start both timers (the worker has not reported a stage yet: the idle timer runs) */
  start(): void {
    if (this.stopped || this.overall !== null) return;
    this.overall = this.clock.setTimeout(() => this.fire('overall'), this.o.overallMs);
    this.armIdle();
  }

  /**
   * A valid message arrived from the worker. `stage` is the stage it reports (progress messages), or undefined for
   * other messages. A blocking stage pauses the idle timer; any other stage (or none) re-arms it.
   */
  onMessage(stage?: string): void {
    if (this.stopped) return;
    if (stage !== undefined) this.currentStage = stage;
    if (stage !== undefined && BLOCKING_STAGES.has(stage)) {
      this.clearIdle();
      this.paused = true;
      return;
    }
    if (this.paused && stage === undefined) return; // a stage-less message does not leave a blocking stage
    this.paused = false;
    this.armIdle();
  }

  /** stop both timers for good (the job settled) */
  stop(): void {
    this.stopped = true;
    if (this.overall !== null) this.clock.clearTimeout(this.overall);
    this.overall = null;
    this.clearIdle();
  }

  get idlePaused(): boolean { return this.paused; }
  get stage(): string | null { return this.currentStage; }
  get active(): boolean { return !this.stopped && this.overall !== null; }

  private armIdle(): void {
    this.clearIdle();
    this.idle = this.clock.setTimeout(() => this.fire('idle'), this.o.idleMs);
  }
  private clearIdle(): void {
    if (this.idle !== null) this.clock.clearTimeout(this.idle);
    this.idle = null;
  }
  private fire(kind: TimeoutKind): void {
    if (this.stopped) return;
    this.stop();
    this.o.onTimeout(kind);
  }
}

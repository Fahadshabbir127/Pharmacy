/**
 * Phase 9A.4 (M1): stage-aware worker timeouts (server/backup/stageTimers.ts), with fake timers:
 * the idle timeout pauses during the blocking 'snapshot' and 'inspect' stages and resumes afterwards; the overall
 * timeout is never paused. No real waiting.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { BLOCKING_STAGES, StageTimers, type TimeoutKind } from '../../server/backup/stageTimers';

const OVERALL = 60 * 60 * 1000;
const IDLE = 120 * 1000;
let fired: TimeoutKind[];
const make = () => { fired = []; const t = new StageTimers({ overallMs: OVERALL, idleMs: IDLE, onTimeout: (k) => fired.push(k) }); t.start(); return t; };

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('StageTimers', () => {
  it('only snapshot and inspect are blocking stages', () => {
    expect([...BLOCKING_STAGES].sort()).toEqual(['inspect', 'snapshot']);
  });

  it('normal stages keep the 120 s idle timeout: no message for 120 s -> idle', () => {
    const t = make();
    vi.advanceTimersByTime(IDLE - 1);
    expect(fired).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(fired).toEqual(['idle']);
    expect(t.active).toBe(false);
  });

  it('progress messages in normal stages keep the job alive past 120 s', () => {
    const t = make();
    for (let i = 0; i < 10; i++) { vi.advanceTimersByTime(IDLE - 1000); t.onMessage('encrypt'); }
    expect(fired).toEqual([]);
    vi.advanceTimersByTime(IDLE);
    expect(fired).toEqual(['idle']);
  });

  it('entering snapshot pauses the idle timer: a long blocking snapshot is not stopped', () => {
    const t = make();
    t.onMessage('snapshot');
    expect(t.idlePaused).toBe(true);
    vi.advanceTimersByTime(30 * 60 * 1000); // 30 minutes without any message
    expect(fired).toEqual([]);
    expect(t.stage).toBe('snapshot');
  });

  it('leaving snapshot (into inspect, still paused) and then into encrypt resumes the 120 s idle timer', () => {
    const t = make();
    t.onMessage('snapshot');
    vi.advanceTimersByTime(10 * 60 * 1000);
    t.onMessage('inspect');
    expect(t.idlePaused).toBe(true);
    vi.advanceTimersByTime(10 * 60 * 1000);
    expect(fired).toEqual([]);
    t.onMessage('encrypt');
    expect(t.idlePaused).toBe(false);
    vi.advanceTimersByTime(IDLE - 1);
    expect(fired).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(fired).toEqual(['idle']);
  });

  it('entering and leaving inspection on its own pauses and resumes', () => {
    const t = make();
    t.onMessage('inspect');
    vi.advanceTimersByTime(5 * IDLE);
    expect(fired).toEqual([]);
    t.onMessage('verify');
    vi.advanceTimersByTime(IDLE);
    expect(fired).toEqual(['idle']);
  });

  it('a stage-less message (e.g. a result) does not leave a blocking stage', () => {
    const t = make();
    t.onMessage('snapshot');
    t.onMessage(undefined);
    expect(t.idlePaused).toBe(true);
    vi.advanceTimersByTime(5 * IDLE);
    expect(fired).toEqual([]);
  });

  it('the overall 60-minute timeout stays active while the idle timer is paused: a worker stuck in snapshot is stopped', () => {
    const t = make();
    t.onMessage('snapshot');
    vi.advanceTimersByTime(OVERALL - 1);
    expect(fired).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(fired).toEqual(['overall']);
    expect(t.active).toBe(false);
  });

  it('the overall timeout also stops a job that keeps sending progress forever', () => {
    const t = make();
    for (let elapsed = 0; elapsed < OVERALL; elapsed += 60_000) { t.onMessage('encrypt'); vi.advanceTimersByTime(60_000); }
    expect(fired).toEqual(['overall']);
  });

  it('stop() during a paused stage (cancellation or worker failure) clears both timers: nothing fires later', () => {
    const t = make();
    t.onMessage('snapshot');
    t.stop();
    vi.advanceTimersByTime(2 * OVERALL);
    expect(fired).toEqual([]);
    t.onMessage('encrypt'); // late messages after stop are ignored
    vi.advanceTimersByTime(2 * IDLE);
    expect(fired).toEqual([]);
  });

  it('fires at most once', () => {
    const t = make();
    vi.advanceTimersByTime(IDLE);
    vi.advanceTimersByTime(OVERALL);
    t.onMessage('encrypt');
    vi.advanceTimersByTime(OVERALL);
    expect(fired).toEqual(['idle']);
  });

  it('rejects invalid timeouts', () => {
    for (const bad of [0, -1, 1.5, NaN]) {
      expect(() => new StageTimers({ overallMs: bad, idleMs: IDLE, onTimeout: () => undefined })).toThrow(TypeError);
      expect(() => new StageTimers({ overallMs: OVERALL, idleMs: bad, onTimeout: () => undefined })).toThrow(TypeError);
    }
  });
});

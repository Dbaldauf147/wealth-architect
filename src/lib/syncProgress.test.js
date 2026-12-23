import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  startSync, stepSync, finishSync, getSyncProgress, MIN_VISIBLE_MS, DONE_VISIBLE_MS,
} from './syncProgress';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.runAllTimers(); vi.useRealTimers(); });

describe('sync progress', () => {
  it('counts steps, then shows done, then clears', () => {
    startSync(3);
    stepSync();
    expect(getSyncProgress()).toMatchObject({ phase: 'busy', done: 1, total: 3 });
    stepSync(); stepSync();
    finishSync();
    vi.advanceTimersByTime(MIN_VISIBLE_MS);
    expect(getSyncProgress().phase).toBe('done');
    vi.advanceTimersByTime(DONE_VISIBLE_MS);
    expect(getSyncProgress().phase).toBe('idle');
  });

  it('keeps an instant sync visible for the minimum time', () => {
    startSync(1);
    finishSync();
    vi.advanceTimersByTime(MIN_VISIBLE_MS - 1);
    expect(getSyncProgress().phase).toBe('busy');
  });

  it('holds a failure until the next attempt', () => {
    startSync(3);
    finishSync('Sheets API error: 500');
    vi.advanceTimersByTime(60_000);
    expect(getSyncProgress()).toMatchObject({ phase: 'error', error: 'Sheets API error: 500' });
    startSync(3);
    expect(getSyncProgress()).toMatchObject({ phase: 'busy', done: 0, error: null });
  });

  it('is not ended by the timer of a sync that was superseded', () => {
    startSync(3);
    finishSync();
    startSync(3);
    vi.advanceTimersByTime(60_000);
    expect(getSyncProgress().phase).toBe('busy');
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { silentLogger } from '../common/logger.js';
import { watchIdleStop } from './idle-stop.js';

describe('the idle stop of a sandbox machine', () => {
  const minute = 60_000;

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('powers the machine off once it went the minutes without a call nor a connection', () => {
    const powerOff = vi.fn();
    const watch = watchIdleStop({ logger: silentLogger, powerOff });
    watch.configure(20);

    vi.advanceTimersByTime(20 * minute - 1);
    expect(powerOff).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(powerOff).toHaveBeenCalledOnce();
  });

  it('counts from the end of the last use, however long the calls and connections lasted', () => {
    const powerOff = vi.fn();
    const watch = watchIdleStop({ logger: silentLogger, powerOff });
    watch.configure(20);
    const call = watch.begin();
    const connection = watch.begin();

    vi.advanceTimersByTime(60 * minute);
    call();
    vi.advanceTimersByTime(60 * minute);
    expect(powerOff).not.toHaveBeenCalled();
    connection();
    // Ended twice, the same use counts once.
    connection();
    vi.advanceTimersByTime(20 * minute - 1);
    expect(powerOff).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(powerOff).toHaveBeenCalledOnce();
  });

  it('never powers it off without minutes, nor once stopped', () => {
    const powerOff = vi.fn();
    const unset = watchIdleStop({ logger: silentLogger, powerOff });
    unset.configure(undefined);
    const stopped = watchIdleStop({ logger: silentLogger, powerOff });
    stopped.configure(20);
    stopped.stop();
    stopped.begin()();

    vi.advanceTimersByTime(24 * 60 * minute);
    expect(powerOff).not.toHaveBeenCalled();
  });

  it('counts new minutes from their configuration', () => {
    const powerOff = vi.fn();
    const watch = watchIdleStop({ logger: silentLogger, powerOff });
    watch.configure(20);
    vi.advanceTimersByTime(15 * minute);
    watch.configure(10);

    vi.advanceTimersByTime(10 * minute - 1);
    expect(powerOff).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(powerOff).toHaveBeenCalledOnce();
  });
});

import type { Logger } from '../common/logger.js';

import { systemPowerOff } from './idle-power-off.js';

/** What the agent powers its machine off with once nobody uses it. */
export interface IdleStopSettings {
  logger: Logger;
  /** Powers the machine off: `systemctl poweroff` without it. Tests only. */
  powerOff?: () => void;
  /** How long a minute of `idleStopMinutes` lasts, in milliseconds: 60 000 without it. Tests only. */
  minuteMs?: number;
}

/** The watch of a machine's use, see {@link watchIdleStop}. */
export interface IdleStop {
  /** Takes the minutes the service gave, `idleStopMinutes`: none ends the watch. */
  configure(minutes: number | undefined): void;
  /** A call, or a connection to a port, begins: the machine is in use until what it returns is called. */
  begin(): () => void;
  /** Ends the watch: the agent is closing. */
  stop(): void;
}

/**
 * Powers the machine off once it went the configured minutes without a call of the service in
 * flight nor a connection to one of its ports open: the application that ran the sandbox went away
 * without stopping it, a crash or a server stopped for good, and the machine would run until
 * Compute Engine stops it. A command still running does not keep it on: its caller is gone. The
 * disk is kept, and a resume starts the machine again.
 */
export function watchIdleStop({
  logger,
  powerOff = () => systemPowerOff(logger),
  minuteMs = 60_000,
}: IdleStopSettings): IdleStop {
  let minutes: number | undefined;
  let inUse = 0;
  let timer: NodeJS.Timeout | undefined;
  const clear = (): void => {
    clearTimeout(timer);
    timer = undefined;
  };
  const arm = (): void => {
    clear();
    if (minutes === undefined || inUse > 0) return;
    const after = minutes;
    timer = setTimeout(() => {
      timer = undefined;
      logger.info(`No call nor connection for ${after} min: powering the machine off`);
      powerOff();
    }, after * minuteMs);
    timer.unref();
  };
  return {
    configure: (given) => {
      minutes = given;
      arm();
    },
    begin: () => {
      inUse += 1;
      clear();
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        inUse -= 1;
        if (inUse === 0) arm();
      };
    },
    stop: () => {
      minutes = undefined;
      clear();
    },
  };
}

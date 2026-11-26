export interface Clock {
  now(): Date;
}

export const systemClock: Clock = {
  now: () => new Date(),
};

/** Injectable clock: freeze turn time once (brief §9 groundwork). */
export function fixedClock(instant: Date): Clock {
  return { now: () => new Date(instant.getTime()) };
}

export function isValidIanaTimeZone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

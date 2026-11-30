const STEP_CHARS = 10_000;
const TIMEOUT_STEP_MS = 30_000;
const JOB_STEP_MS = 120_000;

/** Model budget grows with prompt size; a fixed 180s was too short for 40-minute videos. */
export function modelTimeoutMs(baseMs: number, promptChars: number): number {
  const steps = Math.max(0, Math.ceil((promptChars - STEP_CHARS) / STEP_CHARS));
  return Math.min(baseMs + steps * TIMEOUT_STEP_MS, baseMs * 3);
}

/** Whole-job hard limit grows with transcript size so later stages keep enough room. */
export function jobLimitMs(baseMs: number, transcriptChars: number): number {
  const steps = Math.max(0, Math.ceil((transcriptChars - STEP_CHARS) / STEP_CHARS));
  return Math.min(baseMs + steps * JOB_STEP_MS, baseMs * 2.5);
}

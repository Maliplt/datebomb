export interface Culprit {
  file: string;
  line: number;
  /** The literal as written, or the start of a JWT, or a certificate subject. */
  text: string;
  kind: 'date' | 'year' | 'epoch seconds' | 'epoch milliseconds' | 'JWT exp' | 'certificate notAfter';
  code: string;
  date: string;
  /** False for guesses such as "30 days before". */
  sure: boolean;
  why?: string;
}

export interface Bomb {
  file: string | null;
  test: string;
  message: string;
  line: number | null;
  /** First failing day, YYYY-MM-DD in the local time zone. Null when --max-runs ended the search. */
  date: string | null;
  inDays: number;
  /** Only when `date` is null: the last day that passed and the first that failed. */
  after?: string;
  before?: string;
  /** It goes off on `date`, but later in the day than now. */
  late?: true;
  /** Only with `hour`. ISO timestamps. */
  hour?: { after: string; before: string };
  culprit: Culprit | null;
}

export interface SomeDays {
  file: string | null;
  test: string;
  message: string;
  line: number | null;
  /** For example "on weekends". Null when no simple rule fits every run. */
  pattern: string | null;
  failedOn: string[];
  passedOn: string[];
}

export interface Result {
  command: string;
  cwd: string;
  now: number;
  timezone: string;
  clock: { seen: { runtime: 'node' | 'python'; programs: string[] }[]; processes: number; via: 'preload' | 'libfaketime'; verified: boolean };
  until: string;
  runs: number;
  horizons: { day: number; date: string; ok: boolean; failed: number }[];
  bombs: Bomb[];
  someDays: SomeDays[];
  /** Fail as soon as the clock moves by minutes: not about a date. */
  skewed: { file: string | null; test: string; message: string }[];
  flaky: string[];
  /** Certificate files that expire in the period. OpenSSL uses the real clock. */
  certificates: { file: string; date: string; inDays: number }[];
  complete: boolean;
}

export interface Options {
  cwd?: string;
  days?: number[];
  /** Timestamps in milliseconds. */
  until?: number | null;
  from?: number | null;
  hour?: boolean;
  jobs?: number;
  timeoutMs?: number;
  maxRuns?: number;
  /** Path of the libfaketime library. */
  faketime?: string | null;
  onEvent?: (event: { type: 'start' | 'end'; kind: 'control' | 'horizon' | 'search' | 'check' | 'again'; ms: number; day: number }) => void;
}

/** `code`: "red" (tests fail today), "clock" (they fail only with datebomb's clock in place), "blind" (clock never seen) or "missing" (command not found). */
export class DatebombError extends Error {
  code: 'red' | 'clock' | 'blind' | 'missing';
  details: string[];
}

/** One element is a shell line, several are a program and its arguments. */
export function scan(command: string[], options?: Options): Promise<Result>;
export function findDates(text: string): { ms: number; end: number; text: string; line: number; kind: Culprit['kind'] }[];
export function parseFailures(output: string, cwd?: string): { id: string; file: string | null; name: string; message: string; line: number | null }[];
export const DEFAULT_DAYS: number[];

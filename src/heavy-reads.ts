// Names the message or management call that read far more rows than any
// one is meant to (limits.ts MAX_FILTER_ROWS_READ), so a day's rows-read
// allowance cannot vanish without the log saying what spent it. From
// 2026-12-19 it did: gone within minutes of each reset, four days running.
//
// The log is sampled (wrangler.jsonc head_sampling_rate, 1 invocation in
// 10), so each finding is logged again by the next HEAVY_READ_REPEATS
// messages rather than once. In memory only: hibernation drops what is left.
//
// Shapes only: kinds, counts and limits. Never ids, pubkeys, tag values or
// content, which would put who talks to whom in the log.
const HEAVY_READ_REPEATS = 20;
const MAX_PENDING = 10;

const pending: { line: string; left: number }[] = [];

export function noteHeavyRead(details: Record<string, unknown>): void {
  if (pending.length >= MAX_PENDING) return;
  pending.push({ line: JSON.stringify({ heavyRead: details }), left: HEAVY_READ_REPEATS });
}

// Called once per message: logs the oldest finding, until it has had its turns.
export function logPendingHeavyRead(): void {
  const first = pending[0];
  if (first === undefined) return;
  console.log(first.line);
  first.left -= 1;
  if (first.left <= 0) pending.shift();
}

export function frameShape(message: string | ArrayBuffer): unknown {
  if (typeof message !== "string") return "binary";
  let frame: unknown;
  try {
    frame = JSON.parse(message);
  } catch {
    return "not JSON";
  }
  if (!Array.isArray(frame)) return "not an array";
  const type = String(frame[0]).slice(0, 10);
  if (type === "REQ" || type === "COUNT") return [type, ...frame.slice(2, 12).map(filterShape)];
  const kind = (frame[1] as { kind?: unknown } | null | undefined)?.kind;
  return typeof kind === "number" ? [type, { kind }] : [type];
}

function filterShape(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null) return typeof raw;
  const shape: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw).slice(0, 12)) {
    const name = key.slice(0, 10);
    if (key === "kinds" && Array.isArray(value)) shape[name] = value.slice(0, 20).filter((k) => typeof k === "number");
    else if (Array.isArray(value)) shape[name] = `${value.length} values`;
    else shape[name] = typeof value === "number" ? value : typeof value;
  }
  return shape;
}

// Tests only.
export function resetHeavyReads(): void {
  pending.length = 0;
}

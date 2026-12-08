/**
 * `expected_fingerprint`: the optional guard a caller attaches to a fact
 * withdrawal (`forget`, `forget_fact`, and the proposal accepts that forget).
 * It is the `gbrain_fact_fingerprint(fact)` the caller read (recall returns it
 * as `fact_fingerprint`), the same claim fingerprint the withdrawal ledger
 * keys on. Like `expected_revision` on a page write, the write compares it
 * with the stored row under the row lock and refuses on a mismatch; nothing is
 * stored for it and a caller that omits it keeps the old behavior.
 */
import type { BrainEngine } from '../engine.ts';
import { OperationError, verbError } from '../ops/contract.ts';

/** The one stable code a stale fingerprint is refused with (wire `error` stays `invalid_params`, frozen by MEMORY_VERBS v1). */
export const STALE_FINGERPRINT = 'stale_fingerprint';

const EXPECTED_FINGERPRINT_FLAG = '--expected-fingerprint';
const FINGERPRINT = /^[0-9a-f]{64}$/i;

/** Syntax only. Returns the lower-case fingerprint, or undefined when the caller passed none. */
export function parseExpectedFingerprint(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !FINGERPRINT.test(value.trim())) {
    throw new OperationError('invalid_params', 'expected_fingerprint must be the 64-character hex fact_fingerprint returned by recall.',
      'Recall the fact and pass its fact_fingerprint unchanged, or omit expected_fingerprint.');
  }
  return value.trim().toLowerCase();
}

/**
 * The CLI form of the guard: `--expected-fingerprint <hex>` or `--expected-fingerprint=<hex>`.
 * Returns undefined only when the flag is absent. A flag with no value (an unquoted shell variable that
 * expanded to nothing, or a following flag) is refused, never read as "no guard": the caller asked for protection.
 */
export function readExpectedFingerprintFlag(args: readonly string[]): string | undefined {
  const at = args.findIndex(a => a === EXPECTED_FINGERPRINT_FLAG || a.startsWith(`${EXPECTED_FINGERPRINT_FLAG}=`));
  if (at < 0) return undefined;
  const value = args[at]!.startsWith(`${EXPECTED_FINGERPRINT_FLAG}=`) ? args[at]!.slice(EXPECTED_FINGERPRINT_FLAG.length + 1) : args[at + 1];
  if (!value || value.startsWith('--')) {
    throw new OperationError('invalid_params', `${EXPECTED_FINGERPRINT_FLAG} requires a fact fingerprint.`,
      `Give ${EXPECTED_FINGERPRINT_FLAG} the fact_fingerprint that gbrain recall --json printed, or omit it; nothing was changed.`);
  }
  return value;
}

/** The stored fact no longer has the fingerprint the caller read. Nothing was changed. */
export function staleFingerprintError(factId: number | string): OperationError {
  const error = verbError('invalid_params', `${STALE_FINGERPRINT}: fact #${factId} changed since its fingerprint was read; nothing was changed.`,
    'Recall the fact again, check that the change is still wanted, then retry with the new fact_fingerprint.', STALE_FINGERPRINT);
  error.canonical = STALE_FINGERPRINT;
  return error;
}

/** Throws the stale refusal when a fingerprint was expected and the stored one differs. */
export function assertExpectedFingerprint(expected: string | undefined, stored: string | null | undefined, factId: number | string): void {
  if (expected !== undefined && stored !== expected) throw staleFingerprintError(factId);
}

/**
 * `gbrain_fact_fingerprint(fact)` of the stored rows, one batched read per
 * source, keyed by fact id. This is what recall returns as `fact_fingerprint`.
 * Fail-soft like the other recall decorations: a failed read leaves the fact
 * without a fingerprint, so a guarded forget cannot be attempted for it.
 */
export async function readFactFingerprints(engine: BrainEngine, rows: ReadonlyArray<{ id: number | string; source_id?: string | null }>,
  defaultSourceId: string): Promise<Map<number, string>> {
  const bySource = new Map<string, number[]>();
  for (const row of rows) {
    const source = row.source_id ?? defaultSourceId;
    bySource.set(source, [...(bySource.get(source) ?? []), Number(row.id)]);
  }
  const out = new Map<number, string>();
  for (const [sourceId, ids] of bySource) {
    const found = await engine.executeRaw<{ id: number | string; fingerprint: string }>(
      'SELECT id, gbrain_fact_fingerprint(fact) AS fingerprint FROM facts WHERE source_id = $1 AND id = ANY($2::bigint[])', [sourceId, ids]).catch(() => []);
    for (const row of found) out.set(Number(row.id), row.fingerprint);
  }
  return out;
}

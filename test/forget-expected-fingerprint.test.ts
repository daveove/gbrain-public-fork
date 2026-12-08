/**
 * DAV-8142: the optional `expected_fingerprint` guard on `forget`, `forget_fact`,
 * the review-proposal accept and the trust forget-proposal accept.
 *
 * Protects: recall returns `fact_fingerprint`; a matching fingerprint applies
 * the forget; a stale one (the fact changed between the read and the write)
 * refuses with the stable code `stale_fingerprint` and leaves every affected
 * stored row exactly as it was (facts, withdrawal ledger, write journal,
 * proposals); a caller that omits the argument keeps the old behavior; a
 * malformed value is refused before any write; the guard is never silently
 * ignored where it does not apply. Fixtures are invented; no provider is called.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { writeSingleFact } from '../src/core/facts/write-single.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { acceptReviewProposal } from '../src/core/facts/proposal-review.ts';
import { insertTrustProposal, getTrustProposal } from '../src/core/trust/proposals.ts';
import { applyOwnerAction } from '../src/core/trust/owner-actions.ts';
import { decideTrustProposal } from '../src/core/trust/decide.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { withEnv } from './helpers/with-env.ts';
import { runForget } from '../src/commands/recall.ts';
import { runProposalsCommand } from '../src/commands/decide/proposals.ts';
import { runTrustOwnerCommand } from '../src/commands/trust.ts';
import type { BrainEngine } from '../src/core/engine.ts';

let engine: PGLiteEngine;
let dir: string;
const ctx = (): OperationContext => ({ engine, config: { engine: 'pglite', embedding_disabled: true }, remote: false, dryRun: false, sourceId: 'default',
  logger: { info() {}, warn() {}, error() {} } } as never);
const op = (name: string, p: Record<string, unknown>) => operationsByName[name]!.handler(ctx(), p) as Promise<Record<string, any>>;

async function remember(fact: string): Promise<number> {
  const r = await writeSingleFact(engine, 'default', { fact, provenance: 'test', entity: null, kind: 'fact', visibility: 'world' });
  expect(r.status).toBe('inserted');
  return r.id;
}
/** The fingerprint a caller reads through recall. */
async function readFingerprint(id: number): Promise<string> {
  const recalled = await op('recall', { since: '1 hour ago', include_expired: true });
  const row = recalled.facts.find((f: { id: number }) => f.id === id);
  expect(row.fact_id).toBe(String(id));
  return row.fact_fingerprint as string;
}
/** Every stored row a forget can touch, as one comparable value. */
async function state(): Promise<string> {
  const q = (sql: string) => engine.executeRaw(sql);
  return JSON.stringify({
    facts: await q('SELECT id, fact, expired_at, context, superseded_by FROM facts ORDER BY id'),
    ledger: await q('SELECT source_id, visibility, subject, fact_hash FROM fact_withdrawals ORDER BY fact_hash'),
    requests: await q('SELECT count(*)::int AS n FROM persistence_requests'),
    review: await q('SELECT id, status, decided_at FROM decide_review_proposals ORDER BY id'),
    trust: await q('SELECT id, status FROM trust_proposals ORDER BY id'),
  });
}
const active = async (id: number) => (await engine.executeRaw<{ a: boolean }>('SELECT expired_at IS NULL AS a FROM facts WHERE id = $1', [id]))[0]!.a;
async function refusal(run: () => Promise<unknown>): Promise<{ error: string; code: string; message: string }> {
  try { await run(); } catch (e) { return JSON.parse(JSON.stringify(e)); }
  throw new Error('expected a refusal');
}
const edit = (id: number, text: string) => engine.executeRaw('UPDATE facts SET fact = $2 WHERE id = $1', [id, text]);

beforeAll(async () => {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema();
  dir = mkdtempSync(join(tmpdir(), 'forget-fingerprint-'));
});
beforeEach(async () => {
  await resetPgliteState(engine);
  await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'default'`, [dir]);
});
afterAll(async () => {
  await disposePersistenceConsumer(engine);
  await engine.disconnect();
  resetGateway();
  rmSync(dir, { recursive: true, force: true });
});

describe.each([['forget_fact', (id: number) => id], ['forget', (id: number) => String(id)]] as const)('%s with expected_fingerprint', (name, idOf) => {
  test('recall returns the fingerprint that the stored fact has', async () => {
    const id = await remember('Orchard Example opened a second shop in Exampleton.');
    const [stored] = await engine.executeRaw<{ fp: string }>('SELECT gbrain_fact_fingerprint(fact) AS fp FROM facts WHERE id = $1', [id]);
    expect(await readFingerprint(id)).toBe(stored!.fp);
  });

  test('a matching fingerprint applies the forget', async () => {
    const id = await remember('Orchard Example sells widget-example parts.');
    const fingerprint = await readFingerprint(id);
    const done = await op(name, { id: idOf(id), expected_fingerprint: fingerprint, request_id: randomUUID() });
    expect(done).toMatchObject({ expired: true });
    expect(await active(id)).toBe(false);
  });

  test('a matching fingerprint in upper case applies the forget', async () => {
    const id = await remember('Orchard Example keeps a ledger-example.');
    const fingerprint = (await readFingerprint(id)).toUpperCase();
    await op(name, { id: idOf(id), expected_fingerprint: fingerprint, request_id: randomUUID() });
    expect(await active(id)).toBe(false);
  });

  test('a fact changed between the read and the write refuses stale_fingerprint and changes nothing', async () => {
    const id = await remember('Orchard Example employs four people.');
    const other = await remember('Orchard Example is based in Exampleton.');
    const fingerprint = await readFingerprint(id);
    await edit(id, 'Orchard Example employs forty people.');
    const before = await state();
    const refused = await refusal(() => op(name, { id: idOf(id), expected_fingerprint: fingerprint, reason: 'stale test', request_id: randomUUID() }));
    expect(refused).toMatchObject({ error: 'invalid_params', code: 'stale_fingerprint' });
    expect(refused.message).toStartWith('stale_fingerprint:');
    expect(await state()).toBe(before);
    expect(await active(id)).toBe(true);
    expect(await active(other)).toBe(true);
  });

  test('the same fingerprint is accepted again once the caller reads the changed fact', async () => {
    const id = await remember('Orchard Example runs a market-example stall.');
    await edit(id, 'Orchard Example runs two market-example stalls.');
    await op(name, { id: idOf(id), expected_fingerprint: await readFingerprint(id), request_id: randomUUID() });
    expect(await active(id)).toBe(false);
  });

  test('a stale fingerprint on a fact that is already forgotten still refuses', async () => {
    const id = await remember('Orchard Example stocks lantern-example oil.');
    const fingerprint = await readFingerprint(id);
    await op(name, { id: idOf(id), request_id: randomUUID() });
    await edit(id, 'Orchard Example stocks lamp-example oil.');
    const before = await state();
    expect((await refusal(() => op(name, { id: idOf(id), expected_fingerprint: fingerprint, request_id: randomUUID() }))).code).toBe('stale_fingerprint');
    expect(await state()).toBe(before);
  });

  test('no argument keeps the old behavior', async () => {
    const id = await remember('Orchard Example closes on Sundays.');
    expect(await op(name, { id: idOf(id), request_id: randomUUID() })).toMatchObject({ expired: true });
    expect(await active(id)).toBe(false);
  });

  test('a malformed fingerprint is refused before any write', async () => {
    const id = await remember('Orchard Example has a blue door.');
    const before = await state();
    for (const bad of ['not-a-fingerprint', 'abc123', 42]) {
      const refused = await refusal(() => op(name, { id: idOf(id), expected_fingerprint: bad, request_id: randomUUID() }));
      expect(refused.code).toBe('invalid_params');
    }
    expect(await state()).toBe(before);
  });

  test('a retry of a committed forget with the same request id and fingerprint returns the first receipt', async () => {
    const id = await remember('Orchard Example rents a cart-example.');
    const params = { id: idOf(id), expected_fingerprint: await readFingerprint(id), request_id: randomUUID() };
    const first = await op(name, params);
    expect(await op(name, params)).toEqual(first);
  });
});

describe('review proposal accept with expectedFingerprint', () => {
  async function proposal(): Promise<{ id: number; candidate: number }> {
    const anchor = await remember('Orchard Example founded barrel-example works.');
    const candidate = await remember('Orchard Example started barrel-example works.');
    await op('forget', { id: String(anchor), semantic_review: false, request_id: randomUUID() });
    const [row] = await engine.executeRaw<{ id: number }>(`INSERT INTO decide_review_proposals (kind, source_id, sweep_id, a_ref, b_ref, subject, visibility, p_action)
      VALUES ('withdraw', 'default', 'sweep-example', $1, $2, '*', 'world', 0.97) RETURNING id`, [String(anchor), String(candidate)]);
    return { id: Number(row!.id), candidate };
  }

  test('a matching fingerprint accepts and withdraws the candidate', async () => {
    const { id, candidate } = await proposal();
    const fingerprint = await readFingerprint(candidate);
    expect(await acceptReviewProposal(engine, id, { expectedFingerprint: fingerprint })).toMatchObject({ status: 'accepted' });
    expect(await active(candidate)).toBe(false);
  });

  test('a changed fact refuses stale_fingerprint; the proposal stays pending and nothing changes', async () => {
    const { id, candidate } = await proposal();
    const fingerprint = await readFingerprint(candidate);
    await edit(candidate, 'Orchard Example started barrel-example and cask-example works.');
    const before = await state();
    expect(await acceptReviewProposal(engine, id, { expectedFingerprint: fingerprint })).toMatchObject({ status: 'refused', reason: 'stale_fingerprint' });
    expect(await state()).toBe(before);
    expect(await active(candidate)).toBe(true);
    expect((await engine.executeRaw<{ status: string; decided_at: unknown }>('SELECT status, decided_at FROM decide_review_proposals WHERE id = $1', [id]))[0])
      .toEqual({ status: 'pending', decided_at: null });
  });

  test('a change after the claim, under the forget lock, refuses and releases the claim', async () => {
    const { id, candidate } = await proposal();
    const fingerprint = await readFingerprint(candidate);
    // The fact changes right after the proposal is claimed (pending -> accepting): the pre-check has passed already.
    const racing = new Proxy(engine, { get(target, prop) {
      if (prop === 'executeRaw') {
        return async (sql: string, params?: unknown[]) => {
          const result = await target.executeRaw(sql, params);
          if (/UPDATE decide_review_proposals SET status/.test(sql) && params?.[2] === 'accepting') await edit(candidate, 'Orchard Example started barrel-example works in Exampleton.');
          return result;
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    } }) as unknown as PGLiteEngine;
    expect(await acceptReviewProposal(racing, id, { expectedFingerprint: fingerprint })).toMatchObject({ status: 'refused', reason: 'stale_fingerprint' });
    expect(await active(candidate)).toBe(true);
    expect((await engine.executeRaw<{ status: string; decided_at: unknown }>('SELECT status, decided_at FROM decide_review_proposals WHERE id = $1', [id]))[0])
      .toEqual({ status: 'pending', decided_at: null });
    // A later accept with the fingerprint of the changed fact goes through.
    expect(await acceptReviewProposal(engine, id, { expectedFingerprint: await readFingerprint(candidate) })).toMatchObject({ status: 'accepted' });
  });

  test('no argument keeps the old behavior', async () => {
    const { id, candidate } = await proposal();
    expect(await acceptReviewProposal(engine, id)).toMatchObject({ status: 'accepted' });
    expect(await active(candidate)).toBe(false);
  });

  test('a duplicate-kind proposal refuses the guard instead of ignoring it', async () => {
    const [row] = await engine.executeRaw<{ id: number }>(`INSERT INTO decide_review_proposals (kind, source_id, sweep_id, a_ref, b_ref, subject, p_action)
      VALUES ('merge', 'default', 'sweep-example', 'x', 'y', '*', 0.9) RETURNING id`);
    const before = await state();
    expect(await acceptReviewProposal(engine, Number(row!.id), { expectedFingerprint: 'a'.repeat(64) })).toMatchObject({ status: 'refused', reason: 'expected_fingerprint_not_applicable' });
    expect(await state()).toBe(before);
  });
});

describe('trust forget proposal accept with expectedFingerprint', () => {
  async function proposal(): Promise<{ id: number; fact: number }> {
    const fact = await remember('Orchard Example owns a press-example.');
    const { id } = await engine.transaction(tx => insertTrustProposal(tx, { action: 'forget', sourceId: 'default', target: { table: 'facts', id: fact },
      proposer: 'fence_projection', before: { guard: 'fence_projection', fact: { id: fact, tier: 'unknown' }, writer_tier: 'agent_written', slug: 'memory/unattributed' } }));
    return { id, fact };
  }
  const decide = (id: number, expectedFingerprint?: string) => decideTrustProposal(engine, id, 'accept',
    { confirmation: { via: 'tty' }, config: { engine: 'pglite', embedding_disabled: true } as never, ...(expectedFingerprint ? { expectedFingerprint } : {}) });

  test('a matching fingerprint accepts the proposal and forgets the fact', async () => {
    const { id, fact } = await proposal();
    expect(await decide(id, await readFingerprint(fact))).toMatchObject({ status: 'accepted' });
    expect(await active(fact)).toBe(false);
    expect((await getTrustProposal(engine, id))!.status).toBe('accepted');
  });

  test('a changed fact refuses stale_fingerprint; the proposal stays pending and nothing changes', async () => {
    const { id, fact } = await proposal();
    const fingerprint = await readFingerprint(fact);
    await edit(fact, 'Orchard Example owns two press-example machines.');
    const before = await state();
    expect((await refusal(() => decide(id, fingerprint))).code).toBe('stale_fingerprint');
    expect(await state()).toBe(before);
    expect((await getTrustProposal(engine, id))!.status).toBe('pending');
  });

  test('no argument keeps the old behavior', async () => {
    const { id, fact } = await proposal();
    expect(await decide(id)).toMatchObject({ status: 'accepted' });
    expect(await active(fact)).toBe(false);
  });

  test('the owner action refuses the guard on anything but a proposal confirm, before any write', async () => {
    const fact = await remember('Orchard Example grows pear-example trees.');
    const before = await state();
    const refused = await refusal(() => applyOwnerAction(engine, { action: 'confirm', ref: `f${fact}`, expected_fingerprint: 'b'.repeat(64) }, { binding: 'x', confirmation: null }));
    expect(refused.code).toBe('invalid_params');
    expect(await state()).toBe(before);
  });
});

describe('gbrain forget --expected-fingerprint', () => {
  async function cli(args: string[]): Promise<{ out: string }> {
    let out = ''; const log = console.log; const write = process.stdout.write.bind(process.stdout); const writeErr = process.stderr.write.bind(process.stderr);
    const logErr = console.error;
    console.log = (...a: unknown[]) => { out += `${a.join(' ')}\n`; };
    console.error = (...a: unknown[]) => { out += `${a.join(' ')}\n`; };
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as never;
    process.stderr.write = ((chunk: unknown) => { out += String(chunk); return true; }) as never;
    try { await withEnv({ GBRAIN_HOME: dir }, () => runForget(engine, args)); } finally { console.log = log; console.error = logErr; process.stdout.write = write; process.stderr.write = writeErr; }
    return { out };
  }

  test('a matching fingerprint forgets; a stale one prints the stable code and changes nothing', async () => {
    const id = await remember('Orchard Example paints fences in example-green.');
    const fingerprint = await readFingerprint(id);
    await edit(id, 'Orchard Example paints fences in example-blue.');
    const before = await state();
    const stale = await cli([String(id), '--expected-fingerprint', fingerprint, '--json']);
    expect(stale.out).toContain('stale_fingerprint: fact #');
    expect(await state()).toBe(before);
    expect(await active(id)).toBe(true);
    const done = await cli([String(id), '--expected-fingerprint', await readFingerprint(id), '--json']);
    expect(done.out).toContain('"expired": true');
    expect(await active(id)).toBe(false);
  });

  test('a flag without a value is refused before any write', async () => {
    const id = await remember('Orchard Example grinds flour-example.');
    const before = await state();
    expect((await cli([String(id), '--expected-fingerprint', '--json'])).out).toContain('--expected-fingerprint requires a fact fingerprint');
    expect(await state()).toBe(before);
  });
});

/** Run a CLI entry point and return what it printed (stdout, stderr and the console). */
async function capture(run: () => Promise<unknown>): Promise<{ out: string; result: unknown }> {
  let out = ''; const log = console.log; const logErr = console.error; const write = process.stdout.write.bind(process.stdout); const writeErr = process.stderr.write.bind(process.stderr);
  console.log = (...a: unknown[]) => { out += `${a.join(' ')}\n`; };
  console.error = (...a: unknown[]) => { out += `${a.join(' ')}\n`; };
  process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as never;
  process.stderr.write = ((chunk: unknown) => { out += String(chunk); return true; }) as never;
  const savedExit = process.exitCode;
  let result: unknown;
  try { result = await withEnv({ GBRAIN_HOME: dir }, run); } finally { console.log = log; console.error = logErr; process.stdout.write = write; process.stderr.write = writeErr; process.exitCode = savedExit; }
  return { out, result };
}

/** An engine whose `method` runs `after` once, right after it returns: the window between recall's read and the caller's forget. */
function changedAfter(method: string, after: () => Promise<unknown>, when: (args: unknown[]) => boolean = () => true): BrainEngine {
  let done = false;
  return new Proxy(engine, { get(target, prop) {
    const value = Reflect.get(target, prop, target);
    if (prop !== method || typeof value !== 'function') return typeof value === 'function' ? value.bind(target) : value;
    return async (...args: unknown[]) => {
      const rows = await value.apply(target, args);
      if (!done && when(args)) { done = true; await after(); }
      return rows;
    };
  } }) as BrainEngine;
}

describe('recall binds the fingerprint to the text it returns', () => {
  const OLD = 'Orchard Example sells widget-example parts.';
  const NEW = 'Orchard Example sells gadget-example parts.';
  const oldFingerprint = async () => (await engine.executeRaw<{ fp: string }>('SELECT gbrain_fact_fingerprint($1) AS fp', [OLD]))[0]!.fp;
  const recallRacing = (method: string, id: number, p: Record<string, unknown>) =>
    operationsByName.recall!.handler({ ...ctx(), engine: changedAfter(method, () => edit(id, NEW)) } as never, p) as Promise<Record<string, any>>;

  // The fact changes after recall read its rows. The old text must come back with the old text's fingerprint, so the forget refuses.
  test.each([
    ['a since window', 'listFactsSince', { since: '1 hour ago' }],
    ['no filter', 'listFactsSince', {}],
    ['an entity', 'listFactsByEntity', { entity: 'companies/orchard-example' }],
    ['a session', 'listFactsBySession', { session_id: 'session-example' }],
  ] as const)('%s: a fact edited after the read keeps its old fingerprint, and a forget with it refuses stale_fingerprint', async (_label, method, params) => {
    const id = await remember(OLD);
    await engine.executeRaw(`UPDATE facts SET entity_slug = 'companies/orchard-example', source_session = 'session-example' WHERE id = $1`, [id]);
    const recalled = await recallRacing(method, id, params);
    const row = recalled.facts.find((f: { id: number }) => f.id === id);
    expect(row.fact).toBe(OLD);
    expect(row.fact_fingerprint).toBe(await oldFingerprint());
    const before = await state();
    const refused = await refusal(() => op('forget_fact', { id, expected_fingerprint: row.fact_fingerprint, request_id: randomUUID() }));
    expect(refused).toMatchObject({ error: 'invalid_params', code: 'stale_fingerprint' });
    expect(await state()).toBe(before);
    expect(await active(id)).toBe(true);
  });

  test('a question-ranked recall: a fact edited after the read keeps its old fingerprint', async () => {
    const id = await remember(OLD);
    const racing = changedAfter('executeRaw', () => edit(id, NEW), ([sql]) => String(sql).includes('AS fact_fingerprint'));
    const recalled = await operationsByName.recall!.handler({ ...ctx(), engine: racing } as never, { question: 'who sells widget-example parts?' }) as Record<string, any>;
    const row = recalled.facts.find((f: { id: number }) => f.id === id);
    expect(row.fact).toBe(OLD);
    expect(row.fact_fingerprint).toBe(await oldFingerprint());
    expect((await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE id = $1', [id]))[0]!.fact).toBe(NEW);
  });

  test('gbrain recall --json returns the fingerprint of the fetched text, not of the row as it is later', async () => {
    const id = await remember(OLD);
    const { runRecall } = await import('../src/commands/recall.ts');
    const racing = changedAfter('listFactsSince', () => edit(id, NEW));
    const { out } = await capture(() => runRecall(racing, ['--since', '1 hour ago', '--json']));
    const row = JSON.parse(out.slice(out.indexOf('{'))).facts.find((f: { id: number }) => f.id === id);
    expect(row.fact).toBe(OLD);
    expect(row.fact_fingerprint).toBe(await oldFingerprint());
  });
});

describe('--expected-fingerprint without a value never accepts unguarded', () => {
  async function proposal(): Promise<{ id: number; candidate: number }> {
    const anchor = await remember('Orchard Example founded barrel-example works.');
    const candidate = await remember('Orchard Example started barrel-example works.');
    await op('forget', { id: String(anchor), semantic_review: false, request_id: randomUUID() });
    const [row] = await engine.executeRaw<{ id: number }>(`INSERT INTO decide_review_proposals (kind, source_id, sweep_id, a_ref, b_ref, subject, visibility, p_action)
      VALUES ('withdraw', 'default', 'sweep-example', $1, $2, '*', 'world', 0.97) RETURNING id`, [String(anchor), String(candidate)]);
    return { id: Number(row!.id), candidate };
  }
  const accept = (id: number, ...flags: string[]) => capture(() => runProposalsCommand(engine, ['accept', `r${id}`, '--yes', ...flags]));

  test.each([
    ['the flag is last', ['--expected-fingerprint']],
    ['another flag follows', ['--expected-fingerprint', '--json']],
    ['the value is empty after =', ['--expected-fingerprint=']],
  ])('decide proposals accept: %s -> refused, nothing written, proposal pending', async (_label, flags) => {
    const { id, candidate } = await proposal();
    const before = await state();
    const { out, result } = await accept(id, ...flags);
    expect(result).toBe(1);
    expect(out).toContain('--expected-fingerprint requires a fact fingerprint');
    expect(await state()).toBe(before);
    expect(await active(candidate)).toBe(true);
  });

  test('decide proposals accept: the --flag=value form is read, so a stale value refuses and a current value accepts', async () => {
    const { id, candidate } = await proposal();
    const fingerprint = await readFingerprint(candidate);
    await edit(candidate, 'Orchard Example started barrel-example and cask-example works.');
    const before = await state();
    const stale = await accept(id, `--expected-fingerprint=${fingerprint}`, '--json');
    expect(stale.result).toBe(1);
    expect(stale.out).toContain('stale_fingerprint');
    expect(await state()).toBe(before);
    const done = await accept(id, `--expected-fingerprint=${await readFingerprint(candidate)}`);
    expect(done.result).toBe(0);
    expect(await active(candidate)).toBe(false);
  });

  test('trust confirm: a missing value is refused before the preview, and the = form reaches the action input', async () => {
    const seen: unknown[] = [];
    const backend = { review: async () => ({}), explain: async () => [], preview: async (input: unknown) => { seen.push(input); throw new Error('stop after preview'); }, apply: async () => ({}) } as never;
    const missing = await capture(() => runTrustOwnerCommand(backend, 'confirm', ['tp1', '--expected-fingerprint']));
    expect(seen).toHaveLength(0);
    expect(missing.out).toContain('--expected-fingerprint requires a fact fingerprint');
    const fingerprint = 'a'.repeat(64);
    await capture(() => runTrustOwnerCommand(backend, 'confirm', ['tp1', `--expected-fingerprint=${fingerprint}`])).catch(() => {});
    expect(seen).toEqual([expect.objectContaining({ action: 'confirm', ref: 'tp1', expected_fingerprint: fingerprint })]);
  });
});

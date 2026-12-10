/**
 * DAV-7976: `gbrain pages maintenance-delete` soft-deletes one named page of
 * one unbound source at the expected revision, writes a receipt row and a
 * restore row, and changes no setting, binding or other source.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { DATABASE_ONLY_SOURCES_KEY, UNBOUND_WRITE_KEY } from '../src/core/persistence/unbound-source.ts';
import { maintenanceRestore, maintenanceSoftDelete } from '../src/core/persistence/maintenance-delete.ts';
import { parseMaintenanceArgs } from '../src/commands/pages.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

// Checkout paths are recorded only; nothing on disk is read or written.
const UNBOUND = 'tana-unbound';
const OTHER = 'other-unbound';
const BOUND = 'bound-source';

let engine: PGLiteEngine;
let version: string;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  version = (await engine.getConfig('version'))!;
}, 120_000);
afterAll(async () => { await engine.disconnect(); });

async function page(sourceId: string, slug: string, sourcePath: string | null = null): Promise<{ id: number; revision: string }> {
  const [row] = await engine.executeRaw<{ id: number }>(`INSERT INTO pages(source_id,slug,type,title,compiled_truth,timeline,frontmatter,content_hash,source_path)
    VALUES($1,$2,'note','Example','A synthetic observation.','','{}'::jsonb,$3,$4) RETURNING id`, [sourceId, slug, `hash-${sourceId}-${slug}`, sourcePath]);
  const snapshot = await engine.readPageSnapshot(slug, { sourceId });
  return { id: row!.id, revision: snapshot!.revision };
}

async function state(sourceId: string, slug: string): Promise<string | null> {
  const [row] = await engine.executeRaw<{ deleted_at: string | null }>('SELECT deleted_at::text AS deleted_at FROM pages WHERE source_id=$1 AND slug=$2', [sourceId, slug]);
  return row!.deleted_at;
}

const receipts = () => engine.executeRaw<{ kind: string; state: string; source_id: string; page_id: number; reason: string }>(
  'SELECT kind,state,source_id,page_id,reason FROM page_maintenance_receipts ORDER BY id');

beforeEach(async () => {
  await resetPgliteState(engine);
  await engine.setConfig('version', version);
  for (const id of [UNBOUND, OTHER, BOUND]) await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [id, `/nonexistent/${id}`]);
  // On Postgres every unbound source refuses delete_page; on PGLite only one listed database-only does.
  await engine.setConfig(DATABASE_ONLY_SOURCES_KEY, JSON.stringify([UNBOUND, OTHER, BOUND]));
  const [worktree] = await engine.executeRaw<{ id: string }>('INSERT INTO persistence_worktrees DEFAULT VALUES RETURNING id::text AS id');
  await engine.executeRaw('INSERT INTO persistence_source_bindings(source_id,source_incarnation,worktree_id) SELECT id,incarnation,$2::uuid FROM sources WHERE id=$1', [BOUND, worktree!.id]);
});

test('deletes only the named page on the named source and writes a receipt and a restore row', async () => {
  const target = await page(UNBOUND, 'twin--json');
  await page(UNBOUND, 'twin-md');
  await page(OTHER, 'twin--json');
  const configBefore = await engine.executeRaw("SELECT key,value FROM config WHERE key LIKE 'persistence.%' ORDER BY key");

  const receipt = await maintenanceSoftDelete(engine, { sourceId: UNBOUND, pageId: target.id, expectedRevision: target.revision, reason: 'DAV-7480 twin removal' });

  expect(receipt).toMatchObject({ status: 'soft_deleted', source_id: UNBOUND, page_id: target.id, slug: 'twin--json', revision: target.revision,
    restore_command: `gbrain pages maintenance-restore ${target.id} --source ${UNBOUND}` });
  expect(await state(UNBOUND, 'twin--json')).not.toBeNull();
  expect(await state(UNBOUND, 'twin-md')).toBeNull();
  expect(await state(OTHER, 'twin--json')).toBeNull();
  expect(await receipts()).toEqual([
    { kind: 'soft_delete', state: 'committed', source_id: UNBOUND, page_id: target.id, reason: 'DAV-7480 twin removal' },
    { kind: 'restore', state: 'open', source_id: UNBOUND, page_id: target.id, reason: 'DAV-7480 twin removal' },
  ]);
  expect(await engine.executeRaw("SELECT key,value FROM config WHERE key LIKE 'persistence.%' ORDER BY key")).toEqual(configBefore);
  expect(await engine.getConfig(UNBOUND_WRITE_KEY)).toBeNull();
  expect(await engine.executeRaw('SELECT source_id FROM persistence_source_bindings ORDER BY source_id')).toEqual([{ source_id: BOUND }]);
});

test('refuses a wrong revision and writes nothing', async () => {
  const target = await page(UNBOUND, 'twin--json');
  await expect(maintenanceSoftDelete(engine, { sourceId: UNBOUND, pageId: target.id, expectedRevision: '00000000-0000-4000-8000-000000000000', reason: 'test' }))
    .rejects.toMatchObject({ code: 'revision_conflict' });
  await expect(maintenanceSoftDelete(engine, { sourceId: UNBOUND, pageId: target.id, expectedRevision: '', reason: 'test' }))
    .rejects.toMatchObject({ code: 'invalid_params' });
  expect(await state(UNBOUND, 'twin--json')).toBeNull();
  expect(await receipts()).toEqual([]);
});

test('refuses a page id of another source, a bound source, a normal-path source and a file-backed page', async () => {
  const target = await page(UNBOUND, 'twin--json');
  const bound = await page(BOUND, 'bound-page');
  const filed = await page(UNBOUND, 'from-file', 'from-file.md');
  await expect(maintenanceSoftDelete(engine, { sourceId: OTHER, pageId: target.id, expectedRevision: target.revision, reason: 'test' }))
    .rejects.toMatchObject({ code: 'page_not_found' });
  await expect(maintenanceSoftDelete(engine, { sourceId: BOUND, pageId: bound.id, expectedRevision: bound.revision, reason: 'test' }))
    .rejects.toMatchObject({ code: 'permission_denied', reason: 'normal_path_applies' });
  await expect(maintenanceSoftDelete(engine, { sourceId: UNBOUND, pageId: filed.id, expectedRevision: filed.revision, reason: 'test' }))
    .rejects.toMatchObject({ code: 'permission_denied', reason: 'file_backed' });
  // database_only admits the normal delete on this source, so the maintenance route stands aside.
  await engine.setConfig(UNBOUND_WRITE_KEY, 'database_only');
  await expect(maintenanceSoftDelete(engine, { sourceId: UNBOUND, pageId: target.id, expectedRevision: target.revision, reason: 'test' }))
    .rejects.toMatchObject({ code: 'permission_denied', reason: 'normal_path_applies' });
  await engine.setConfig(UNBOUND_WRITE_KEY, 'refuse');
  // Managed persistence: the normal path applies.
  await engine.executeRaw('UPDATE persistence_brain SET enabled=true');
  await expect(maintenanceSoftDelete(engine, { sourceId: UNBOUND, pageId: target.id, expectedRevision: target.revision, reason: 'test' }))
    .rejects.toMatchObject({ code: 'permission_denied', reason: 'normal_path_applies' });
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false');
  for (const [source, slug] of [[UNBOUND, 'twin--json'], [BOUND, 'bound-page'], [UNBOUND, 'from-file']] as const) expect(await state(source, slug)).toBeNull();
  expect(await receipts()).toEqual([]);
});

test('dry run checks everything and writes nothing', async () => {
  const target = await page(UNBOUND, 'twin--json');
  const receipt = await maintenanceSoftDelete(engine, { sourceId: UNBOUND, pageId: target.id, expectedRevision: target.revision, reason: 'test', dryRun: true });
  expect(receipt).toMatchObject({ status: 'dry_run', receipt_id: null });
  expect(await state(UNBOUND, 'twin--json')).toBeNull();
  expect(await receipts()).toEqual([]);
});

test('restore brings the page back and closes the restore row', async () => {
  const target = await page(UNBOUND, 'twin--json');
  await maintenanceSoftDelete(engine, { sourceId: UNBOUND, pageId: target.id, expectedRevision: target.revision, reason: 'test' });
  await expect(maintenanceSoftDelete(engine, { sourceId: UNBOUND, pageId: target.id, expectedRevision: target.revision, reason: 'test' }))
    .rejects.toMatchObject({ code: 'invalid_params' });
  await expect(maintenanceRestore(engine, { sourceId: OTHER, pageId: target.id })).rejects.toMatchObject({ code: 'not_found' });

  const restored = await maintenanceRestore(engine, { sourceId: UNBOUND, pageId: target.id });

  expect(restored).toMatchObject({ status: 'restored', source_id: UNBOUND, page_id: target.id, slug: 'twin--json' });
  expect(await state(UNBOUND, 'twin--json')).toBeNull();
  expect((await engine.readPageSnapshot('twin--json', { sourceId: UNBOUND }))?.page.id).toBe(target.id);
  expect((await receipts()).map(r => `${r.kind}:${r.state}`)).toEqual(['soft_delete:committed', 'restore:restored']);
  await expect(maintenanceRestore(engine, { sourceId: UNBOUND, pageId: target.id })).rejects.toMatchObject({ code: 'not_found' });
});

test('the CLI takes one page id and refuses a second page, a pattern flag or a repeated source', () => {
  const ok = parseMaintenanceArgs('maintenance-delete', ['158318', '--source', UNBOUND, '--expected-revision', 'rev', '--reason', 'DAV-7480 twins', '--json']);
  expect(ok).toEqual({ pageId: 158318, sourceId: UNBOUND, expectedRevision: 'rev', reason: 'DAV-7480 twins', dryRun: false, json: true });
  for (const args of [
    ['158318', '176452', '--source', UNBOUND, '--expected-revision', 'rev', '--reason', 'r'],
    ['158318', '--source', UNBOUND, '--source', OTHER, '--expected-revision', 'rev', '--reason', 'r'],
    ['158318', '--source', UNBOUND, '--slug-prefix', 'tana-', '--expected-revision', 'rev', '--reason', 'r'],
    ['158318', '--source', 'Not A Source', '--expected-revision', 'rev', '--reason', 'r'],
  ]) expect(() => parseMaintenanceArgs('maintenance-delete', args)).toThrow();
});

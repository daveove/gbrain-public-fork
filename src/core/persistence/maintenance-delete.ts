/**
 * DAV-7976: source-scoped maintenance soft delete for a page on an unbound
 * source (`gbrain pages maintenance-delete` / `maintenance-restore`).
 *
 * `delete_page` refuses every page of a source that has a checkout path but no
 * canonical owner (`owner_unavailable`, detail `unbound_source`). The two ways
 * around it change more than the page: `persistence.unbound_write` applies to
 * every unbound source of the brain, and a writer claim blocks classic sync of
 * the source. This route soft-deletes exactly one page, named by source and
 * page id, at the revision the operator read, and changes no setting, binding
 * or other source.
 *
 * Scope rules:
 * - Trusted local CLI only: no operation, so no MCP tool and no grant change.
 * - One source and one page id per call. No slug pattern, no query, no batch.
 * - `--expected-revision` must equal the page's current knowledge revision.
 * - Only where `delete_page` itself would refuse `unbound_source`. A bound
 *   source, a brain with managed persistence, a connector source, a source with
 *   no checkout and a brain where the normal delete is otherwise admitted all
 *   refuse, naming `gbrain delete`.
 * - A page with a recorded canonical file (`source_path`) refuses: the next
 *   classic sync of that file would bring it back. Delete the file in the
 *   checkout and sync instead.
 *
 * Each delete writes, in the same transaction as the soft delete, a
 * `soft_delete` receipt row and an `open` `restore` row in
 * page_maintenance_receipts. `maintenance-restore` clears `deleted_at` through
 * the engine's restorePage (the primitive `restore_page` publishes through)
 * and closes the restore row. Restore works until the 72h purge removes the row.
 */
import type { BrainEngine } from '../engine.ts';
import { opError, type OperationError } from '../ops/contract.ts';
import { isValidSourceId } from '../source-id.ts';
import { maintenanceAttribution, maintenanceTransaction } from './attribution.ts';
import { isConnectorSourceKind } from './connector-identity.ts';
import { managedPersistenceEnabled } from './ownership.ts';
import { readDatabaseOnlyActivatedSources, readUnboundWritePolicy } from './unbound-source.ts';

export interface MaintenanceDeleteInput {
  sourceId: string;
  pageId: number;
  expectedRevision: string;
  reason: string;
  dryRun?: boolean;
}

export interface MaintenanceReceipt {
  status: 'soft_deleted' | 'dry_run' | 'restored';
  source_id: string;
  page_id: number;
  slug: string;
  revision: string;
  receipt_id: number | null;
  restore_id: number | null;
  version_id: number | null;
  restore_command: string | null;
}

interface PageRow { id: number; slug: string; revision: string | null; deleted_at: string | null; source_path: string | null }

const MAX_REASON = 500;
const PAGE_SQL = 'SELECT id,slug,knowledge_revision::text AS revision,deleted_at::text AS deleted_at,source_path FROM pages WHERE id=$1 AND source_id=$2';

function restoreCommand(sourceId: string, pageId: number): string {
  return `gbrain pages maintenance-restore ${pageId} --source ${sourceId}`;
}

function normalPath(sourceId: string, why: string): OperationError {
  return opError('permission_denied', `The maintenance delete applies only to an unbound source; ${why}.`,
    `Use the normal path: read the page with get_page, then run gbrain delete with its slug, --source-id ${sourceId} and its revision as --expected-revision.`,
    { reason: 'normal_path_applies' });
}

/**
 * Null when `delete_page` on this source refuses `unbound_source` (the same
 * gates as page-mutations.ts), else the refusal that names the normal path.
 * Inside a transaction the source row is share-locked before the binding
 * read, so a concurrent claim either committed first or waits for the commit.
 */
export async function unboundSourceRefusal(engine: BrainEngine, sourceId: string): Promise<OperationError | null> {
  const [source] = await engine.executeRaw<{ archived: boolean; local_path: string | null; kind: string | null }>(
    "SELECT archived,local_path,config->>'kind' AS kind FROM sources WHERE id=$1 FOR SHARE", [sourceId]);
  if (!source) return opError('invalid_params', `Source '${sourceId}' does not exist.`, 'Check the id with gbrain sources list --json.');
  if (source.archived) return normalPath(sourceId, 'the source is archived');
  if (await managedPersistenceEnabled(engine)) return normalPath(sourceId, 'managed persistence is active on this brain');
  const bound = await engine.executeRaw('SELECT 1 FROM persistence_source_bindings WHERE source_id=$1 LIMIT 1', [sourceId]);
  if (bound.length) return normalPath(sourceId, 'the source has a canonical owner');
  const root = source.local_path || (sourceId === 'default' ? await engine.getConfig('sync.repo_path') : null);
  if (!root) return normalPath(sourceId, 'the source has no checkout, so its writes are database-only');
  if (/^(false|0|off|no)$/i.test(await engine.getConfig('sync.write_through') ?? 'true')) return normalPath(sourceId, 'sync.write_through is off, so writes are database-only');
  if (isConnectorSourceKind(source.kind)) return normalPath(sourceId, 'a connector source is database-only by design');
  if (engine.kind === 'pglite' && !(await readDatabaseOnlyActivatedSources(engine)).includes(sourceId)) {
    return normalPath(sourceId, 'on PGLite the first write claims the source automatically');
  }
  if (await readUnboundWritePolicy(engine) === 'database_only') return normalPath(sourceId, 'persistence.unbound_write=database_only admits the normal delete');
  return null;
}

function assertSource(sourceId: string): void {
  if (!isValidSourceId(sourceId)) throw opError('invalid_params', 'A maintenance delete names exactly one source with --source <id>.', 'Name the source with --source; list the source ids with gbrain sources list --json.');
}

function assertPageId(pageId: number): void {
  if (!Number.isSafeInteger(pageId) || pageId < 1) throw opError('invalid_params', 'The page is named by its numeric page id.', 'Pass one numeric page id as the first argument.');
}

/** Soft-delete one page of an unbound source at the expected revision; writes the receipt and restore rows. */
export async function maintenanceSoftDelete(engine: BrainEngine, input: MaintenanceDeleteInput): Promise<MaintenanceReceipt> {
  assertSource(input.sourceId);
  assertPageId(input.pageId);
  if (!input.expectedRevision?.trim()) throw opError('invalid_params', '--expected-revision is required.', `Read the page first (gbrain call get_page with its slug and source_id ${input.sourceId}) and pass its revision.`);
  const reason = input.reason?.trim() ?? '';
  if (!reason || reason.length > MAX_REASON) throw opError('invalid_params', `--reason is required (1 to ${MAX_REASON} characters).`, 'Name the decision or issue that approved the delete, e.g. --reason "DAV-7480 twin removal".');
  const [first] = await engine.executeRaw<PageRow>(PAGE_SQL, [input.pageId, input.sourceId]);
  if (!first) throw opError('page_not_found', `Page ${input.pageId} is not in source '${input.sourceId}'.`, 'Check the page id and the source; nothing was written.');
  const actor = await actorOf(engine);
  return maintenanceTransaction(engine, async tx => {
    await tx.lockPageKeys([{ sourceId: input.sourceId, slug: first.slug }]);
    const refusal = await unboundSourceRefusal(tx, input.sourceId);
    if (refusal) throw refusal;
    const [page] = await tx.executeRaw<PageRow>(`${PAGE_SQL} FOR UPDATE`, [input.pageId, input.sourceId]);
    if (!page || page.slug !== first.slug) throw opError('revision_conflict', `Page ${input.pageId} changed while the delete was prepared.`, 'Read the page again and retry with its current revision.');
    if (page.deleted_at) throw opError('invalid_params', `Page ${input.pageId} is already soft-deleted.`, `Nothing was written. To bring it back: ${restoreCommand(input.sourceId, input.pageId)}`);
    if (page.source_path?.trim()) {
      throw opError('permission_denied', `Page ${input.pageId} has a canonical file (${page.source_path}), so a database-only delete would come back on the next sync.`,
        `Delete the file in the source checkout, commit it, and run gbrain sync --source ${input.sourceId}.`, { reason: 'file_backed' });
    }
    if (page.revision !== input.expectedRevision) {
      throw opError('revision_conflict', `Page ${input.pageId} is at another revision than --expected-revision.`,
        'Nothing was written. Read the page again, check it is still the page to delete, and pass its current revision.');
    }
    const base = { source_id: input.sourceId, page_id: page.id, slug: page.slug, revision: page.revision };
    if (input.dryRun) return { status: 'dry_run', ...base, receipt_id: null, restore_id: null, version_id: null, restore_command: null };
    const version = await tx.createVersion(page.slug, { sourceId: input.sourceId });
    if (!await tx.softDeletePage(page.slug, { sourceId: input.sourceId })) throw opError('revision_conflict', `Page ${input.pageId} was not soft-deleted.`, 'Read the page again and retry.');
    const insert = `INSERT INTO page_maintenance_receipts(kind,state,source_id,page_id,slug,revision,version_id,receipt_id,reason,actor)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id::text AS id`;
    const [receipt] = await tx.executeRaw<{ id: string }>(insert, ['soft_delete', 'committed', input.sourceId, page.id, page.slug, page.revision, version.id, null, reason, actor]);
    const [restore] = await tx.executeRaw<{ id: string }>(insert, ['restore', 'open', input.sourceId, page.id, page.slug, page.revision, version.id, receipt!.id, reason, actor]);
    return { status: 'soft_deleted', ...base, receipt_id: Number(receipt!.id), restore_id: Number(restore!.id), version_id: version.id,
      restore_command: restoreCommand(input.sourceId, page.id) };
  });
}

/** Restore the page an open restore row names, through the engine's restorePage, and close that row. */
export async function maintenanceRestore(engine: BrainEngine, input: { sourceId: string; pageId: number }): Promise<MaintenanceReceipt> {
  assertSource(input.sourceId);
  assertPageId(input.pageId);
  const openRow = `SELECT id::text AS id,slug,revision,version_id,receipt_id::text AS receipt_id FROM page_maintenance_receipts
    WHERE source_id=$1 AND page_id=$2 AND kind='restore' AND state='open' ORDER BY id DESC LIMIT 1`;
  type RestoreRow = { id: string; slug: string; revision: string; version_id: number | null; receipt_id: string };
  const missing = () => opError('not_found', `No open maintenance restore row for page ${input.pageId} in source '${input.sourceId}'.`,
    'Nothing was written. A page deleted by gbrain delete restores with gbrain restore.');
  const [first] = await engine.executeRaw<RestoreRow>(openRow, [input.sourceId, input.pageId]);
  if (!first) throw missing();
  const actor = await actorOf(engine);
  return maintenanceTransaction(engine, async tx => {
    await tx.lockPageKeys([{ sourceId: input.sourceId, slug: first.slug }]);
    const refusal = await unboundSourceRefusal(tx, input.sourceId);
    if (refusal) throw refusal;
    const [row] = await tx.executeRaw<RestoreRow>(`${openRow} FOR UPDATE`, [input.sourceId, input.pageId]);
    if (!row || row.id !== first.id) throw missing();
    const [page] = await tx.executeRaw<PageRow>(`${PAGE_SQL} FOR UPDATE`, [input.pageId, input.sourceId]);
    if (!page || page.slug !== row.slug) throw opError('page_not_found', `Page ${input.pageId} no longer exists (the 72h purge may have removed it).`, 'Restore it from the backup taken before the delete.');
    if (!page.deleted_at) throw opError('invalid_params', `Page ${input.pageId} is not soft-deleted.`, 'Nothing was written.');
    if (!await tx.restorePage(page.slug, { sourceId: input.sourceId })) throw opError('revision_conflict', `Page ${input.pageId} was not restored.`, 'Read the page again and retry.');
    await tx.executeRaw("UPDATE page_maintenance_receipts SET state='restored',restored_at=now(),restored_by=$2 WHERE id=$1::bigint", [row.id, actor]);
    return { status: 'restored', source_id: input.sourceId, page_id: page.id, slug: page.slug, revision: row.revision,
      receipt_id: Number(row.receipt_id), restore_id: Number(row.id), version_id: row.version_id, restore_command: null };
  });
}

async function actorOf(engine: BrainEngine): Promise<string> {
  const { principal } = await maintenanceAttribution(engine);
  return `${principal.kind}:${principal.id}`;
}

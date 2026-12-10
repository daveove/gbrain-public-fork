import type { Migration } from './types.ts';
import { PAGE_MAINTENANCE_RECEIPTS_SCHEMA_SQL } from '../persistence/maintenance-delete-schema.ts';

// DAV-7976: receipt and restore rows for `gbrain pages maintenance-delete`
// (DDL in src/core/persistence/maintenance-delete-schema.ts). A new empty table; no data moves.
export const v246: Migration = {
  version: 246,
  name: 'page_maintenance_receipts',
  idempotent: true,
  sql: PAGE_MAINTENANCE_RECEIPTS_SCHEMA_SQL,
};

/**
 * DAV-7976: receipts for the source-scoped maintenance soft delete
 * (`gbrain pages maintenance-delete`). One canonical copy, used by the v246
 * migration and, through scripts/build-schema.ts FRAGMENTS, by fresh installs.
 *
 * Each delete writes two rows for its page: a `soft_delete` receipt
 * (state `committed`) and a `restore` row (state `open`, pointing at the
 * receipt). `gbrain pages maintenance-restore` closes the restore row
 * (state `restored`). There is no foreign key to `pages`: the 72h purge must
 * not erase the record of what was deleted.
 */
export const PAGE_MAINTENANCE_RECEIPTS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS page_maintenance_receipts (
  id          BIGSERIAL PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('soft_delete','restore')),
  state       TEXT NOT NULL CHECK (state IN ('committed','open','restored')),
  source_id   TEXT NOT NULL,
  page_id     INTEGER NOT NULL,
  slug        TEXT NOT NULL,
  revision    TEXT NOT NULL,
  version_id  INTEGER,
  receipt_id  BIGINT,
  reason      TEXT NOT NULL,
  actor       TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  restored_at TIMESTAMPTZ,
  restored_by TEXT
);
CREATE INDEX IF NOT EXISTS page_maintenance_receipts_page_idx ON page_maintenance_receipts (source_id, page_id, kind, state);
DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles r WHERE pg_has_role(current_user, r.oid, 'USAGE') AND (r.rolbypassrls OR r.rolsuper)) THEN
    ALTER TABLE page_maintenance_receipts ENABLE ROW LEVEL SECURITY;
  END IF;
END $rls$;
`;

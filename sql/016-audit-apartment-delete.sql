-- Preserve audit history when an apartment is removed. Its historical building,
-- user, intercom, description and timestamp remain available.
ALTER TABLE audit_logs DROP CONSTRAINT IF EXISTS audit_logs_apartment_id_fkey;
ALTER TABLE audit_logs ADD CONSTRAINT audit_logs_apartment_id_fkey
  FOREIGN KEY (apartment_id) REFERENCES apartments(id) ON DELETE SET NULL;
-- Move door_code from buildings to intercoms
-- Run: psql -h <RDS_ENDPOINT> -U vidrom -d vidrom -f sql/003-move-door-code-to-intercoms.sql

-- 1. Add door_code column to intercoms
ALTER TABLE intercoms
  ADD COLUMN IF NOT EXISTS door_code VARCHAR(20);

-- 2. Older databases kept the code on buildings. Fresh schemas and databases
-- that already ran this migration do not have that column.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'buildings' AND column_name = 'door_code'
  ) THEN
    EXECUTE 'UPDATE intercoms i SET door_code = b.door_code
             FROM buildings b WHERE i.building_id = b.id AND i.door_code IS NULL';
  END IF;
END;
$$;

-- 3. Drop door_code from buildings
ALTER TABLE buildings DROP COLUMN IF EXISTS door_code;

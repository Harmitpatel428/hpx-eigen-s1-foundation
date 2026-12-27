-- Deleting a lead fails in production: PostgresError 42601, "INSERT has more expressions than target
-- columns". No migration creates a trigger, so one on "Lead" was made by hand; only a trigger can raise
-- this while a row is updated. Every trigger on "Lead" that runs on UPDATE is switched off, not
-- removed: its text stays in the database, and this turns it back on:
--   ALTER TABLE "Lead" ENABLE TRIGGER "<its name>";
-- A trigger that runs only on insert or delete is left alone. Where there is no such trigger this
-- changes nothing. No row or table is touched.
DO $$
DECLARE t record;
BEGIN
  FOR t IN
    SELECT tgname FROM pg_trigger
    WHERE tgrelid = '"Lead"'::regclass AND NOT tgisinternal AND (tgtype & 16) <> 0 -- 16: runs on UPDATE
  LOOP
    EXECUTE format('ALTER TABLE "Lead" DISABLE TRIGGER %I', t.tgname);
  END LOOP;
END $$;

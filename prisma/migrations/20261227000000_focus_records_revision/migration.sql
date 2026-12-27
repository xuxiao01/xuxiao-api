BEGIN;
-- Accounts with pre-existing history start at revision zero. No history rewrite.
CREATE TABLE "mianjing_focus_history_versions" (
  "user_id" INTEGER PRIMARY KEY REFERENCES "User"("id") ON DELETE CASCADE,
  "revision" BIGINT NOT NULL DEFAULT 0
);

CREATE FUNCTION mianjing_bump_focus_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- A cascading user deletion must not recreate its version row.
  INSERT INTO mianjing_focus_history_versions (user_id, revision)
  SELECT id, 1 FROM "User" WHERE id IN (OLD.user_id, NEW.user_id)
  ON CONFLICT (user_id) DO UPDATE
    SET revision = mianjing_focus_history_versions.revision + 1;
  RETURN NULL;
END;
$$;

CREATE TRIGGER mianjing_focus_history_change
AFTER INSERT OR UPDATE OR DELETE ON mianjing_focus_records
FOR EACH ROW EXECUTE FUNCTION mianjing_bump_focus_history();
COMMIT;

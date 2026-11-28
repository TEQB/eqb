-- Clear lock_expires_at alongside is_locked when an upload is published,
-- so timed-lock metadata doesn't linger on obligation-unlocked accounts.
CREATE OR REPLACE FUNCTION handle_question_published()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.status = 'published' AND (OLD.status IS NULL OR OLD.status != 'published') THEN
    UPDATE profiles
    SET
      last_upload_at = NOW(),
      is_locked = false,
      lock_reason = NULL,
      lock_expires_at = NULL
    WHERE id = NEW.uploaded_by;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

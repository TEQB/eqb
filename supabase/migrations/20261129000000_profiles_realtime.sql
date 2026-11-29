-- Broadcast profile changes (lock/unlock, level, name) over Supabase Realtime
-- so students see unlocks instantly without refreshing.
ALTER TABLE profiles REPLICA IDENTITY FULL;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE profiles;
  END IF;
END $$;

-- Add shared_course_requests to realtime publication so mobile browse tab
-- gets realtime updates for course join requests.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'shared_course_requests'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE shared_course_requests;
    END IF;
  END IF;
END $$;

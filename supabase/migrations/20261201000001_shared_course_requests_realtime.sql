-- Create shared_course_requests table if it doesn't exist (from 20260704120000_shared_course_votes.sql)
CREATE TABLE IF NOT EXISTS shared_course_requests (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  course_id UUID NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  programme_id UUID NOT NULL REFERENCES programmes(id) ON DELETE CASCADE,
  requester_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  action_type TEXT NOT NULL CHECK (action_type IN ('join', 'leave')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_shared_course_requests_course ON shared_course_requests(course_id);
CREATE INDEX IF NOT EXISTS idx_shared_course_requests_programme ON shared_course_requests(programme_id);
CREATE INDEX IF NOT EXISTS idx_shared_course_requests_status ON shared_course_requests(status);

-- Enable RLS if not already enabled
ALTER TABLE shared_course_requests ENABLE ROW LEVEL SECURITY;

-- Create shared_course_votes table if it doesn't exist
CREATE TABLE IF NOT EXISTS shared_course_votes (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  request_id UUID NOT NULL REFERENCES shared_course_requests(id) ON DELETE CASCADE,
  voter_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  vote TEXT NOT NULL CHECK (vote IN ('approve', 'reject')),
  created_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE(request_id, voter_id)
);

CREATE INDEX IF NOT EXISTS idx_shared_course_votes_request ON shared_course_votes(request_id);

ALTER TABLE shared_course_votes ENABLE ROW LEVEL SECURITY;

-- RLS policies (create if not exists via DROP IF EXISTS guard)
DROP POLICY IF EXISTS "Students can read their programme's requests" ON shared_course_requests;
CREATE POLICY "Students can read their programme's requests"
  ON shared_course_requests FOR SELECT
  TO authenticated
  USING (
    programme_id = (
      SELECT programme_id FROM profiles WHERE auth_user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS "Service role can insert requests" ON shared_course_requests;
CREATE POLICY "Service role can insert requests"
  ON shared_course_requests FOR INSERT
  TO service_role
  WITH CHECK (true);

DROP POLICY IF EXISTS "Service role can update requests" ON shared_course_requests;
CREATE POLICY "Service role can update requests"
  ON shared_course_requests FOR UPDATE
  TO service_role
  USING (true);

DROP POLICY IF EXISTS "Students can read votes for their programme's requests" ON shared_course_votes;
CREATE POLICY "Students can read votes for their programme's requests"
  ON shared_course_votes FOR SELECT
  TO authenticated
  USING (
    request_id IN (
      SELECT id FROM shared_course_requests
      WHERE programme_id = (
        SELECT programme_id FROM profiles WHERE auth_user_id = auth.uid()
      )
    )
  );

DROP POLICY IF EXISTS "Students can insert their own votes" ON shared_course_votes;
CREATE POLICY "Students can insert their own votes"
  ON shared_course_votes FOR INSERT
  TO authenticated
  WITH CHECK (
    voter_id = (SELECT id FROM profiles WHERE auth_user_id = auth.uid())
    AND request_id IN (
      SELECT id FROM shared_course_requests
      WHERE programme_id = (
        SELECT programme_id FROM profiles WHERE auth_user_id = auth.uid()
      )
      AND status = 'pending'
    )
  );

-- Add to realtime publication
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

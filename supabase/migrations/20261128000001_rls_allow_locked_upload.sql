-- Allow students to insert their own questions even while locked.
-- Uploading is the unlock mechanism (handle_question_published trigger sets
-- is_locked = false), so blocking INSERTs for locked users deadlocks the
-- obligation system. Timed locks (lock_expires_at) are unaffected — expired
-- locks are treated as unlocked by app-level checks.
DROP POLICY IF EXISTS "students_insert_questions" ON past_questions;
CREATE POLICY "students_insert_questions"
ON past_questions FOR INSERT
TO authenticated
WITH CHECK (
  is_super_admin()
  OR uploaded_by = (SELECT id FROM profiles WHERE auth_user_id = auth.uid())
);

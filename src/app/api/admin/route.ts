import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/service";
import { logger } from "@/lib/logger";
import { queryLogs, getLogStats } from "@/lib/db-logger";
import { GoogleGenerativeAI } from "@google/generative-ai";
import { withAuthRetry, serializeAuthError, isTransientAuthError } from "@/lib/supabase/admin-retry";
import { validateUUID } from "@/lib/utils";
import { sendEmail } from "@/lib/mailer";
import { broadcastSchema } from "@/lib/validations";
import { renderWelcomeEmail } from "@/lib/email-templates";
import { createNotification, notifyAdmins, notifyCourseStudents } from "@/lib/notifications";

async function assertAdmin() {
  const supabase = createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return null;
  const service = createServiceClient();
  const { data: rawProfile } = await service
    .from("profiles")
    .select("role")
    .eq("auth_user_id", user.id)
    .single();
  const profile = rawProfile as unknown as { role: string } | null;
  if (profile?.role !== "super_admin") return null;
  return { user, service, supabase };
}

export async function GET(req: NextRequest) {
  const start = Date.now();
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  try {
    const session = await assertAdmin();
    if (!session) {
      logger.warn({ event: "admin.unauthorized", message: "Unauthorized admin GET", ip, path: req.nextUrl.pathname });
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const { service } = session;
    const action = req.nextUrl.searchParams.get("action");

    switch (action) {
      case "stats": {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const [{ count: total }, { count: published }, { count: suspended }, { count: students }, { count: pending }, { count: todayUploads }, { count: totalFlags }, { count: totalSolutions }] = await Promise.all([
          service.from("past_questions").select("*", { count: "exact", head: true }),
          service.from("past_questions").select("*", { count: "exact", head: true }).eq("status", "published"),
          service.from("past_questions").select("*", { count: "exact", head: true }).eq("status", "suspended"),
          service.from("profiles").select("*", { count: "exact", head: true }).eq("role", "student"),
          service.from("past_questions").select("*", { count: "exact", head: true }).eq("status", "pending_review"),
          service.from("past_questions").select("*", { count: "exact", head: true }).gte("created_at", today.toISOString()),
          service.from("flags").select("*", { count: "exact", head: true }),
          service.from("solutions").select("*", { count: "exact", head: true }),
        ]);
        const flagRate = total && total > 0 ? ((totalFlags ?? 0) / total) * 100 : 0;

        const { data: rawCourses } = await service
          .from("past_questions")
          .select("course_id, courses!inner(code)")
          .eq("status", "published");
        const courseCounts: Record<string, { code: string; count: number }> = {};
        if (rawCourses) {
          for (const row of rawCourses as unknown as Array<{ course_id: string; courses: { code: string } }>) {
            const code = row.courses?.code || row.course_id.slice(0, 8);
            if (!courseCounts[code]) courseCounts[code] = { code, count: 0 };
            courseCounts[code].count++;
          }
        }
        const topCourses = Object.values(courseCounts).sort((a, b) => b.count - a.count).slice(0, 5);

        const { data: rawUploads } = await service
          .from("past_questions")
          .select("uploaded_by, profiles!inner(full_name)")
          .eq("status", "published");
        const studentCounts: Record<string, { name: string; count: number }> = {};
        if (rawUploads) {
          for (const row of rawUploads as unknown as Array<{ uploaded_by: string; profiles: { full_name: string } }>) {
            const name = row.profiles?.full_name || "Unknown";
            if (!studentCounts[name]) studentCounts[name] = { name, count: 0 };
            studentCounts[name].count++;
          }
        }
        const topStudents = Object.values(studentCounts).sort((a, b) => b.count - a.count).slice(0, 5);

        const { data: rawFlagCourses } = await service
          .from("past_questions")
          .select("id, flag_count, courses!inner(code)")
          .eq("status", "published");
        const flagRates: Record<string, { code: string; total: number; flags: number }> = {};
        if (rawFlagCourses) {
          for (const row of rawFlagCourses as unknown as Array<{ id: string; flag_count: number; courses: { code: string } }>) {
            const code = row.courses?.code || "?";
            if (!flagRates[code]) flagRates[code] = { code, total: 0, flags: 0 };
            flagRates[code].total++;
            flagRates[code].flags += row.flag_count;
          }
        }
        const flaggedCourses = Object.values(flagRates).map((c) => ({ code: c.code, rate: c.total > 0 ? (c.flags / c.total) * 100 : 0 })).sort((a, b) => b.rate - a.rate).slice(0, 5);

        const weeks: { week: string; count: number }[] = [];
        for (let i = 7; i >= 0; i--) {
          const ws = new Date();
          ws.setDate(ws.getDate() - ws.getDay() - i * 7);
          ws.setHours(0, 0, 0, 0);
          const we = new Date(ws);
          we.setDate(we.getDate() + 7);
          const { count } = await service.from("past_questions").select("*", { count: "exact", head: true }).gte("created_at", ws.toISOString()).lt("created_at", we.toISOString());
          weeks.push({ week: `${ws.getMonth() + 1}/${ws.getDate()}`, count: count ?? 0 });
        }

        return NextResponse.json({
          stats: { totalQuestions: total ?? 0, publishedQuestions: published ?? 0, suspendedQuestions: suspended ?? 0, totalStudents: students ?? 0, pendingReview: pending ?? 0, uploadsToday: todayUploads ?? 0, totalSolutions: totalSolutions ?? 0, flagRate },
          topCourses,
          topStudents,
          flaggedCourses,
          weeklyTrend: weeks,
        });
      }

      case "courses": {
        const { data: list } = await service.from("courses").select("id, code, title, level, scope, programme_id").order("code");
        return NextResponse.json({ courses: list ?? [] });
      }

      case "student-stats": {
        const [{ count: totalStudents }, { count: activeStudents }, { count: lockedStudents }] = await Promise.all([
          service.from("profiles").select("*", { count: "exact", head: true }).eq("role", "student"),
          service.from("profiles").select("*", { count: "exact", head: true }).eq("role", "student").eq("is_locked", false),
          service.from("profiles").select("*", { count: "exact", head: true }).eq("role", "student").eq("is_locked", true),
        ]);

        const { data: levelData } = await service
          .from("profiles")
          .select("current_level")
          .eq("role", "student")
          .not("current_level", "is", null);

        const levelCounts: Record<number, number> = {};
        if (levelData) {
          for (const r of levelData as Array<{ current_level: number }>) {
            const lvl = r.current_level;
            levelCounts[lvl] = (levelCounts[lvl] || 0) + 1;
          }
        }

        return NextResponse.json({
          total: totalStudents ?? 0,
          active: activeStudents ?? 0,
          locked: lockedStudents ?? 0,
          levels: levelCounts,
        });
      }

      case "queue": {
        const { data: raw } = await service
          .from("past_questions")
          .select("id, course_id, year, semester, exam_type, file_type, courses(code), status, created_at")
          .in("status", ["pending_review", "suspended"])
          .order("created_at", { ascending: false });
        return NextResponse.json({ questions: raw ?? [] });
      }

      case "list-all-questions": {
        const status = req.nextUrl.searchParams.get("status");
        const programmeId = req.nextUrl.searchParams.get("programme_id");
        const level = req.nextUrl.searchParams.get("level");
        const year = req.nextUrl.searchParams.get("year");
        const semester = req.nextUrl.searchParams.get("semester");
        const examType = req.nextUrl.searchParams.get("exam_type");
        const sort = req.nextUrl.searchParams.get("sort");
        const search = req.nextUrl.searchParams.get("search");
        const page = parseInt(req.nextUrl.searchParams.get("page") || "1");
        const pageSize = 20;
        const offset = (page - 1) * pageSize;

        let query = service
          .from("past_questions")
          .select(`
            id, course_id, year, semester, exam_type, level, file_url, file_type, status, flag_count, created_at,
            courses!inner(code, title, level, programme_id, programme:programme_id(id, name)),
            profiles!inner(full_name, auth_user_id)
          `, { count: "exact" });

        if (status && status !== "all") {
          query = query.eq("status", status);
        }
        if (programmeId) {
          query = query.eq("courses.programme_id", programmeId);
        }
        if (level) {
          query = query.eq("courses.level", parseInt(level));
        }
        if (year) {
          query = query.eq("year", parseInt(year));
        }
        if (semester) {
          query = query.eq("semester", semester);
        }
        if (examType) {
          query = query.eq("exam_type", examType);
        }
        if (search) {
          const cleanSearch = search.replace(/[%_]/g, "").slice(0, 100);
          query = query.or(`courses.code.ilike.%${cleanSearch}%,courses.title.ilike.%${cleanSearch}%`);
        }

        const { data: rawQuestions, count, error } = await query
          .order("created_at", { ascending: sort === "oldest" })
          .range(offset, offset + pageSize - 1);

        if (error) {
          logger.error({ event: "admin.list_all_questions_error", message: "Failed to list questions", error: error.message });
          return NextResponse.json({ error: "Failed to load questions" }, { status: 500 });
        }

        const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
        const questionsWithUrls = (rawQuestions ?? []).map((q: Record<string, unknown>) => ({
          ...q,
          file_url: q.file_url ? `${supabaseUrl}/storage/v1/object/public/approved/${q.file_url}` : null,
        }));

        const authUserIds = Array.from(
          new Set(
            (questionsWithUrls as Array<{ profiles?: { auth_user_id: string } }>)
              .map((q) => q.profiles?.auth_user_id)
              .filter(Boolean),
          ),
        ) as string[];
        const emailMap = new Map<string, string>();
        if (authUserIds.length > 0) {
          const result = await service.auth.admin.listUsers({ perPage: 1000 });
          if (result.data?.users) {
            for (const u of result.data.users) {
              if (u.id && u.email) emailMap.set(u.id, u.email);
            }
          }
        }

        const questionsWithEmail = (questionsWithUrls as Array<Record<string, unknown>>).map((q) => {
          const profile = q.profiles as Record<string, unknown> | undefined;
          const authUid = profile?.auth_user_id as string | undefined;
          return {
            ...q,
            uploader_email: authUid ? emailMap.get(authUid) || null : null,
          };
        });

        const deptIds = Array.from(
          new Set(
            (questionsWithEmail as Array<{ courses?: { programme_id: string } }>)
              .map((q) => q.courses?.programme_id)
              .filter(Boolean),
          ),
        ) as string[];
        const { data: deptRows } = await service
          .from("programmes")
          .select("id, name")
          .in("id", deptIds.length > 0 ? deptIds : ["none"]);
        const programmeMap = new Map((deptRows ?? []).map((d: { id: string; name: string }) => [d.id, d.name]));

        const questionsWithProgramme = (questionsWithEmail as never as Array<Record<string, unknown>>).map((q) => {
          const course = q.courses as Record<string, unknown> | undefined;
          const programmeName = course?.programme_id ? programmeMap.get(course.programme_id as string) || "" : "";
          return {
            ...q,
            programme_name: programmeName,
            courses: course ? { ...course, programme: { name: programmeName } } : null,
          };
        });

        return NextResponse.json({
          questions: questionsWithProgramme,
          total: count ?? 0,
          page,
          pageSize,
          totalPages: Math.ceil((count ?? 0) / pageSize),
        });
      }

      case "question-pages": {
        const questionId = req.nextUrl.searchParams.get("question_id");
        if (!questionId || !validateUUID(questionId)) {
          return NextResponse.json({ error: "Valid question_id required" }, { status: 400 });
        }
        const { data: pages } = await (service as any)
          .from("past_question_pages")
          .select("id, page_number, file_url, file_type")
          .eq("question_id", questionId)
          .order("page_number", { ascending: true });
        return NextResponse.json({ pages: pages ?? [] });
      }

      case "question-filter-options": {
        const { data: rows } = await service
          .from("past_questions")
          .select("year")
          .not("year", "is", null);
        const years = Array.from(
          new Set((rows ?? []).map((r: { year: number }) => r.year).filter(Boolean)),
        ).sort((a: number, b: number) => b - a);
        return NextResponse.json({ years });
      }

      case "students": {
        const facultyFilter = req.nextUrl.searchParams.get("faculty_id");
        const programmeFilter = req.nextUrl.searchParams.get("programme_id");
        const levelFilter = req.nextUrl.searchParams.get("level");
        const statusFilter = req.nextUrl.searchParams.get("status");
        const search = req.nextUrl.searchParams.get("search");
        const page = Math.max(1, parseInt(req.nextUrl.searchParams.get("page") || "1", 10));
        const pageSize = 20;
        const offset = (page - 1) * pageSize;

        // Lazy-clear expired timed locks so they show as active again
        await service
          .from("profiles")
          .update({ is_locked: false, lock_reason: null, lock_expires_at: null } as never)
          .eq("is_locked", true)
          .not("lock_expires_at", "is", null)
          .lt("lock_expires_at", new Date().toISOString());

        let programmeIds: string[] | undefined;
        if (facultyFilter && validateUUID(facultyFilter)) {
          const { data: programmes } = await service
            .from("programmes")
            .select("id")
            .eq("faculty_id", facultyFilter);
          programmeIds = (programmes ?? []).map((p: unknown) => (p as { id: string }).id);
          if (programmeIds.length === 0) {
            return NextResponse.json({ students: [] });
          }
        }

        let query = service
          .from("profiles")
          .select("id, full_name, matric_number, is_locked, lock_expires_at, lock_reason, current_level, created_at, programme_id", { count: "exact" })
          .eq("role", "student");

        if (statusFilter === "locked") {
          query = query.eq("is_locked", true);
        } else if (statusFilter === "active") {
          query = query.eq("is_locked", false);
        }

        if (programmeIds && programmeIds.length > 0) {
          query = query.in("programme_id", programmeIds);
        }
        if (programmeFilter && validateUUID(programmeFilter)) {
          query = query.eq("programme_id", programmeFilter);
        }
        if (levelFilter) {
          const ln = parseInt(levelFilter);
          if (!isNaN(ln)) query = query.eq("current_level", ln);
        }
        if (search) {
          query = query.or(`full_name.ilike.%${search}%,matric_number.ilike.%${search}%`);
        }

        const { data: raw, count } = await query
          .order("created_at", { ascending: false })
          .range(offset, offset + pageSize - 1);

        // Build programme/faculty lookup map
        const programmeIdsToFetch = Array.from(new Set((raw ?? []).map((r: unknown) => (r as { programme_id: string }).programme_id).filter(Boolean)));
        const progMap = new Map<string, { name: string; faculty_name: string }>();
        if (programmeIdsToFetch.length > 0) {
          const { data: progData } = await service
            .from("programmes")
            .select("id, name, faculties!inner(name)")
            .in("id", programmeIdsToFetch);
          for (const p of (progData ?? []) as unknown as Array<{ id: string; name: string; faculties: { name: string } }>) {
            progMap.set(p.id, { name: p.name, faculty_name: p.faculties?.name || "" });
          }
        }

        const students = (raw ?? []).map((r: unknown) => {
          const s = r as { id: string; full_name: string; matric_number: string; is_locked: boolean; lock_expires_at: string | null; lock_reason: string | null; current_level: number; created_at: string; programme_id: string | null };
          const prog = s.programme_id ? progMap.get(s.programme_id) : null;
          return {
            id: s.id,
            full_name: s.full_name,
            matric_number: s.matric_number,
            is_locked: s.is_locked,
            lock_expires_at: s.lock_expires_at,
            lock_reason: s.lock_reason,
            current_level: s.current_level,
            created_at: s.created_at,
            programme_id: s.programme_id,
            programme_name: prog?.name || null,
            faculty_name: prog?.faculty_name || null,
          };
        });
        return NextResponse.json({
          students,
          total: count ?? 0,
          page,
          pageSize,
          totalPages: Math.ceil((count ?? 0) / pageSize),
        });
      }

      case "pending-count": {
        const { count } = await service
          .from("past_questions")
          .select("*", { count: "exact", head: true })
          .eq("status", "pending_review");
        return NextResponse.json({ count: count ?? 0 });
      }

      case "faculties": {
        const { data: list } = await service.from("faculties").select("id, name, slug").order("name");
        return NextResponse.json({ faculties: list ?? [] });
      }

      case "programmes": {
        const { data: list } = await service
          .from("programmes")
          .select("id, name, faculty_id, faculties!inner(name)")
          .order("name") as never;
        const programmes = (list as unknown as { id: string; name: string; faculty_id: string; faculties: { name: string } }[] | null) ?? [];
        return NextResponse.json({
          programmes: programmes.map((d) => ({ id: d.id, name: d.name, faculty_id: d.faculty_id, faculty_name: d.faculties?.name || "" })),
        });
      }

      case "list-programmes": {
        const { data: programmeList } = await service
          .from("programmes")
          .select("id, name")
          .order("name");
        return NextResponse.json({ programmes: programmeList ?? [] });
      }

      case "list-courses": {
        const { data: courses } = await service
          .from("courses")
          .select("id, code, title, level, scope, programme_id, created_at, programme_courses(programme_id, programmes!inner(id, name))")
          .order("code");
        return NextResponse.json({ courses: courses ?? [] });
      }

      case "list-admins": {
        const { data: adminProfiles } = await service
          .from("profiles")
          .select("id, auth_user_id, full_name, created_at")
          .eq("role", "super_admin")
          .order("created_at");
        const { data: authUsers } = await service.auth.admin.listUsers({ perPage: 1000 });
        const emailMap = new Map<string, string>();
        if (authUsers?.users) {
          for (const u of authUsers.users) {
            if (u.email) emailMap.set(u.id, u.email);
          }
        }
        const admins = (adminProfiles ?? []).map((p) => {
          const profile = p as unknown as { id: string; auth_user_id: string; full_name: string; created_at: string };
          return { id: profile.id, full_name: profile.full_name, email: emailMap.get(profile.auth_user_id) || "Unknown", created_at: profile.created_at };
        });
        return NextResponse.json({ admins });
      }

      case "question-solutions": {
        const questionId = req.nextUrl.searchParams.get("question_id");
        if (!questionId || !validateUUID(questionId)) {
          return NextResponse.json({ error: "Valid question_id required" }, { status: 400 });
        }
        const { data: rawSolutions } = await service
          .from("solutions")
          .select(`
            id, body, file_url, created_at, upvotes, downvotes,
            rating_sum, rating_count,
            submitted_by,
            profiles!inner(full_name, auth_user_id)
          `)
          .eq("question_id", questionId)
          .order("created_at", { ascending: false });

        const solutions = (rawSolutions ?? []) as unknown as Array<{
          id: string; body: string | null; file_url: string | null; created_at: string;
          upvotes: number; downvotes: number; rating_sum: number; rating_count: number;
          submitted_by: string;
          profiles: { full_name: string; auth_user_id: string };
        }>;

        const authUserIds = Array.from(new Set(solutions.map((s) => s.profiles?.auth_user_id).filter(Boolean))) as string[];
        const authorEmailMap = new Map<string, string>();
        if (authUserIds.length > 0) {
          const result = await service.auth.admin.listUsers({ perPage: 1000 });
          if (result.data?.users) {
            for (const u of result.data.users) {
              if (u.id && u.email) authorEmailMap.set(u.id, u.email);
            }
          }
        }

        return NextResponse.json({
          solutions: solutions.map((s) => ({
            id: s.id,
            body: s.body,
            file_url: s.file_url,
            created_at: s.created_at,
            upvotes: s.upvotes,
            downvotes: s.downvotes,
            rating_sum: s.rating_sum,
            rating_count: s.rating_count,
            submitted_by: s.submitted_by,
            author_name: s.profiles?.full_name || "Unknown",
            author_email: authorEmailMap.get(s.profiles?.auth_user_id) || null,
          })),
        });
      }

      case "list-solutions": {
        const solStatus = req.nextUrl.searchParams.get("status");
        const solSearch = req.nextUrl.searchParams.get("search");
        const solProgramme = req.nextUrl.searchParams.get("programme_id");
        const solPage = parseInt(req.nextUrl.searchParams.get("page") || "1");
        const solPageSize = 20;
        const solOffset = (solPage - 1) * solPageSize;

        let solQuery = service
          .from("solutions")
          .select(`
            id, body, file_url, upvotes, downvotes, rating_sum, rating_count, status, created_at,
            submitted_by,
            profiles!inner(full_name, auth_user_id),
            question_id,
            past_questions!inner(
              id, course_id, year, semester, exam_type,
              courses!inner(code, title, level)
            )
          `, { count: "exact" });

        if (solStatus && solStatus !== "all") {
          solQuery = solQuery.eq("status", solStatus);
        }
        if (solSearch) {
          solQuery = solQuery.ilike("past_questions.courses.code", `%${solSearch.replace(/[%_]/g, "").slice(0, 100)}%`);
        }

        const { data: rawSols, count: solCount, error: solErr } = await (solQuery
          .order("created_at", { ascending: false })
          .range(solOffset, solOffset + solPageSize - 1) as any);

        if (solErr) {
          logger.error({ event: "admin.list_solutions_error", message: "Failed to list solutions", error: (solErr as any)?.message });
          return NextResponse.json({ error: "Failed to load solutions" }, { status: 500 });
        }

        const solAuthIds = Array.from(
          new Set(
            ((rawSols ?? []) as Array<{ profiles?: { auth_user_id: string } }>)
              .map((s) => s.profiles?.auth_user_id)
              .filter(Boolean),
          ),
        ) as string[];
        const solEmailMap = new Map<string, string>();
        if (solAuthIds.length > 0) {
          const result = await service.auth.admin.listUsers({ perPage: 1000 });
          if (result.data?.users) {
            for (const u of result.data.users) {
              if (u.id && u.email) solEmailMap.set(u.id, u.email);
            }
          }
        }

        const solutions = (rawSols ?? []).map((s: Record<string, unknown>) => {
          const profile = s.profiles as Record<string, unknown> | undefined;
          const authUid = profile?.auth_user_id as string | undefined;
          const pg = s.past_questions as Record<string, unknown> | undefined;
          const course = pg?.courses as Record<string, unknown> | undefined;
          return {
            id: s.id,
            body: s.body,
            file_url: s.file_url,
            upvotes: s.upvotes,
            downvotes: s.downvotes,
            rating_sum: s.rating_sum,
            rating_count: s.rating_count,
            status: s.status,
            created_at: s.created_at,
            submitted_by: s.submitted_by,
            author_name: profile?.full_name || "Unknown",
            author_email: authUid ? solEmailMap.get(authUid) || null : null,
            question_id: s.question_id,
            course_code: course?.code || "-",
            course_title: course?.title || "-",
            course_level: course?.level || null,
            year: pg?.year || null,
            semester: pg?.semester || null,
            exam_type: pg?.exam_type || null,
          };
        });

        return NextResponse.json({
          solutions,
          total: solCount ?? 0,
          page: solPage,
          pageSize: solPageSize,
          totalPages: Math.ceil((solCount ?? 0) / solPageSize),
        });
      }

      case "solution-stats": {
        const [{ count: solTotal }, { count: solPublished }, { count: solPending }, { count: solRejected }] = await Promise.all([
          service.from("solutions").select("*", { count: "exact", head: true }),
          service.from("solutions").select("*", { count: "exact", head: true }).eq("status", "published"),
          service.from("solutions").select("*", { count: "exact", head: true }).eq("status", "pending_review"),
          service.from("solutions").select("*", { count: "exact", head: true }).eq("status", "rejected"),
        ]);
        return NextResponse.json({
          total: solTotal ?? 0,
          published: solPublished ?? 0,
          pending_review: solPending ?? 0,
          rejected: solRejected ?? 0,
        });
      }

      case "admin-stats": {
        const [{ count: totalAdmins }] = await Promise.all([
          service.from("profiles").select("*", { count: "exact", head: true }).eq("role", "super_admin"),
        ]);
        return NextResponse.json({ totalAdmins: totalAdmins ?? 0 });
      }

      case "course-stats": {
        const [{ count: totalCourses }, { count: deptCourses }, { count: sharedCourses }, { count: generalCourses }] = await Promise.all([
          service.from("courses").select("*", { count: "exact", head: true }),
          service.from("courses").select("*", { count: "exact", head: true }).eq("scope", "departmental"),
          service.from("courses").select("*", { count: "exact", head: true }).eq("scope", "shared"),
          service.from("courses").select("*", { count: "exact", head: true }).eq("scope", "general"),
        ]);
        return NextResponse.json({
          total: totalCourses ?? 0,
          departmental: deptCourses ?? 0,
          shared: sharedCourses ?? 0,
          general: generalCourses ?? 0,
        });
      }

      case "broadcast-stats": {
        const [{ count: totalBroadcasts }] = await Promise.all([
          (service as any).from("broadcasts").select("*", { count: "exact", head: true }),
        ]);
        return NextResponse.json({ total: totalBroadcasts ?? 0 });
      }

      case "log-today-stats": {
        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);
        const [{ count: todayEvents }] = await Promise.all([
          (service as any).from("activity_logs").select("*", { count: "exact", head: true }).gte("created_at", todayStart.toISOString()).lte("created_at", new Date().toISOString()),
        ]);
        return NextResponse.json({ todayEvents: todayEvents ?? 0 });
      }

      case "list-logs": {
        const isExport = req.nextUrl.searchParams.get("export") === "true";
        const page = parseInt(req.nextUrl.searchParams.get("page") || "1", 10);
        const limit = isExport
          ? Math.min(parseInt(req.nextUrl.searchParams.get("limit") || "10000", 10), 50000)
          : Math.min(parseInt(req.nextUrl.searchParams.get("limit") || "50", 10), 200);
        const level = req.nextUrl.searchParams.get("level") || undefined;
        const event = req.nextUrl.searchParams.get("event") || undefined;
        const userId = req.nextUrl.searchParams.get("userId") || undefined;
        const userEmail = req.nextUrl.searchParams.get("userEmail") || undefined;
        const ip = req.nextUrl.searchParams.get("ip") || undefined;
        const dateFrom = req.nextUrl.searchParams.get("dateFrom") || undefined;
        const dateTo = req.nextUrl.searchParams.get("dateTo") || undefined;
        const search = req.nextUrl.searchParams.get("search") || undefined;

        const { logs, total } = await queryLogs({
          page, limit, level, event, userId, userEmail, ip, dateFrom, dateTo, search,
          excludeEventPrefix: "admin.",
          excludePathPrefix: "/admin/",
        });
        return NextResponse.json({ logs, total, page, limit });
      }

      case "log-stats": {
        const stats = await getLogStats();
        const [{ data: dailyQuestions }, { data: dailySolutions }, { data: dailySignups }] = await Promise.all([
          service.from("past_questions").select("created_at").gte("created_at", new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()),
          service.from("solutions").select("created_at").gte("created_at", new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()),
          service.from("profiles").select("created_at").eq("role", "student").gte("created_at", new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()),
        ]);

        const makeDayMap = () => {
          const m: Record<string, number> = {};
          for (let i = 29; i >= 0; i--) {
            const d = new Date(); d.setDate(d.getDate() - i);
            m[d.toISOString().slice(0, 10)] = 0;
          }
          return m;
        };

        const questionsByDay = makeDayMap();
        const solutionsByDay = makeDayMap();
        const signupsByDay = makeDayMap();

        for (const q of (dailyQuestions ?? []) as { created_at: string }[]) {
          const key = q.created_at?.slice(0, 10);
          if (key && key in questionsByDay) questionsByDay[key]++;
        }
        for (const s of (dailySolutions ?? []) as { created_at: string }[]) {
          const key = s.created_at?.slice(0, 10);
          if (key && key in solutionsByDay) solutionsByDay[key]++;
        }
        for (const p of (dailySignups ?? []) as { created_at: string }[]) {
          const key = p.created_at?.slice(0, 10);
          if (key && key in signupsByDay) signupsByDay[key]++;
        }

        return NextResponse.json({
          stats,
          dailyQuestions: Object.entries(questionsByDay).map(([date, count]) => ({ date, count })),
          dailySolutions: Object.entries(solutionsByDay).map(([date, count]) => ({ date, count })),
          dailySignups: Object.entries(signupsByDay).map(([date, count]) => ({ date, count })),
        });
      }

      case "list-broadcast-recipients": {
        const facultyFilter = req.nextUrl.searchParams.get("faculty_id") || null;
        const programmeFilter = req.nextUrl.searchParams.get("programme_id") || null;
        const levelFilter = req.nextUrl.searchParams.get("level") ? parseInt(req.nextUrl.searchParams.get("level")!) : null;
        const studentIdsParam = req.nextUrl.searchParams.get("student_ids") || null;

        // Resolve faculty filter to programme IDs (more reliable than join filtering)
        let programmeIds: string[] | undefined;
        if (facultyFilter && validateUUID(facultyFilter)) {
          const { data: programmes } = await service
            .from("programmes")
            .select("id")
            .eq("faculty_id", facultyFilter);
          programmeIds = (programmes ?? []).map((p: unknown) => (p as { id: string }).id);
          if (programmeIds.length === 0) {
            return NextResponse.json({ total: 0, students: [] });
          }
        }

        // Handle individual student IDs
        let selectedStudentIds: string[] | undefined;
        if (studentIdsParam) {
          const rawIds = studentIdsParam.split(",").map((s) => s.trim()).filter(Boolean);
          selectedStudentIds = rawIds.filter((id) => validateUUID(id));
          if (selectedStudentIds.length === 0) {
            return NextResponse.json({ total: 0, students: [] });
          }
        }

        // Count query (simple, no joins needed since we resolved IDs)
        let countQuery = service
          .from("profiles")
          .select("id", { count: "exact", head: true })
          .eq("role", "student");

        if (selectedStudentIds) {
          countQuery = countQuery.in("id", selectedStudentIds);
        } else {
          if (programmeIds) countQuery = countQuery.in("programme_id", programmeIds);
          if (programmeFilter) countQuery = countQuery.eq("programme_id", programmeFilter);
          if (levelFilter) countQuery = countQuery.eq("current_level", levelFilter);
        }

        const { count } = await countQuery;
        const totalCount = count ?? 0;

        // Preview query with joins for display
        let previewQuery = service
          .from("profiles")
          .select("id, full_name, matric_number, current_level, programme_id, programmes!inner(name, faculties!inner(name))")
          .eq("role", "student");

        if (selectedStudentIds) {
          previewQuery = previewQuery.in("id", selectedStudentIds);
        } else {
          if (programmeIds) previewQuery = previewQuery.in("programme_id", programmeIds);
          if (programmeFilter) previewQuery = previewQuery.eq("programme_id", programmeFilter);
          if (levelFilter) previewQuery = previewQuery.eq("current_level", levelFilter);
        }

        const { data: rawPreview } = await previewQuery
          .order("created_at", { ascending: false })
          .limit(20);

        const students = ((rawPreview ?? []) as Array<{
          id: string; full_name: string; matric_number: string; current_level: number;
          programme_id: string; programmes: { name: string; faculties: { name: string } };
        }>).map((s) => ({
          id: s.id,
          full_name: s.full_name,
          matric_number: s.matric_number,
          current_level: s.current_level,
          programme_name: s.programmes?.name || "Unknown",
          faculty_name: s.programmes?.faculties?.name || "Unknown",
        }));

        return NextResponse.json({ total: totalCount, students });
      }

      case "list-broadcasts": {
        const { data: raw } = await (service as any)
          .from("broadcasts")
          .select("id, subject, recipient_count, success_count, failure_count, status, created_at, sent_at, sent_by, error_log")
          .order("created_at", { ascending: false })
          .limit(50);

        const broadcasts = (raw ?? []) as Array<{
          id: string; subject: string; recipient_count: number; success_count: number;
          failure_count: number; status: string; created_at: string | null; sent_at: string | null; sent_by: string; error_log: string | null;
        }>;

        const profileIds = Array.from(new Set(broadcasts.map((b) => b.sent_by)));
        let profileRows: unknown[] = [];
        if (profileIds.length > 0) {
          const { data } = await service
            .from("profiles")
            .select("id, full_name")
            .in("id", profileIds);
          profileRows = (data as unknown[] | null) ?? [];
        }
        const profiles = profileRows as Array<{ id: string; full_name: string }>;
        const nameMap = new Map(profiles.map((p) => [p.id, p.full_name]));

        return NextResponse.json({
          broadcasts: broadcasts.map((b) => ({
            ...b,
            sent_by_name: nameMap.get(b.sent_by) || "Unknown",
          })),
        });
      }

      case "list-announcements": {
        const { data: raw } = await (service as any)
          .from("announcements")
          .select("id, title, body, display_type, duration_type, duration_value, is_active, created_at, expires_at, created_by")
          .order("created_at", { ascending: false })
          .limit(100);

        const announcements = (raw ?? []) as Array<{
          id: string; title: string; body: string; display_type: string;
          duration_type: string; duration_value: number; is_active: boolean;
          created_at: string | null; expires_at: string | null; created_by: string | null;
        }>;

        const creatorIds = Array.from(new Set(announcements.map((a) => a.created_by).filter(Boolean) as string[]));
        let creatorNames = new Map<string, string>();
        if (creatorIds.length > 0) {
          const { data } = await service.from("profiles").select("id, full_name").in("id", creatorIds);
          creatorNames = new Map(((data ?? []) as Array<{ id: string; full_name: string }>).map((p) => [p.id, p.full_name]));
        }

        const announcementIds = announcements.map((a) => a.id);
        const readCounts = new Map<string, number>();
        if (announcementIds.length > 0) {
          const { data: reads } = await (service as any)
            .from("announcement_reads")
            .select("announcement_id")
            .in("announcement_id", announcementIds);
          for (const r of (reads ?? []) as Array<{ announcement_id: string }>) {
            readCounts.set(r.announcement_id, (readCounts.get(r.announcement_id) ?? 0) + 1);
          }
        }

        return NextResponse.json({
          announcements: announcements.map((a) => ({
            ...a,
            created_by_name: a.created_by ? creatorNames.get(a.created_by) ?? "Unknown" : "—",
            seen_count: readCounts.get(a.id) ?? 0,
          })),
        });
      }

      case "onboarding-email": {
        const { data: raw } = await service
          .from("platform_settings")
          .select("welcome_email_enabled, welcome_email_subject, welcome_email_body, welcome_email_html")
          .single();
        const s = raw as unknown as {
          welcome_email_enabled: boolean | null;
          welcome_email_subject: string | null;
          welcome_email_body: string | null;
          welcome_email_html: string | null;
        } | null;
        return NextResponse.json({
          welcome_email_enabled: s?.welcome_email_enabled ?? true,
          welcome_email_subject: s?.welcome_email_subject ?? "",
          welcome_email_body: s?.welcome_email_body ?? "",
          welcome_email_html: s?.welcome_email_html ?? "",
        });
      }

      default:
        logger.warn({ event: "admin.unknown_action", message: "Unknown admin GET action", ip, metadata: { action } });
        return NextResponse.json({ error: "Unknown action" }, { status: 400 });
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    logger.error({ event: "admin.get_error", message: "Admin GET API error", error: msg, durationMs: Date.now() - start });
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const start = Date.now();
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";

  try {
    const session = await assertAdmin();
    if (!session) {
      logger.warn({ event: "admin.unauthorized", message: "Unauthorized admin API call", ip, path: req.nextUrl.pathname });
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const { user, service } = session;

    let action = req.nextUrl.searchParams.get("action");
    let jsonBody: Record<string, unknown> | null = null;
    const contentType = req.headers.get("content-type") || "";

    if (contentType.includes("application/json")) {
      jsonBody = await req.json();
      if (!action && jsonBody?.action) {
        action = jsonBody.action as string;
      }
    }

    let formData: FormData;
    try {
      formData = await req.formData();
    } catch {
      formData = new FormData();
    }

    switch (action) {
      case "seed-faculty": {
        const name = formData.get("name") as string;
        if (!name) {
          return NextResponse.json({ error: "Name required" }, { status: 400 });
        }
        const slug = name.toLowerCase().replace(/\s+/g, "-");
        const { error } = await service.from("faculties").insert({ name, slug } as never);
        if (error) throw error;
        logger.info({ event: "admin.seed_faculty", message: "Faculty seeded", userId: user.id, metadata: { name } });
        return NextResponse.json({ success: true });
      }

      case "seed-programme": {
        const name = formData.get("name") as string;
        const faculty_id = formData.get("faculty_id") as string;
        if (!name || !faculty_id || !validateUUID(faculty_id)) {
          return NextResponse.json(
            { error: "Name and valid faculty_id required" },
            { status: 400 },
          );
        }
        const slug = name.toLowerCase().replace(/\s+/g, "-");
        const { error } = await service
          .from("programmes")
          .insert({ name, slug, faculty_id } as never);
        if (error) throw error;
        logger.info({ event: "admin.seed_programme", message: "Programme seeded", userId: user.id, metadata: { name, faculty_id } });
        return NextResponse.json({ success: true });
      }

      case "seed-course": {
        const code = formData.get("code") as string;
        const title = formData.get("title") as string;
        const programme_id = formData.get("programme_id") as string;
        const level = parseInt(formData.get("level") as string);
        const scope = (formData.get("scope") as string) || "departmental";
        const link_dept_ids = formData.getAll("link_dept_ids") as string[];
        if (!code || !title || !level) {
          return NextResponse.json(
            { error: "All course fields required" },
            { status: 400 },
          );
        }
        const insertData: Record<string, unknown> = { code, title, level, scope };
        if (programme_id) insertData.programme_id = programme_id;
        const { data: newCourse, error } = await service
          .from("courses")
          .insert(insertData as never)
          .select("id")
          .single();
        if (error) throw error;
        const courseId = (newCourse as unknown as { id: string } | null)?.id;
        if (scope === "shared" && link_dept_ids.length > 0 && courseId) {
          const links = link_dept_ids.map((did: string) => ({
            programme_id: did,
            course_id: courseId,
          }));
          await service.from("programme_courses").insert(links as never);
        }
        logger.info({ event: "admin.seed_course", message: "Course seeded", userId: user.id, metadata: { code, title } });
        return NextResponse.json({ success: true });
      }

      case "restore-question": {
        const id = formData.get("id") as string;
        if (!id || !validateUUID(id)) {
          return NextResponse.json({ error: "Invalid question ID" }, { status: 400 });
        }
        const { data: restoreQuestion } = await service
          .from("past_questions")
          .select("uploaded_by, course_id")
          .eq("id", id)
          .single();
        const restoreQ = restoreQuestion as unknown as { uploaded_by: string; course_id: string } | null;
        const { error } = await service
          .from("past_questions")
          .update({ status: "published" } as never)
          .eq("id", id);
        if (error) throw error;
        logger.info({ event: "admin.restore_question", message: "Question restored", userId: user.id, metadata: { questionId: id } });
        if (restoreQ) {
          createNotification({
            user_id: restoreQ.uploaded_by,
            type: "question_published",
            title: "Your question has been restored",
            body: "An admin reviewed and restored your question. It is now visible to students.",
            link: `/questions/${id}`,
          });
          notifyAdmins({
            type: "question_published",
            title: "Question restored by admin",
            body: `Question ${id.slice(0, 8)} was restored from suspension.`,
          });
          notifyCourseStudents(restoreQ.course_id, {
            type: "question_published",
            title: "Question restored",
            body: "A previously suspended question is now visible again.",
            link: `/questions/${id}`,
          });
        }
        return NextResponse.json({ success: true });
      }

      case "suspend-question": {
        const id = formData.get("id") as string;
        if (!id || !validateUUID(id)) {
          return NextResponse.json({ error: "Invalid question ID" }, { status: 400 });
        }
        const { data: suspendQuestion } = await service
          .from("past_questions")
          .select("uploaded_by, course_id")
          .eq("id", id)
          .single();
        const suspendQ = suspendQuestion as unknown as { uploaded_by: string; course_id: string } | null;
        const { error } = await service
          .from("past_questions")
          .update({ status: "suspended" } as never)
          .eq("id", id);
        if (error) throw error;
        logger.info({ event: "admin.suspend_question", message: "Question suspended", userId: user.id, metadata: { questionId: id } });
        if (suspendQ) {
          createNotification({
            user_id: suspendQ.uploaded_by,
            type: "question_suspended",
            title: "Your question has been suspended",
            body: "An admin has suspended your question. It is no longer visible to students.",
            link: `/questions/${id}`,
          });
          notifyAdmins({
            type: "question_suspended",
            title: "Question suspended by admin",
            body: `Question ${id.slice(0, 8)} was suspended.`,
          });
        }
        return NextResponse.json({ success: true });
      }

      case "delete-question": {
        const id = formData.get("id") as string;
        if (!id || !validateUUID(id)) {
          return NextResponse.json({ error: "Invalid question ID" }, { status: 400 });
        }
        const { data: rawQuestionForDelete } = await service
          .from("past_questions")
          .select("file_url")
          .eq("id", id)
          .single();
        const questionForDelete = rawQuestionForDelete as unknown as { file_url: string } | null;
        if (questionForDelete?.file_url) {
          await service.storage.from("approved").remove([questionForDelete.file_url]);
        }
        const { error } = await service
          .from("past_questions")
          .delete()
          .eq("id", id);
        if (error) throw error;
        logger.info({ event: "admin.delete_question", message: "Question deleted", userId: user.id, metadata: { questionId: id } });
        return NextResponse.json({ success: true });
      }

      case "lock-student": {
        const id = formData.get("id") as string;
        const lock_reason = formData.get("lock_reason") as string || null;
        const duration = formData.get("duration") as string || "30d";
        if (!id || !validateUUID(id)) {
          return NextResponse.json({ error: "Invalid student ID" }, { status: 400 });
        }
        // Policy: locks are always temporary — capped at 30 days.
        // Permanent access is only granted via unlock-student.
        const DURATION_MS: Record<string, number> = {
          "24h": 24 * 60 * 60 * 1000,
          "72h": 72 * 60 * 60 * 1000,
          "7d": 7 * 24 * 60 * 60 * 1000,
          "30d": 30 * 24 * 60 * 60 * 1000,
        };
        const lockExpiresAt = new Date(
          Date.now() + (DURATION_MS[duration] ?? DURATION_MS["30d"]),
        ).toISOString();
        const { error } = await service
          .from("profiles")
          .update({ is_locked: true, lock_reason, lock_expires_at: lockExpiresAt } as never)
          .eq("id", id);
        if (error) throw error;
        logger.info({ event: "admin.lock_student", message: "Student locked", userId: user.id, metadata: { studentId: id, lock_reason, duration, lock_expires_at: lockExpiresAt } });
        return NextResponse.json({ success: true });
      }

      case "unlock-student": {
        const id = formData.get("id") as string;
        if (!id || !validateUUID(id)) {
          return NextResponse.json({ error: "Invalid student ID" }, { status: 400 });
        }
        const { error } = await service
          .from("profiles")
          .update({ is_locked: false, lock_reason: null, lock_expires_at: null } as never)
          .eq("id", id);
        if (error) throw error;
        logger.info({ event: "admin.unlock_student", message: "Student unlocked", userId: user.id, metadata: { studentId: id } });
        return NextResponse.json({ success: true });
      }

      case "unlock-all-students": {
        // grace_days: how long everyone gets before obligation lockouts resume.
        // We unlock all students AND push their upload deadline out so the
        // daily-lockout cron doesn't immediately re-lock overdue accounts.
        const graceDays = Math.min(30, Math.max(1, parseInt(formData.get("grace_days") as string || "14", 10) || 14));

        const { data: settings } = await service
          .from("platform_settings")
          .select("upload_obligation_days")
          .single();
        const obligationDays =
          (settings as unknown as { upload_obligation_days: number } | null)?.upload_obligation_days ?? 90;

        // Target last_upload_at so that deadline = now + graceDays.
        // Only moves the clock FORWARD — never shortens a student's remaining time.
        const targetLastUpload = new Date(
          Date.now() - Math.max(0, obligationDays - graceDays) * 24 * 60 * 60 * 1000,
        ).toISOString();

        const { error: unlockErr } = await service
          .from("profiles")
          .update({ is_locked: false, lock_reason: null, lock_expires_at: null } as never)
          .eq("role", "student")
          .eq("is_locked", true);
        if (unlockErr) throw unlockErr;

        const { error: deadlineErr } = await service
          .from("profiles")
          .update({ last_upload_at: targetLastUpload } as never)
          .eq("role", "student")
          .or(`last_upload_at.is.null,last_upload_at.lt.${targetLastUpload}`);
        if (deadlineErr) throw deadlineErr;

        const { count } = await service
          .from("profiles")
          .select("id", { count: "exact", head: true })
          .eq("role", "student")
          .eq("is_locked", true);
        logger.info({ event: "admin.unlock_all_students", message: "Grace period applied to all students", userId: user.id, metadata: { graceDays, obligationDays } });
        return NextResponse.json({ success: true, remaining: count ?? 0, graceDays });
      }

      case "mark-feedback-read": {
        const feedbackId = formData.get("id") as string;
        if (!feedbackId || !validateUUID(feedbackId)) {
          return NextResponse.json({ error: "Invalid feedback ID" }, { status: 400 });
        }
        const { error } = await service
          .from("feedback_messages")
          .update({ is_read: true } as never)
          .eq("id", feedbackId);
        if (error) throw error;
        return NextResponse.json({ success: true });
      }

      case "mark-all-feedback-read": {
        const { error } = await service
          .from("feedback_messages")
          .update({ is_read: true } as never)
          .eq("is_read" as never, false);
        if (error) throw error;
        return NextResponse.json({ success: true });
      }

      case "update-settings": {
        const upload_obligation_days = parseInt(
          formData.get("upload_obligation_days") as string,
        );
        const lockout_enabled = formData.get("lockout_enabled") === "on";
        if (!upload_obligation_days) {
          return NextResponse.json(
            { error: "Invalid settings" },
            { status: 400 },
          );
        }
        // Open registration: levels that allow any email + optional matric.
        const open_registration_levels = (formData.getAll("open_registration_levels") as string[])
          .map((v) => parseInt(v, 10))
          .filter((n) => !Number.isNaN(n) && n >= 100 && n <= 600);
        const level_change_enabled = formData.get("level_change_enabled") === "on";
        const apk_download_url_raw = (formData.get("apk_download_url") as string | null)?.trim() ?? "";
        const apk_download_url = apk_download_url_raw || null;
        if (apk_download_url && !/^https?:\/\//i.test(apk_download_url)) {
          return NextResponse.json(
            { error: "APK download link must be a valid http(s) URL" },
            { status: 400 },
          );
        }
        const { data: settingsRow } = await service
          .from("platform_settings")
          .select("id")
          .single();
        const settingsId = ((settingsRow as unknown as { id: string } | null)?.id) ?? "";
        const { error } = await service
          .from("platform_settings")
          .update({ upload_obligation_days, lockout_enabled, open_registration_levels, level_change_enabled, apk_download_url } as never)
          .eq("id", settingsId);
        if (error) throw error;
        logger.info({ event: "admin.update_settings", message: "Settings updated", userId: user.id, metadata: { upload_obligation_days, lockout_enabled, open_registration_levels, level_change_enabled } });
        return NextResponse.json({ success: true });
      }

      case "list-programmes": {
        const { data: programmeList } = await service
          .from("programmes")
          .select("id, name")
          .order("name");
        return NextResponse.json({ programmes: programmeList ?? [] });
      }

      case "invite-admin": {
        const inviteEmail = formData.get("email") as string;
        const inviteName = formData.get("fullName") as string;
        if (!inviteEmail || !inviteName) {
          return NextResponse.json({ error: "Email and full name required" }, { status: 400 });
        }

        const tempPassword = crypto.randomUUID() + "Aa1!";
        
        const { data: createdUser, error: createErr } = await withAuthRetry(() =>
          service.auth.admin.createUser({
            email: inviteEmail,
            password: tempPassword,
            email_confirm: true,
          })
        );

        if (createErr || !createdUser?.user) {
          logger.error({ 
            event: "admin.invite.create_failed", 
            message: "Failed to create user", 
            userId: user.id, 
            metadata: { 
              email: inviteEmail, 
              error: createErr?.message,
              supabaseError: serializeAuthError(createErr)
            }
          });
          
          if (isTransientAuthError(createErr)) {
            return NextResponse.json({ 
              error: "Our authentication provider is temporarily unavailable. Please try again in a few minutes." 
            }, { status: 503 });
          }
          
          return NextResponse.json({ error: createErr?.message || "Failed to create account. Please try again." }, { status: 500 });
        }

        const { data: programmeRow } = await service.from("programmes").select("id").limit(1).maybeSingle();
        const programmeId = programmeRow ? (programmeRow as unknown as { id: string }).id : null;

        await service.from("profiles").insert({
          auth_user_id: createdUser.user.id,
          full_name: inviteName,
          matric_number: `ADMIN${String(Math.floor(Math.random() * 9000) + 1000)}`,
          programme_id: programmeId || "",
          current_level: 100,
          role: "super_admin",
        } as never);

        const { data: linkData } = await service.auth.admin.generateLink({
          type: "recovery",
          email: inviteEmail,
          options: { redirectTo: `${process.env.NEXT_PUBLIC_SITE_URL || process.env.URL || process.env.VERCEL_URL || req.nextUrl.origin}/admin/${req.nextUrl.pathname.split("/")[2]}/login` },
        });

        const recoveryLink = linkData?.properties?.action_link || null;

        const resendRes = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            from: process.env.RESEND_FROM_EMAIL || "EQB <noreply@devalyze.space>",
            to: inviteEmail,
            subject: "You've been invited as an admin on EQB",
            html: `<h2>Admin Invitation</h2>
<p>You've been invited as an administrator on <strong>EQB</strong>.</p>
${recoveryLink ? `<p>Click the link below to set up your password:</p>
<p style="text-align:center;padding:16px"><a href="${recoveryLink}" style="display:inline-block;padding:12px 24px;background:#7c3aed;color:#fff;border-radius:8px;text-decoration:none;font-weight:600">Set up your password</a></p>
<p style="color:#666;font-size:13px">This link expires in 24 hours.</p>` : `<p>Your temporary password is: <code style="font-size:16px;background:#f3f4f6;padding:4px 8px;border-radius:4px">${tempPassword}</code></p>
<p>After logging in, please change your password immediately.</p>`}
<p style="color:#666;font-size:13px">Once you've set your password, log in at the admin portal to get started.</p>`,
          }),
        });

        if (!resendRes.ok) {
          const errBody = await resendRes.text();
          logger.error({ event: "admin.invite.email_failed", message: "Failed to send invitation email", userId: user.id, metadata: { email: inviteEmail, error: errBody } });
        }

        logger.info({ event: "admin.invite.sent", message: "Admin invitation sent", userId: user.id, metadata: { email: inviteEmail, name: inviteName } });
        return NextResponse.json({ success: true });
      }

      case "create-course": {
        let body: { code?: string; title?: string; programme_id?: string | null; programmeIds?: string[]; level?: number; scope?: string; standAlone?: boolean };
        try {
          body = (jsonBody ?? (await req.json())) as typeof body;
        } catch {
          return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
        }
        const { code, title, programme_id, programmeIds, level, scope = "departmental", standAlone = false } = body;
        const sharedProgrammeIds = programmeIds?.filter((value): value is string => !!value) ?? [];
        const ownerProgrammeId = standAlone ? null : (programme_id || sharedProgrammeIds[0] || null);
        const dbScope = standAlone
          ? "general"
          : scope === "programme_specific"
            ? "departmental"
            : scope || "departmental";
        const parsedLevel = typeof level === "number" ? level : Number(level);
        logger.info({
          event: "admin.create_course.payload",
          message: "Create course payload received",
          userId: user.id,
          metadata: { code, title, level, parsedLevel, scope, dbScope, standAlone, programme_id, programmeIds, ownerProgrammeId },
        });
        if (!code || !title || Number.isNaN(parsedLevel)) {
          logger.warn({
            event: "admin.create_course.validation_failed",
            message: "Create course rejected because code/title/level were invalid",
            userId: user.id,
            metadata: { code, title, level, parsedLevel, scope, dbScope, standAlone, programme_id, programmeIds, ownerProgrammeId },
          });
          return NextResponse.json({ error: "All fields are required" }, { status: 400 });
        }
        if (!standAlone && !ownerProgrammeId) {
          logger.warn({
            event: "admin.create_course.validation_failed",
            message: "Create course rejected because no programme was provided for a non-general course",
            userId: user.id,
            metadata: { code, title, level, parsedLevel, scope, dbScope, standAlone, programme_id, programmeIds, ownerProgrammeId },
          });
          return NextResponse.json({ error: "Select at least one programme" }, { status: 400 });
        }
        if (dbScope === "shared" && sharedProgrammeIds.length === 0) {
          return NextResponse.json({ error: "Select at least one programme for shared scope" }, { status: 400 });
        }
        const { data: existing } = await service
          .from("courses")
          .select("id")
          .ilike("code", code)
          .maybeSingle();
        if (existing) {
          return NextResponse.json({ error: "Course code already exists" }, { status: 409 });
        }
        const { data: newCourse, error } = await service
          .from("courses")
          .insert({
            code: code.toUpperCase(),
            title,
            level: parsedLevel,
            scope: dbScope,
            programme_id: ownerProgrammeId,
          } as never)
          .select("id, code, title, level, scope")
          .single();
        if (error) throw error;
        if (dbScope === "shared" && sharedProgrammeIds.length > 0) {
          const uniqueIds = Array.from(new Set(sharedProgrammeIds));
          const links = uniqueIds.map((did) => ({
            programme_id: did,
            course_id: (newCourse as { id: string }).id,
          }));
          await service.from("programme_courses").insert(links as never);
        }
        logger.info({ event: "admin.create_course", message: "Course created", userId: user.id, metadata: { code, title } });
        return NextResponse.json({ course: newCourse });
      }

      case "admin-upload": {
        const course_id = formData.get("course_id") as string;
        const year = parseInt(formData.get("year") as string);
        const semester = formData.get("semester") as string;
        const exam_type = formData.get("exam_type") as string;
        const file_url = formData.get("file_url") as string;
        const file_type = formData.get("file_type") as string;
        const question_id = formData.get("question_id") as string;
        if (!course_id || !validateUUID(course_id) || !year || !semester || !file_url || !file_type || !question_id || !validateUUID(question_id)) {
          return NextResponse.json({ error: "Missing or invalid required fields" }, { status: 400 });
        }
        const { data: rawCourse } = await service
          .from("courses")
          .select("level")
          .eq("id", course_id)
          .single();
        const courseLevel = (rawCourse as unknown as { level: number } | null)?.level;
        if (courseLevel == null) {
          return NextResponse.json({ error: "Course not found" }, { status: 404 });
        }
        const { data: rawProfile } = await service
          .from("profiles")
          .select("id")
          .eq("auth_user_id", user.id)
          .single();
        const profileId = (rawProfile as unknown as { id: string } | null)?.id;
        if (!profileId) {
          return NextResponse.json({ error: "Profile not found" }, { status: 404 });
        }

        const { error: insertErr } = await service.from("past_questions").insert({
          id: question_id,
          course_id,
          uploaded_by: profileId,
          level: courseLevel,
          file_url,
          file_type,
          year,
          semester,
          exam_type: exam_type || "examination",
          status: "published",
        } as never);
        if (insertErr) {
          const errMsg = (insertErr as any)?.message || "Insert failed";
          logger.error({ event: "admin.upload_insert_failed", message: "Failed to insert question", userId: user.id, metadata: { error: errMsg } });
          return NextResponse.json({ error: errMsg }, { status: 500 });
        }
        logger.info({ event: "admin.upload", message: "Admin uploaded question", userId: user.id, metadata: { course_id, file_url, question_id } });

        // Notify course students and admins about the new published question
        const { data: rawCourseData } = await service
          .from("courses")
          .select("code, title")
          .eq("id", course_id)
          .single();
        const courseInfo = rawCourseData as unknown as { code: string; title: string } | null;
        if (courseInfo) {
          notifyCourseStudents(course_id, {
            type: "question_published",
            title: `New question available: ${courseInfo.code}`,
            body: `${courseInfo.title} — ${semester} semester ${year}/${Number(year) + 1}`,
            link: `/questions/${question_id}`,
          });
          notifyAdmins({
            type: "question_published",
            title: `Admin published ${courseInfo.code}`,
            body: `${courseInfo.title} — ${semester} semester ${year}/${Number(year) + 1}`,
          });
        }

        return NextResponse.json({ success: true, questionId: question_id });
      }

      case "insert-pages": {
        const pages = (jsonBody?.pages as Array<{
          question_id: string;
          page_number: number;
          file_url: string;
          file_type: string;
        }>) || [];
        if (pages.length === 0) {
          return NextResponse.json({ error: "No pages provided" }, { status: 400 });
        }
        const { error: insertErr } = await (service
          .from("past_question_pages")
          .insert(pages as never) as any);
        if (insertErr) {
          const errMsg = (insertErr as any)?.message || "Insert failed";
          logger.error({ event: "admin.insert_pages_failed", message: "Failed to insert pages", userId: user.id, metadata: { error: errMsg, count: pages.length } });
          return NextResponse.json({ error: errMsg }, { status: 500 });
        }
        logger.info({ event: "admin.insert_pages", message: "Pages inserted", userId: user.id, metadata: { count: pages.length } });
        return NextResponse.json({ success: true });
      }

      case "bulk-import-faculties": {
        const faculties = (jsonBody?.faculties as string[]) || [];
        const results = { created: 0, skipped: 0, errors: [] as { row: number; message: string }[] };
        for (let i = 0; i < faculties.length; i++) {
          const name = faculties[i]?.trim();
          if (!name) {
            results.errors.push({ row: i + 1, message: "Empty faculty name" });
            continue;
          }
          const { data: existing } = await service
            .from("faculties")
            .select("id")
            .ilike("name", name)
            .maybeSingle();
          if (existing) {
            results.skipped++;
            continue;
          }
          const slug = name.toLowerCase().replace(/\s+/g, "-");
          const { error: insertErr } = await service.from("faculties").insert({ name, slug } as never);
          if (insertErr) {
            results.errors.push({ row: i + 1, message: insertErr.message });
          } else {
            results.created++;
          }
        }
        logger.info({ event: "admin.bulk_import_faculties", message: "Bulk import faculties completed", userId: user.id, metadata: results });
        return NextResponse.json({ success: true, results });
      }

      case "bulk-import-programmes": {
        const programmes = (jsonBody?.programmes as Array<{ faculty: string; programme: string }>) || [];
        const results2 = { created: 0, skipped: 0, errors: [] as { row: number; message: string }[] };
        for (let i = 0; i < programmes.length; i++) {
          const row = programmes[i];
          const facultyName = row?.faculty?.trim();
          const programmeName = row?.programme?.trim();
          if (!facultyName || !programmeName) {
            results2.errors.push({ row: i + 1, message: "Missing faculty or programme name" });
            continue;
          }
          const { data: facultyRow } = await service
            .from("faculties")
            .select("id")
            .ilike("name", facultyName)
            .maybeSingle();
          if (!facultyRow) {
            results2.errors.push({ row: i + 1, message: `Faculty "${facultyName}" not found` });
            continue;
          }
          const facultyId = (facultyRow as unknown as { id: string }).id;
          const { data: existingProgramme } = await service
            .from("programmes")
            .select("id")
            .ilike("name", programmeName)
            .eq("faculty_id", facultyId)
            .maybeSingle();
          if (existingProgramme) {
            results2.skipped++;
            continue;
          }
          const slug = programmeName.toLowerCase().replace(/\s+/g, "-");
          const { error: insertErr } = await service
            .from("programmes")
            .insert({ name: programmeName, slug, faculty_id: facultyId } as never);
          if (insertErr) {
            results2.errors.push({ row: i + 1, message: insertErr.message });
          } else {
            results2.created++;
          }
        }
        logger.info({ event: "admin.bulk_import_programmes", message: "Bulk import programmes completed", userId: user.id, metadata: results2 });
        return NextResponse.json({ success: true, results: results2 });
      }

      case "update-faculty": {
        const faculty_id = formData.get("id") as string;
        const name = formData.get("name") as string;
        if (!faculty_id || !validateUUID(faculty_id) || !name) {
          return NextResponse.json({ error: "ID and name required" }, { status: 400 });
        }
        const slug = name.toLowerCase().replace(/\s+/g, "-");
        const { error } = await service.from("faculties").update({ name, slug } as never).eq("id", faculty_id);
        if (error) throw error;
        logger.info({ event: "admin.update_faculty", message: "Faculty updated", userId: user.id, metadata: { faculty_id, name } });
        return NextResponse.json({ success: true });
      }

      case "update-programme": {
        const programme_id = formData.get("id") as string;
        const name = formData.get("name") as string;
        const faculty_id = formData.get("faculty_id") as string;
        if (!programme_id || !validateUUID(programme_id) || !name) {
          return NextResponse.json({ error: "ID and name required" }, { status: 400 });
        }
        const slug = name.toLowerCase().replace(/\s+/g, "-");
        const updateData: Record<string, string> = { name, slug };
        if (faculty_id) updateData.faculty_id = faculty_id;
        const { error } = await service.from("programmes").update(updateData as never).eq("id", programme_id);
        if (error) throw error;
        logger.info({ event: "admin.update_programme", message: "Programme updated", userId: user.id, metadata: { programme_id, name } });
        return NextResponse.json({ success: true });
      }

      case "update-course": {
        const course_id = formData.get("id") as string;
        const code = formData.get("code") as string;
        const title = formData.get("title") as string;
        const level = parseInt(formData.get("level") as string);
        if (!course_id || !validateUUID(course_id) || !code || !title || !level) {
          return NextResponse.json({ error: "All fields required" }, { status: 400 });
        }
        const { error } = await service.from("courses").update({
          code: code.toUpperCase(),
          title,
          level,
        } as never).eq("id", course_id);
        if (error) throw error;
        logger.info({ event: "admin.update_course", message: "Course updated", userId: user.id, metadata: { course_id, code, title } });
        return NextResponse.json({ success: true });
      }

      case "update-course-scope": {
        const scopeCourseId = jsonBody?.course_id as string;
        const newScope = jsonBody?.scope as string;
        const newProgrammeId = jsonBody?.programme_id as string | null | undefined;
        const programmeIds = jsonBody?.programme_ids as string[] | undefined;

        if (!scopeCourseId || !validateUUID(scopeCourseId) || !newScope || !["departmental", "shared", "general"].includes(newScope)) {
          return NextResponse.json({ error: "course_id and valid scope required" }, { status: 400 });
        }

        if ((newScope === "departmental" || newScope === "shared") && (!newProgrammeId || !validateUUID(newProgrammeId))) {
          return NextResponse.json({ error: "A valid programme_id is required for departmental or shared scope" }, { status: 400 });
        }

        const updatePayload: { scope: string; programme_id: string | null } = {
          scope: newScope,
          programme_id: newScope === "general" ? null : (newProgrammeId as string),
        };

        const { error: scopeErr } = await service.from("courses").update(updatePayload as never).eq("id", scopeCourseId);
        if (scopeErr) throw scopeErr;

        // For shared scope with programme_ids array, sync programme_courses links
        if (newScope === "shared" && programmeIds && programmeIds.length > 0) {
          const validIds = programmeIds.filter((pid) => validateUUID(pid));
          if (validIds.length > 0) {
            const { data: existingLinks } = await service
              .from("programme_courses")
              .select("programme_id")
              .eq("course_id", scopeCourseId);
            const currentIds = new Set((existingLinks ?? []).map((l: unknown) => (l as { programme_id: string }).programme_id));
            const newIds = new Set(validIds);

            // Remove links that are no longer in the set
            const toRemove = Array.from(currentIds).filter((id) => !newIds.has(id));
            if (toRemove.length > 0) {
              await service.from("programme_courses").delete().eq("course_id", scopeCourseId).in("programme_id", toRemove);
            }

            // Add new links
            const toAdd = validIds.filter((id) => !currentIds.has(id));
            if (toAdd.length > 0) {
              const inserts = toAdd.map((id) => ({ programme_id: id, course_id: scopeCourseId }));
              await service.from("programme_courses").insert(inserts as never);
            }
          }
        }

        logger.info({ event: "admin.update_course_scope", message: "Course scope updated", userId: user.id, metadata: { course_id: scopeCourseId, scope: newScope, programme_id: updatePayload.programme_id } });
        return NextResponse.json({ success: true });
      }

      case "add-programme-course": {
        const pcCourseId = jsonBody?.course_id as string;
        const pcProgrammeId = jsonBody?.programme_id as string;
        if (!pcCourseId || !validateUUID(pcCourseId) || !pcProgrammeId || !validateUUID(pcProgrammeId)) {
          return NextResponse.json({ error: "Valid course_id and programme_id required" }, { status: 400 });
        }
        const { error: addErr } = await service.from("programme_courses").insert({
          programme_id: pcProgrammeId,
          course_id: pcCourseId,
        } as never);
        if (addErr) throw addErr;
        logger.info({ event: "admin.add_programme_course", message: "Programme added to course", userId: user.id, metadata: { course_id: pcCourseId, programme_id: pcProgrammeId } });
        return NextResponse.json({ success: true });
      }

      case "remove-programme-course": {
        const rmCourseId = jsonBody?.course_id as string;
        const rmProgrammeId = jsonBody?.programme_id as string;
        if (!rmCourseId || !validateUUID(rmCourseId) || !rmProgrammeId || !validateUUID(rmProgrammeId)) {
          return NextResponse.json({ error: "Valid course_id and programme_id required" }, { status: 400 });
        }
        const { error: rmErr } = await service
          .from("programme_courses")
          .delete()
          .eq("course_id", rmCourseId)
          .eq("programme_id", rmProgrammeId);
        if (rmErr) throw rmErr;
        logger.info({ event: "admin.remove_programme_course", message: "Programme removed from course", userId: user.id, metadata: { course_id: rmCourseId, programme_id: rmProgrammeId } });
        return NextResponse.json({ success: true });
      }

      case "update-question": {
        const question_id = formData.get("id") as string;
        const year = parseInt(formData.get("year") as string);
        const semester = formData.get("semester") as string;
        const exam_type = formData.get("exam_type") as string;
        const level = parseInt(formData.get("level") as string);
        if (!question_id || !validateUUID(question_id) || !year || !semester || !exam_type || !level) {
          return NextResponse.json({ error: "All fields required" }, { status: 400 });
        }
        const { error } = await service.from("past_questions").update({
          year,
          semester,
          exam_type,
          level,
        } as never).eq("id", question_id);
        if (error) throw error;
        logger.info({
          event: "admin.update_question",
          message: "Question updated",
          userId: user.id,
          metadata: { question_id, year, semester, exam_type, level },
        });
        return NextResponse.json({ success: true });
      }

      case "delete-faculty": {
        const faculty_id = formData.get("id") as string;
        if (!faculty_id || !validateUUID(faculty_id)) {
          return NextResponse.json({ error: "Invalid faculty ID" }, { status: 400 });
        }
        await service.from("programmes").delete().eq("faculty_id", faculty_id);
        const { error } = await service.from("faculties").delete().eq("id", faculty_id);
        if (error) throw error;
        logger.info({ event: "admin.delete_faculty", message: "Faculty deleted", userId: user.id, metadata: { faculty_id } });
        return NextResponse.json({ success: true });
      }

      case "delete-programme": {
        const programme_id = formData.get("id") as string;
        if (!programme_id || !validateUUID(programme_id)) {
          return NextResponse.json({ error: "Invalid programme ID" }, { status: 400 });
        }

        const { data: rawAdminProfile } = await service
          .from("profiles")
          .select("programme_id, role")
          .eq("auth_user_id", user.id)
          .single();
        const adminProfile = rawAdminProfile as unknown as { programme_id: string; role: string } | null;
        if (adminProfile?.programme_id === programme_id) {
          return NextResponse.json(
            { error: "Cannot delete the programme your account is attached to" },
            { status: 409 },
          );
        }

        const { error } = await service.from("programmes").delete().eq("id", programme_id);
        if (error) throw error;
        logger.info({ event: "admin.delete_programme", message: "Programme deleted", userId: user.id, metadata: { programme_id } });
        return NextResponse.json({ success: true });
      }

      case "delete-course": {
        const course_id = formData.get("id") as string;
        if (!course_id || !validateUUID(course_id)) {
          return NextResponse.json({ error: "Invalid course ID" }, { status: 400 });
        }
        const { error } = await service.from("courses").delete().eq("id", course_id);
        if (error) throw error;
        logger.info({ event: "admin.delete_course", message: "Course deleted", userId: user.id, metadata: { course_id } });
        return NextResponse.json({ success: true });
      }

      case "delete-solution": {
        const solution_id = formData.get("id") as string;
        if (!solution_id || !validateUUID(solution_id)) {
          return NextResponse.json({ error: "Invalid solution ID" }, { status: 400 });
        }
        const { data: rawSolution } = await service
          .from("solutions")
          .select("file_url")
          .eq("id", solution_id)
          .single();
        const solution = rawSolution as unknown as { file_url: string | null } | null;
        if (solution?.file_url) {
          await service.storage.from("solutions").remove([solution.file_url]);
        }
        const { error } = await service.from("solutions").delete().eq("id", solution_id);
        if (error) throw error;
        logger.info({ event: "admin.delete_solution", message: "Solution deleted", userId: user.id, metadata: { solution_id } });
        return NextResponse.json({ success: true });
      }

      case "notify-solution-published": {
        const notifyQuestionId = jsonBody?.questionId as string;
        if (!notifyQuestionId || !validateUUID(notifyQuestionId)) {
          return NextResponse.json({ error: "Valid questionId required" }, { status: 400 });
        }
        const { data: pq } = await service
          .from("past_questions")
          .select("id, course_id, year, semester, exam_type")
          .eq("id", notifyQuestionId)
          .single();
        const pastQ = pq as unknown as { id: string; course_id: string; year: number; semester: string; exam_type: string } | null;
        if (!pastQ) {
          return NextResponse.json({ error: "Question not found" }, { status: 404 });
        }
        const { data: courseRow } = await service
          .from("courses")
          .select("code, title")
          .eq("id", pastQ.course_id)
          .single();
        const course = courseRow as unknown as { code: string; title: string } | null;
        const code = course?.code || "Unknown";
        const title = course?.title || "";
        const session = `${pastQ.year}/${Number(pastQ.year) + 1}`;

        notifyCourseStudents(pastQ.course_id, {
          type: "solution_published",
          title: `New solution available: ${code}`,
          body: `A solution has been published for ${code} — ${session} ${pastQ.semester} semester.`,
          link: `/questions/${notifyQuestionId}`,
        });
        notifyAdmins({
          type: "solution_published",
          title: `New solution: ${code}`,
          body: `A solution was uploaded for ${code} — ${title} (${session} ${pastQ.semester} semester).`,
        });

        logger.info({ event: "admin.notify_solution_published", message: "Solution published notification sent", userId: user.id, metadata: { question_id: notifyQuestionId, course_id: pastQ.course_id } });
        return NextResponse.json({ success: true });
      }

      case "notify-solution-rated": {
        const ratedSolId = jsonBody?.solutionId as string;
        const raterProfileId = jsonBody?.raterId as string;
        const ratingValue = jsonBody?.rating as number | undefined;
        if (!ratedSolId || !validateUUID(ratedSolId) || !raterProfileId || !validateUUID(raterProfileId)) {
          return NextResponse.json({ error: "Valid solutionId and raterId required" }, { status: 400 });
        }
        const { data: rawSol } = await service
          .from("solutions")
          .select("submitted_by, question_id")
          .eq("id", ratedSolId)
          .single();
        const sol = rawSol as unknown as { submitted_by: string; question_id: string } | null;
        if (!sol) {
          return NextResponse.json({ error: "Solution not found" }, { status: 404 });
        }
        const { data: rawRater } = await service
          .from("profiles")
          .select("full_name")
          .eq("id", raterProfileId)
          .single();
        const rater = rawRater as unknown as { full_name: string } | null;
        const raterName = rater?.full_name || "Someone";
        const { data: rawSolAuthor } = await service
          .from("profiles")
          .select("full_name")
          .eq("id", sol.submitted_by)
          .single();
        const solAuthor = rawSolAuthor as unknown as { full_name: string } | null;
        const authorName = solAuthor?.full_name || "Unknown";
        const { data: pq } = await service
          .from("past_questions")
          .select("course_id, year, semester")
          .eq("id", sol.question_id)
          .single();
        const pastQ = pq as unknown as { course_id: string; year: number; semester: string } | null;
        let courseCode = "a course";
        if (pastQ) {
          const { data: courseRow } = await service
            .from("courses")
            .select("code")
            .eq("id", pastQ.course_id)
            .single();
          const course = courseRow as unknown as { code: string } | null;
          if (course) courseCode = course.code;
        }
        const solLink = `/question/${sol.question_id}`;
        if (ratingValue) {
          createNotification({
            user_id: sol.submitted_by,
            type: "solution_rated",
            title: `Your solution was rated ${ratingValue} stars`,
            body: `${raterName} rated your solution for ${courseCode} with ${ratingValue} stars.`,
            link: solLink,
          });
          notifyAdmins({
            type: "solution_rated",
            title: `Solution rated by ${raterName}`,
            body: `${raterName} rated a solution by ${authorName} for ${courseCode} with ${ratingValue} stars.`,
          });
        }
        logger.info({ event: "admin.notify_solution_rated", message: "Solution rated notification sent", userId: user.id, metadata: { solution_id: ratedSolId, rater_id: raterProfileId, rating: ratingValue } });
        return NextResponse.json({ success: true });
      }

      case "notify-solution-voted": {
        const votedSolId = jsonBody?.solutionId as string;
        const voterProfileId = jsonBody?.voterId as string;
        const voteDir = jsonBody?.vote as string | undefined;
        if (!votedSolId || !validateUUID(votedSolId) || !voterProfileId || !validateUUID(voterProfileId)) {
          return NextResponse.json({ error: "Valid solutionId and voterId required" }, { status: 400 });
        }
        if (voteDir !== "up") {
          return NextResponse.json({ success: true });
        }
        const { data: rawSol } = await service
          .from("solutions")
          .select("submitted_by, question_id")
          .eq("id", votedSolId)
          .single();
        const sol = rawSol as unknown as { submitted_by: string; question_id: string } | null;
        if (!sol) {
          return NextResponse.json({ error: "Solution not found" }, { status: 404 });
        }
        const { data: rawVoter } = await service
          .from("profiles")
          .select("full_name")
          .eq("id", voterProfileId)
          .single();
        const voter = rawVoter as unknown as { full_name: string } | null;
        const voterName = voter?.full_name || "Someone";
        const { data: rawSolAuthor } = await service
          .from("profiles")
          .select("full_name")
          .eq("id", sol.submitted_by)
          .single();
        const solAuthor = rawSolAuthor as unknown as { full_name: string } | null;
        const authorName = solAuthor?.full_name || "Unknown";
        const { data: pq } = await service
          .from("past_questions")
          .select("course_id, year, semester")
          .eq("id", sol.question_id)
          .single();
        const pastQ = pq as unknown as { course_id: string; year: number; semester: string } | null;
        let courseCode = "a course";
        if (pastQ) {
          const { data: courseRow } = await service
            .from("courses")
            .select("code")
            .eq("id", pastQ.course_id)
            .single();
          const course = courseRow as unknown as { code: string } | null;
          if (course) courseCode = course.code;
        }
        const solLink = `/question/${sol.question_id}`;
        createNotification({
          user_id: sol.submitted_by,
          type: "solution_voted",
          title: `Your solution received an upvote`,
          body: `${voterName} upvoted your solution for ${courseCode}.`,
          link: solLink,
        });
        notifyAdmins({
          type: "solution_voted",
          title: `Solution upvoted by ${voterName}`,
          body: `${voterName} upvoted a solution by ${authorName} for ${courseCode}.`,
        });
        logger.info({ event: "admin.notify_solution_voted", message: "Solution voted notification sent", userId: user.id, metadata: { solution_id: votedSolId, voter_id: voterProfileId, vote: voteDir } });
        return NextResponse.json({ success: true });
      }

      case "bulk-extract": {
        const files = formData.getAll("files");
        if (!files.length) {
          return NextResponse.json({ error: "No files provided" }, { status: 400 });
        }
        const batchId = crypto.randomUUID();
        const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
        const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY!);
        const geminiModel = process.env.GEMINI_MODEL || "gemini-2.0-flash";
        const model = genAI.getGenerativeModel({ model: geminiModel });

        const extractionPrompt = `You are analyzing a page from a university past question paper.
Analyze the attached file and return ONLY valid JSON with no markdown, no fences, no explanation.
Return this exact shape:
{
  "courseCode": string | null,
  "courseTitle": string | null,
  "level": number | null,
  "semester": "first" | "second" | null,
  "session": string | null,
  "examType": "examination" | "mid_semester" | null,
  "pageIndicator": string | null,
  "textSnippet": string,
  "isReadable": boolean,
  "isExamDocument": boolean
}

Rules:
- courseCode: normalized course code visible on document (e.g. "CSC 301"), null if not visible
- courseTitle: exact text as printed on document for course name/title, null if not visible
- level: inferred from course code digit (e.g. "CSC 301" → 300) or null if cannot determine
- semester: only "first" or "second" if explicitly printed on the page (e.g. "FIRST SEMESTER")
- session: e.g. "2025/2026" if visible, else null
- examType: "examination" or "mid_semester" based on document header
- pageIndicator: e.g. "Page 2 of 3" or "continued" or null
- textSnippet: first ~100 characters of visible body text, for grouping/display
- isReadable: true if students can reasonably read and study from this
- isExamDocument: true if this is clearly a university exam/test paper
Return JSON only.`;

        const stagedPaths: string[] = [];
        const extractedResults: Array<{
          stagedPath: string;
          originalIndex: number;
          courseCode: string | null;
          courseTitle: string | null;
          level: number | null;
          semester: "first" | "second" | null;
          session: string | null;
          examType: "examination" | "mid_semester" | null;
          pageIndicator: string | null;
          textSnippet: string;
          isReadable: boolean;
          isExamDocument: boolean;
        }> = [];

        for (let i = 0; i < files.length; i++) {
          const file = files[i] as File;
          const ext = file.name.split(".").pop()?.toLowerCase() || "jpg";
          const mimeType = ext === "pdf" ? "application/pdf" : ext === "png" ? "image/png" : "image/jpeg";
          const stagedPath = `bulk-staging/${batchId}/${i}.${ext}`;

          const { error: uploadError } = await service.storage
            .from("pending")
            .upload(stagedPath, file, { contentType: mimeType });
          if (uploadError) {
            logger.error({ event: "bulk_extract.upload_failed", message: "Failed to stage file", userId: user.id, metadata: { index: i, error: uploadError.message } });
            return NextResponse.json({ error: `Failed to stage file ${i}: ${uploadError.message}` }, { status: 500 });
          }
          stagedPaths.push(stagedPath);

          const { data: fileData } = await service.storage
            .from("pending")
            .download(stagedPath);
          if (!fileData) {
            logger.error({ event: "bulk_extract.download_failed", message: "Failed to read staged file", userId: user.id, metadata: { stagedPath } });
            return NextResponse.json({ error: "Failed to read staged file" }, { status: 500 });
          }

          const bytes = new Uint8Array(await fileData.arrayBuffer());
          const binary = Array.from(bytes).map((b) => String.fromCharCode(b)).join("");
          const fileBase64 = btoa(binary);

          try {
            const result = await model.generateContent([
              { inlineData: { mimeType, data: fileBase64 } },
              extractionPrompt,
            ]);
            const raw = result.response.text().trim().replace(/```json|```/g, "").trim();
            const parsed = JSON.parse(raw);
            extractedResults.push({
              stagedPath,
              originalIndex: i,
              courseCode: parsed.courseCode || null,
              courseTitle: parsed.courseTitle || null,
              level: parsed.level || null,
              semester: parsed.semester || null,
              session: parsed.session || null,
              examType: parsed.examType || "examination",
              pageIndicator: parsed.pageIndicator || null,
              textSnippet: parsed.textSnippet || "",
              isReadable: parsed.isReadable ?? true,
              isExamDocument: parsed.isExamDocument ?? true,
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            logger.error({ event: "bulk_extract.gemini_failed", message: "Gemini extraction failed for file", userId: user.id, metadata: { index: i, error: msg } });
            extractedResults.push({
              stagedPath,
              originalIndex: i,
              courseCode: null,
              courseTitle: null,
              level: null,
              semester: null,
              session: null,
              examType: "examination",
              pageIndicator: null,
              textSnippet: "",
              isReadable: false,
              isExamDocument: false,
            });
          }
        }

        const normalizeCourseCode = (code: string | null): string => {
          if (!code) return "";
          return code.toUpperCase().replace(/\s+/g, " ").trim().replace(/[^A-Z0-9 ]/g, "");
        };

        type ExtractedGroup = {
          pages: { stagedPath: string; originalIndex: number; textSnippet: string; pageIndicator: string | null }[];
          proposedMetadata: {
            courseCode: string | null;
            courseTitle: string | null;
            level: number | null;
            semester: "first" | "second" | null;
            session: string | null;
            examType: "examination" | "mid_semester";
          };
          groupConfidence: "high" | "low";
          normalizedCode: string;
        };

        const groups: ExtractedGroup[] = [];
        let currentGroup: ExtractedGroup | null = null;
        const MAX_PAGES_PER_GROUP = 6;

        for (let i = 0; i < extractedResults.length; i++) {
          const result = extractedResults[i];
          const normalizedCode = normalizeCourseCode(result.courseCode);
          const prevResult = i > 0 ? extractedResults[i - 1] : null;
          const prevNormalizedCode = prevResult ? normalizeCourseCode(prevResult.courseCode) : "";

          const prevPageIndicator = prevResult?.pageIndicator || "";
          const hasPageContinuity =
            prevPageIndicator !== "" &&
            (prevPageIndicator.toLowerCase().includes("page") ||
              prevPageIndicator.toLowerCase().includes("continued") ||
              prevPageIndicator.toLowerCase().includes("cont'd"));

          const codeChanged = normalizedCode !== prevNormalizedCode;
          const pageBreak = codeChanged && !hasPageContinuity;

          if (!currentGroup || pageBreak || currentGroup.pages.length >= MAX_PAGES_PER_GROUP) {
            if (currentGroup && currentGroup.pages.length > 0) {
              groups.push(currentGroup);
            }
            currentGroup = {
              pages: [],
              proposedMetadata: {
                courseCode: result.courseCode,
                courseTitle: result.courseTitle,
                level: result.level,
                semester: result.semester,
                session: result.session,
                examType: result.examType || "examination",
              },
              groupConfidence: codeChanged && hasPageContinuity ? "low" : "high",
              normalizedCode,
            };
          } else {
            if (normalizedCode !== currentGroup.normalizedCode) {
              currentGroup.groupConfidence = "low";
            }
          }

          if (currentGroup) {
            currentGroup.pages.push({
              stagedPath: result.stagedPath,
              originalIndex: result.originalIndex,
              textSnippet: result.textSnippet,
              pageIndicator: result.pageIndicator,
            });
          }
        }
        if (currentGroup && currentGroup.pages.length > 0) {
          groups.push(currentGroup);
        }

        for (const group of groups) {
          const normalizedCode = group.normalizedCode;
          if (!normalizedCode) {
            group.proposedMetadata.courseCode = null;
            continue;
          }
          const { data: exactMatch } = await service
            .from("courses")
            .select("id, code, title, level, scope")
            .ilike("code", normalizedCode)
            .maybeSingle();
          if (exactMatch) {
            (group as Record<string, unknown>).matchedCourseId = (exactMatch as { id: string }).id;
            (group as Record<string, unknown>).possibleMatches = [];
          } else {
            (group as Record<string, unknown>).matchedCourseId = null;
            const { data: fuzzyMatches } = await service
              .from("courses")
              .select("id, code, title")
              .ilike("code", `%${normalizedCode}%`)
              .limit(5);
            (group as Record<string, unknown>).possibleMatches = fuzzyMatches ?? [];
          }
        }

        logger.info({ event: "bulk_extract.success", message: "Bulk extraction completed", userId: user.id, metadata: { batchId, fileCount: files.length, groupCount: groups.length }, durationMs: Date.now() - start });
        return NextResponse.json({ batchId, groups }, { status: 200 });
      }

      case "bulk-commit": {
        const body = await req.json();
        const { batchId, groups: commitGroups } = body as {
          batchId: string;
          groups: Array<{
            pages: Array<{ stagedPath: string; fileType: string }>;
            courseId: string | null;
            newCourse: { code: string; title: string; level: number; scope: string; programmeIds: string[] } | null;
            year: number;
            semester: string;
            examType: string;
          }>;
        };
        if (!batchId || !commitGroups?.length) {
          return NextResponse.json({ error: "batchId and groups required" }, { status: 400 });
        }

        const { data: rawProfile } = await service
          .from("profiles")
          .select("id")
          .eq("auth_user_id", user.id)
          .single();
        const profileId = (rawProfile as unknown as { id: string } | null)?.id;
        if (!profileId) {
          return NextResponse.json({ error: "Profile not found" }, { status: 404 });
        }

        const committed: string[] = [];
        const failed: { groupIndex: number; error: string }[] = [];

        for (let i = 0; i < commitGroups.length; i++) {
          const group = commitGroups[i];
          let courseId = group.courseId;

          try {
            if (!courseId && group.newCourse) {
              const { code, title, level, scope, programmeIds } = group.newCourse;
              const { data: existing } = await service
                .from("courses")
                .select("id")
                .ilike("code", code)
                .maybeSingle();
              if (existing) {
                courseId = (existing as { id: string }).id;
              } else {
                const insertData: Record<string, unknown> = {
                  code: code.toUpperCase(),
                  title,
                  level,
                  scope,
                };
                if (scope === "departmental" && programmeIds.length > 0) {
                  insertData.programme_id = programmeIds[0];
                }
                const { data: newCourseData, error: courseErr } = await service
                  .from("courses")
                  .insert(insertData as never)
                  .select("id")
                  .single();
                if (courseErr || !newCourseData) {
                  failed.push({ groupIndex: i, error: `Course creation failed: ${courseErr?.message || "Unknown error"}` });
                  const stagedFilesInGroup = group.pages.map((p) => p.stagedPath);
                  await service.storage.from("pending").remove(stagedFilesInGroup);
                  continue;
                }
                courseId = (newCourseData as unknown as { id: string }).id;

                if ((scope === "shared" || scope === "general") && programmeIds.length > 0) {
                  const links = programmeIds.map((did) => ({
                    programme_id: did,
                    course_id: courseId!,
                  }));
                  await service.from("programme_courses").insert(links as never);
                }
              }
            }

            if (!courseId) {
              failed.push({ groupIndex: i, error: "No courseId and no newCourse provided" });
              continue;
            }

            const questionId = crypto.randomUUID();
            const year = group.year;
            const pageInserts: Array<{ question_id: string; page_number: number; file_url: string; file_type: string }> = [];
            const movedPaths: string[] = [];

            for (let p = 0; p < group.pages.length; p++) {
              const page = group.pages[p];
              const ext = page.fileType === "pdf" ? "pdf" : "jpg";
              const newPath = `approved/${questionId}/page-${p + 1}.${ext}`;

              try {
                const { data: fileData } = await service.storage
                  .from("pending")
                  .download(page.stagedPath);
                if (fileData) {
                  const { error: moveErr } = await service.storage
                    .from("approved")
                    .upload(newPath, fileData, { contentType: page.fileType === "pdf" ? "application/pdf" : "image/jpeg" });
                  if (!moveErr) {
                    movedPaths.push(page.stagedPath);
                    pageInserts.push({
                      question_id: questionId,
                      page_number: p + 1,
                      file_url: newPath,
                      file_type: page.fileType,
                    });
                  }
                }
              } catch (moveErr) {
                const msg = moveErr instanceof Error ? moveErr.message : String(moveErr);
                logger.error({ event: "bulk_commit.page_move_failed", message: "Failed to move page", userId: user.id, metadata: { stagedPath: page.stagedPath, error: msg } });
              }
            }

            if (pageInserts.length === 0) {
              failed.push({ groupIndex: i, error: "No pages could be moved" });
              continue;
            }

            const { data: courseData } = await service
              .from("courses")
              .select("programme_id, scope")
              .eq("id", courseId)
              .single();
            const course = courseData as unknown as { programme_id: string | null; scope: string } | null;

            const { error: insertErr } = await service.from("past_questions").insert({
              id: questionId,
              course_id: courseId,
              uploaded_by: profileId,
              level: group.newCourse?.level || 100,
              file_url: pageInserts[0].file_url,
              file_type: pageInserts[0].file_type,
              year,
              semester: group.semester,
              exam_type: group.examType || "examination",
              status: "published",
              scope: group.newCourse?.scope || course?.scope || "departmental",
              programme_id: group.newCourse?.scope === "departmental" ? (group.newCourse.programmeIds?.[0] || null) : null,
            } as never);
            if (insertErr) {
              failed.push({ groupIndex: i, error: `Failed to insert question: ${insertErr.message}` });
              await service.storage.from("approved").remove(pageInserts.map((p) => p.file_url));
              continue;
            }

            const { error: pagesErr } = await service.from("past_question_pages").insert(pageInserts as never);
            if (pagesErr) {
              failed.push({ groupIndex: i, error: `Failed to insert pages: ${pagesErr.message}` });
              await service.storage.from("approved").remove(pageInserts.map((p) => p.file_url));
              continue;
            }

            if (movedPaths.length > 0) {
              await service.storage.from("pending").remove(movedPaths);
            }
            committed.push(questionId);

            // Notify students and admins about the newly published bulk-upload question
            const commitCode = group.newCourse?.code?.toUpperCase();
            const commitTitle = group.newCourse?.title;
            let finalCode = commitCode;
            let finalTitle = commitTitle;
            if (!finalCode) {
              const { data: commitCourse } = await service
                .from("courses")
                .select("code, title")
                .eq("id", courseId)
                .maybeSingle();
              const cc = commitCourse as unknown as { code: string; title: string } | null;
              if (cc) { finalCode = cc.code; finalTitle = cc.title; }
            }
            if (finalCode) {
              notifyCourseStudents(courseId, {
                type: "question_published",
                title: `New question available: ${finalCode}`,
                body: `${finalTitle || "New question"} — ${group.semester} semester ${group.year}/${Number(group.year) + 1}`,
                link: `/questions/${questionId}`,
              });
              notifyAdmins({
                type: "question_published",
                title: `Bulk upload: ${finalCode}`,
                body: `${finalTitle || "New question"} — ${group.semester} semester ${group.year}/${Number(group.year) + 1}`,
              });
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            logger.error({ event: "bulk_commit.group_failed", message: "Group commit failed", userId: user.id, metadata: { groupIndex: i, error: msg } });
            failed.push({ groupIndex: i, error: msg });
            const stagedFilesInGroup = group.pages.map((p) => p.stagedPath);
            await service.storage.from("pending").remove(stagedFilesInGroup);
          }
        }

        const { data: remainingFiles } = await service.storage
          .from("pending")
          .list(`bulk-staging/${batchId}`, { limit: 100 });
        if (remainingFiles && remainingFiles.length > 0) {
          const toDelete = remainingFiles.map((f) => `bulk-staging/${batchId}/${f.name}`);
          await service.storage.from("pending").remove(toDelete);
        }

        logger.info({ event: "bulk_commit.done", message: "Bulk commit completed", userId: user.id, metadata: { batchId, committed: committed.length, failed: failed.length }, durationMs: Date.now() - start });
        return NextResponse.json({ committed: committed.length, failed });
      }

      case "bulk-file-url": {
        const { stagedPath } = await req.json();
        if (!stagedPath) {
          return NextResponse.json({ error: "stagedPath required" }, { status: 400 });
        }
        const { data, error } = await service.storage
          .from("pending")
          .createSignedUrl(stagedPath, 3600);
        if (error) {
          logger.error({ event: "admin.bulk_file_url.error", message: "Failed to create signed URL", userId: user.id, metadata: { stagedPath, error: error.message } });
          return NextResponse.json({ error: error.message }, { status: 500 });
        }
        return NextResponse.json({ url: data.signedUrl });
      }

      case "send-broadcast": {
        const parsed = broadcastSchema.safeParse(jsonBody);
        if (!parsed.success) {
          return NextResponse.json({ error: parsed.error.errors[0]?.message || "Invalid input" }, { status: 400 });
        }

        const { subject, faculty_id, programme_id, level, student_ids } = parsed.data;
        let { html_body } = parsed.data;

        // Convert plain-text newlines to HTML if body contains no HTML tags
        if (!/<[a-z][\s\S]*>/i.test(html_body)) {
          html_body = html_body
            .split(/\n\n+/)
            .map((p) => `<p>${p.split("\n").join("<br>")}</p>`)
            .join("");
        }

        // Resolve faculty filter to programme IDs
        let programmeIds: string[] | undefined;
        if (faculty_id && validateUUID(faculty_id)) {
          const { data: programmes } = await service
            .from("programmes")
            .select("id")
            .eq("faculty_id", faculty_id);
          programmeIds = (programmes ?? []).map((p: unknown) => (p as { id: string }).id);
        }

        let studentFilterQuery = service
          .from("profiles")
          .select("id, auth_user_id, full_name, matric_number, current_level, programme_id")
          .eq("role", "student");

        if (student_ids && student_ids.length > 0) {
          studentFilterQuery = studentFilterQuery.in("id", student_ids);
        } else {
          if (programmeIds && programmeIds.length > 0) {
            studentFilterQuery = studentFilterQuery.in("programme_id", programmeIds);
          }
          if (programme_id) {
            studentFilterQuery = studentFilterQuery.eq("programme_id", programme_id);
          }
          if (level) {
            studentFilterQuery = studentFilterQuery.eq("current_level", level);
          }
        }

        const { data: rawStudents } = await studentFilterQuery;

        const students = (rawStudents ?? []) as Array<{ id: string; auth_user_id: string; full_name: string; matric_number: string | null; current_level: number | null; programme_id: string | null }>;

        if (students.length === 0) {
          return NextResponse.json({ error: "No students found to send to" }, { status: 400 });
        }

        const authResult = await service.auth.admin.listUsers({ perPage: 1000 });
        const emailMap = new Map<string, string>();
        if (authResult.data?.users) {
          for (const u of authResult.data.users) {
            if (u.id && u.email) emailMap.set(u.id, u.email);
          }
        }

        const { data: allProgrammes } = await service.from("programmes").select("id, name");
        const programmeNameMap = new Map<string, string>();
        if (allProgrammes) {
          for (const p of allProgrammes) {
            programmeNameMap.set(p.id, p.name);
          }
        }

        const { data: rawAdmin } = await service
          .from("profiles")
          .select("id")
          .eq("auth_user_id", user.id)
          .single();
        const adminProfile = rawAdmin as unknown as { id: string } | null;
        if (!adminProfile) {
          return NextResponse.json({ error: "Admin profile not found" }, { status: 500 });
        }

        const baseUrl = process.env.NEXT_PUBLIC_SITE_URL || "https://eqb.info";
        const replacePlaceholders = (
          text: string,
          student: { full_name: string; matric_number: string | null; current_level: number | null; programme_id: string | null },
          email: string,
          pMap: Map<string, string>,
        ): string => {
          const programme = student.programme_id ? pMap.get(student.programme_id) || "" : "";
          return text
            .replaceAll("{{full_name}}", student.full_name)
            .replaceAll("{{matric_number}}", student.matric_number ?? "")
            .replaceAll("{{email}}", email)
            .replaceAll("{{programme}}", programme)
            .replaceAll("{{level}}", String(student.current_level ?? ""))
            .replaceAll("{{login_url}}", `${baseUrl}/login`);
        }

        let successCount = 0;
        let failureCount = 0;
        const errors: Array<{ email: string; error: string }> = [];

        for (const student of students) {
          const email = emailMap.get(student.auth_user_id);
          if (!email) {
            failureCount++;
            errors.push({ email: student.auth_user_id, error: "No email found in auth" });
            continue;
          }
          try {
            const broadcastFrom = `EQB Admin <${process.env.ADMIN_INITIAL_EMAIL}>`;
            const personalizedSubject = replacePlaceholders(subject, student, email, programmeNameMap);
            const personalizedBody = replacePlaceholders(html_body, student, email, programmeNameMap);
            await sendEmail(email, personalizedSubject, personalizedBody, undefined, broadcastFrom);
            successCount++;
          } catch (err) {
            failureCount++;
            errors.push({ email, error: err instanceof Error ? err.message : String(err) });
          }
        }

        for (const student of students) {
          createNotification({
            user_id: student.id,
            type: "broadcast",
            title: subject,
            body: "A new broadcast has been sent to you.",
            metadata: { broadcast: true },
          });
        }

        const status = failureCount === 0 ? "completed" : successCount > 0 ? "partial" : "failed";

        await (service as any).from("broadcasts").insert({
          subject,
          html_body,
          sent_by: adminProfile.id,
          recipient_count: students.length,
          success_count: successCount,
          failure_count: failureCount,
          status,
          error_log: JSON.stringify(errors),
        } as never);

        logger.info({
          event: "admin.send_broadcast",
          message: "Broadcast sent",
          userId: user.id,
          metadata: { subject, total: students.length, success: successCount, failure: failureCount, status },
        });

        return NextResponse.json({ success: true, total: students.length, successCount, failureCount, status });
      }

      case "create-announcement": {
        const title = String(jsonBody?.title ?? "").trim();
        const body = String(jsonBody?.body ?? "").trim();
        const displayType = String(jsonBody?.display_type ?? "modal");
        const durationType = String(jsonBody?.duration_type ?? "once");
        const durationValue = parseInt(String(jsonBody?.duration_value ?? "1"), 10);

        if (!title || title.length > 200) {
          return NextResponse.json({ error: "Title is required (max 200 chars)" }, { status: 400 });
        }
        if (!body || body.length > 2000) {
          return NextResponse.json({ error: "Message body is required (max 2000 chars)" }, { status: 400 });
        }
        if (!["modal", "banner"].includes(displayType)) {
          return NextResponse.json({ error: "display_type must be 'modal' or 'banner'" }, { status: 400 });
        }
        if (!["once", "days", "weeks", "months"].includes(durationType)) {
          return NextResponse.json({ error: "Invalid duration_type" }, { status: 400 });
        }
        if (!Number.isInteger(durationValue) || durationValue < 1 || durationValue > 365) {
          return NextResponse.json({ error: "duration_value must be between 1 and 365" }, { status: 400 });
        }

        // Resolve the admin's profile id for created_by
        const { data: adminProfileRow } = await service
          .from("profiles")
          .select("id")
          .eq("auth_user_id", user.id)
          .single();
        const adminProfileId = (adminProfileRow as unknown as { id: string } | null)?.id ?? null;

        let expiresAt: string | null = null;
        if (durationType !== "once") {
          const ms =
            durationType === "days" ? durationValue * 86_400_000 :
            durationType === "weeks" ? durationValue * 7 * 86_400_000 :
            durationValue * 30 * 86_400_000;
          expiresAt = new Date(Date.now() + ms).toISOString();
        }

        const { data: created, error } = await (service as any)
          .from("announcements")
          .insert({
            title,
            body,
            display_type: displayType,
            duration_type: durationType,
            duration_value: durationType === "once" ? 1 : durationValue,
            is_active: true,
            created_by: adminProfileId,
            expires_at: expiresAt,
          } as never)
          .select("id")
          .single();
        if (error) throw error;

        logger.info({
          event: "admin.create_announcement",
          message: "Announcement created",
          userId: user.id,
          metadata: { announcementId: (created as { id: string })?.id, displayType, durationType },
        });

        return NextResponse.json({ success: true, id: (created as { id: string })?.id });
      }

      case "toggle-announcement": {
        const id = String(jsonBody?.id ?? "");
        const isActive = Boolean(jsonBody?.is_active);
        if (!validateUUID(id)) {
          return NextResponse.json({ error: "Invalid announcement id" }, { status: 400 });
        }
        const { error } = await (service as any)
          .from("announcements")
          .update({ is_active: isActive } as never)
          .eq("id", id);
        if (error) throw error;
        return NextResponse.json({ success: true });
      }

      case "delete-announcement": {
        const id = String(jsonBody?.id ?? "");
        if (!validateUUID(id)) {
          return NextResponse.json({ error: "Invalid announcement id" }, { status: 400 });
        }
        const { error } = await (service as any)
          .from("announcements")
          .delete()
          .eq("id", id);
        if (error) throw error;
        logger.info({ event: "admin.delete_announcement", message: "Announcement deleted", userId: user.id, metadata: { id } });
        return NextResponse.json({ success: true });
      }

      case "update-onboarding-email": {
        const welcome_email_enabled = jsonBody?.welcome_email_enabled === true;
        const welcome_email_subject = String(jsonBody?.welcome_email_subject ?? "").trim() || null;
        const welcome_email_body = String(jsonBody?.welcome_email_body ?? "").trim() || null;
        const welcome_email_html = String(jsonBody?.welcome_email_html ?? "").trim() || null;

        const { data: settingsRow } = await service
          .from("platform_settings")
          .select("id")
          .single();
        const settingsId = ((settingsRow as unknown as { id: string } | null)?.id) ?? "";
        const { error } = await service
          .from("platform_settings")
          .update({ welcome_email_enabled, welcome_email_subject, welcome_email_body, welcome_email_html } as never)
          .eq("id", settingsId);
        if (error) throw error;
        logger.info({ event: "admin.update_onboarding_email", message: "Onboarding email settings updated", userId: user.id });
        return NextResponse.json({ success: true });
      }

      case "preview-onboarding-email": {
        const baseUrl = process.env.NEXT_PUBLIC_SITE_URL || "https://eqb.info";
        const welcome = renderWelcomeEmail({
          config: {
            enabled: true, // preview ignores the enabled flag
            subject: String(jsonBody?.welcome_email_subject ?? "").trim() || null,
            body: String(jsonBody?.welcome_email_body ?? "").trim() || null,
            html: String(jsonBody?.welcome_email_html ?? "").trim() || null,
          },
          name: "Amara Okafor",
          email: "student@example.edu",
          loginUrl: `${baseUrl}/login`,
          hasMatric: false,
        });
        if (!welcome) {
          return NextResponse.json({ error: "Failed to render welcome email" }, { status: 500 });
        }
        return NextResponse.json({ subject: welcome.subject, html: welcome.html });
      }

      case "send-test-onboarding-email": {
        const { data: rawSettings } = await service
          .from("platform_settings")
          .select("welcome_email_enabled, welcome_email_subject, welcome_email_body, welcome_email_html")
          .single();
        const s = rawSettings as unknown as {
          welcome_email_enabled: boolean | null;
          welcome_email_subject: string | null;
          welcome_email_body: string | null;
          welcome_email_html: string | null;
        } | null;

        const { data: rawProfile } = await service
          .from("profiles")
          .select("full_name")
          .eq("auth_user_id", user.id)
          .single();
        const adminName = (rawProfile as unknown as { full_name: string } | null)?.full_name || "Admin";
        const adminEmail = user.email || "";
        if (!adminEmail) {
          return NextResponse.json({ error: "No email on admin account" }, { status: 400 });
        }

        const baseUrl = process.env.NEXT_PUBLIC_SITE_URL || "https://eqb.info";
        const welcome = renderWelcomeEmail({
          config: {
            enabled: true, // test send ignores the enabled flag
            subject: s?.welcome_email_subject ?? null,
            body: s?.welcome_email_body ?? null,
            html: s?.welcome_email_html ?? null,
          },
          name: adminName,
          email: adminEmail,
          loginUrl: `${baseUrl}/login`,
          hasMatric: false,
        });
        if (!welcome) {
          return NextResponse.json({ error: "Failed to render welcome email" }, { status: 500 });
        }

        await sendEmail(adminEmail, `[TEST] ${welcome.subject}`, welcome.html);
        logger.info({ event: "admin.test_onboarding_email", message: "Test onboarding email sent", userId: user.id });
        return NextResponse.json({ success: true });
      }

      default:
        logger.warn({ event: "admin.unknown_action", message: "Unknown admin action", userId: user.id, metadata: { action } });
        return NextResponse.json({ error: "Unknown action" }, { status: 400 });
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    logger.error({ event: "admin.error", message: "Admin API error", error: msg, durationMs: Date.now() - start });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
}

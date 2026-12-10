import "server-only";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { sendPushNotification } from "@/lib/push";

export interface NotificationPayload {
  title: string;
  body: string;
  url?: string;
  type?: string;
}

const EXCLUDED_STUDENT_STATUSES = new Set([
  "dropped_out",
  "inactive",
  "unadmitted",
  "pending",
]);

/**
 * Checks whether a student record is active, admitted, unblocked, and not soft-deleted.
 */
export function isStudentEligible(student: {
  status?: string | null;
  is_blocked?: boolean | null;
  is_deleted?: boolean | null;
}): boolean {
  if (student.is_deleted === true || student.is_blocked === true) return false;
  const normalizedStatus = String(student.status || "").trim().toLowerCase();
  if (normalizedStatus && EXCLUDED_STUDENT_STATUSES.has(normalizedStatus)) {
    return false;
  }
  return true;
}

/**
 * Filters candidate student IDs down to active, non-blocked, non-deleted, admitted students.
 */
export async function filterEligibleStudentIds(
  studentIds: string[]
): Promise<string[]> {
  const uniqueIds = Array.from(new Set(studentIds.filter(Boolean)));
  if (uniqueIds.length === 0) return [];

  const eligible = new Set<string>();
  const CHUNK_SIZE = 500;

  for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
    const { data, error } = await supabaseAdmin
      .from("students")
      .select("id, status, is_blocked, is_deleted")
      .in("id", chunk);

    if (error) {
      console.error("[notify] Failed to verify student eligibility:", error);
      continue;
    }

    data?.forEach((student) => {
      if (student.id && isStudentEligible(student)) {
        eligible.add(student.id);
      }
    });
  }

  return Array.from(eligible);
}

/**
 * Resolves unique eligible student IDs matching any given batches or course IDs/titles.
 */
export async function getEligibleStudentIdsByAudience(params: {
  batches?: string[];
  courseIds?: string[];
  courseTitles?: string[];
}): Promise<string[]> {
  const candidateIds = new Set<string>();
  const batches = Array.from(new Set((params.batches || []).map((b) => b.trim()).filter(Boolean)));
  const courseIds = Array.from(new Set((params.courseIds || []).map((c) => c.trim()).filter(Boolean)));
  const courseTitles = Array.from(
    new Set((params.courseTitles || []).map((t) => t.trim()).filter(Boolean))
  );

  const queries: Promise<void>[] = [];

  if (courseIds.length > 0) {
    queries.push(
      (async () => {
        const { data } = await supabaseAdmin
          .from("enrollments")
          .select("student_id")
          .in("course_id", courseIds);
        data?.forEach((e: { student_id: string }) => {
          if (e.student_id) candidateIds.add(e.student_id);
        });
      })()
    );
  }

  if (courseTitles.length > 0) {
    queries.push(
      (async () => {
        const { data } = await supabaseAdmin
          .from("students")
          .select("id, status, is_blocked, is_deleted")
          .in("course", courseTitles);
        data?.forEach((s) => {
          if (s.id && isStudentEligible(s)) candidateIds.add(s.id);
        });
      })()
    );
  }

  if (batches.length > 0) {
    queries.push(
      (async () => {
        const [fromStudents, fromEnrollments] = await Promise.all([
          supabaseAdmin
            .from("students")
            .select("id, status, is_blocked, is_deleted")
            .in("batch", batches),
          supabaseAdmin
            .from("enrollments")
            .select("student_id")
            .in("batch", batches),
        ]);
        fromStudents.data?.forEach((s) => {
          if (s.id && isStudentEligible(s)) candidateIds.add(s.id);
        });
        fromEnrollments.data?.forEach((e: { student_id: string }) => {
          if (e.student_id) candidateIds.add(e.student_id);
        });
      })()
    );
  }

  await Promise.all(queries);
  return await filterEligibleStudentIds(Array.from(candidateIds));
}

/**
 * Core notification dispatcher that:
 * 1. Inserts record into `notifications` (master record)
 * 2. Links recipients into `user_notifications`
 * 3. Dispatches Web Push notifications in parallel
 * 4. Catches errors so caller actions never fail
 */
async function dispatchNotifications(
  userIds: string[],
  payload: NotificationPayload,
  options?: { deduplicateWindowSeconds?: number; suppressDbInsert?: boolean }
): Promise<{ success: boolean; deliveredCount: number }> {
  const uniqueIds = Array.from(new Set(userIds.filter(Boolean)));
  if (uniqueIds.length === 0) {
    return { success: true, deliveredCount: 0 };
  }

  let shouldInsertDb = !options?.suppressDbInsert;

  if (shouldInsertDb && options?.deduplicateWindowSeconds && options.deduplicateWindowSeconds > 0) {
    try {
      const cutoff = new Date(
        Date.now() - options.deduplicateWindowSeconds * 1000
      ).toISOString();
      const { data: recentDup } = await supabaseAdmin
        .from("notifications")
        .select("id")
        .eq("title", payload.title)
        .eq("message", payload.body)
        .eq("type", payload.type || "alert")
        .gte("created_at", cutoff)
        .limit(1);

      if (recentDup && recentDup.length > 0) {
        shouldInsertDb = false;
      }
    } catch {
      // Ignore dedup lookup errors and proceed normally
    }
  }

  if (shouldInsertDb) {
    try {
      // 1. Create master notification record
      const { data: masterNotification, error: masterError } = await supabaseAdmin
        .from("notifications")
        .insert({
          title: payload.title,
          message: payload.body,
          type: payload.type || "alert",
        })
        .select("id")
        .single();

      if (masterError || !masterNotification) {
        console.error("[notify] Error creating master notification:", masterError);
      } else {
        // 2. Link each recipient in user_notifications table
        const userLinks = uniqueIds.map((userId) => ({
          user_id: userId,
          notification_id: masterNotification.id,
          is_read: false,
        }));

        const { error: linkError } = await supabaseAdmin
          .from("user_notifications")
          .insert(userLinks);

        if (linkError) {
          console.error("[notify] Error inserting user_notifications:", linkError);
        }
      }
    } catch (dbErr) {
      console.error("[notify] Database error while storing notification:", dbErr);
    }
  }

  // 3. Send Web Push to all recipients in parallel (fail-safe)
  try {
    const pushPromises = uniqueIds.map(async (userId) => {
      try {
        await sendPushNotification(userId, {
          title: payload.title,
          body: payload.body,
          url: payload.url,
          type: payload.type,
        });
      } catch (pushErr) {
        console.error(`[notify] Push delivery failed for user ${userId}:`, pushErr);
      }
    });

    await Promise.allSettled(pushPromises);
  } catch (err) {
    console.error("[notify] Unexpected error during push dispatch:", err);
  }

  return { success: true, deliveredCount: uniqueIds.length };
}

/**
 * Fetches active, unblocked admin user IDs.
 */
async function getActiveAdminIds(): Promise<string[]> {
  const { data: admins, error } = await supabaseAdmin
    .from("profiles")
    .select("id, is_blocked")
    .eq("role", "admin");

  if (error || !admins || admins.length === 0) {
    return [];
  }

  return admins
    .filter((a: { id: string; is_blocked?: boolean | null }) => a.id && !a.is_blocked)
    .map((a: { id: string }) => a.id);
}

/**
 * Sends notification and push to all registered, non-blocked admins.
 */
export async function notifyAdmins(
  payload: NotificationPayload,
  options?: { deduplicateWindowSeconds?: number }
) {
  try {
    const adminIds = await getActiveAdminIds();
    if (adminIds.length === 0) {
      console.warn("[notifyAdmins] No active admin profiles found.");
      return { success: true, deliveredCount: 0 };
    }

    return await dispatchNotifications(adminIds, payload, options);
  } catch (err) {
    console.error("[notifyAdmins] Error:", err);
    return { success: false, deliveredCount: 0 };
  }
}

/**
 * Verifies a submission and dispatches admin notification (internal server helper).
 */
export async function notifyVerifiedSubmissionToAdmins(data: {
  studentId?: string;
  assignmentId?: string;
  lessonId?: string;
  requireVerifiedSubmission?: boolean;
}) {
  if (!data.studentId || (!data.assignmentId && !data.lessonId)) {
    return { success: false, error: "studentId and assignmentId or lessonId are required" };
  }

  if (data.requireVerifiedSubmission !== false) {
    let subQuery = supabaseAdmin
      .from("submissions")
      .select("id, status")
      .eq("student_id", data.studentId);

    if (data.assignmentId) {
      subQuery = subQuery.eq("assignment_id", data.assignmentId);
    } else if (data.lessonId) {
      subQuery = subQuery.eq("lesson_id", data.lessonId);
    }

    const { data: verifiedSub } = await subQuery.maybeSingle();
    if (!verifiedSub) {
      return { success: false, error: "Verified submission not found" };
    }
  }

  let studentName = "Ek student";
  const { data: student } = await supabaseAdmin
    .from("students")
    .select("name")
    .eq("id", data.studentId)
    .maybeSingle();

  if (student?.name) {
    studentName = student.name;
  } else {
    const { data: profile } = await supabaseAdmin
      .from("profiles")
      .select("full_name")
      .eq("id", data.studentId)
      .maybeSingle();
    if (profile?.full_name) studentName = profile.full_name;
  }

  let itemTitle = "assignment";
  if (data.assignmentId) {
    const { data: assignment } = await supabaseAdmin
      .from("assignments")
      .select("title")
      .eq("id", data.assignmentId)
      .maybeSingle();
    if (assignment?.title) itemTitle = assignment.title;
  } else if (data.lessonId) {
    const { data: lesson } = await supabaseAdmin
      .from("lessons")
      .select("title")
      .eq("id", data.lessonId)
      .maybeSingle();
    if (lesson?.title) itemTitle = lesson.title;
  }

  const cleanName = studentName.replace(/[\r\n]+/g, " ").trim().slice(0, 60);
  const cleanTitle = itemTitle.replace(/[\r\n]+/g, " ").trim().slice(0, 80);

  const title = "Nayi Assignment Submission 📥".slice(0, 50);
  const body = `${cleanName} ne ${cleanTitle} submit kiya.`.slice(0, 120);

  return await notifyAdmins(
    {
      title,
      body,
      url: "/lms/projects",
      type: "assignment_submission",
    },
    { deduplicateWindowSeconds: 60 }
  );
}

/**
 * Sends notification and push to multiple eligible students
 */
export async function notifyStudents(
  studentIds: string[],
  payload: NotificationPayload
) {
  try {
    const eligibleIds = await filterEligibleStudentIds(studentIds);
    if (eligibleIds.length === 0) {
      return { success: true, deliveredCount: 0 };
    }
    return await dispatchNotifications(eligibleIds, payload);
  } catch (err) {
    console.error("[notifyStudents] Error:", err);
    return { success: false, deliveredCount: 0 };
  }
}

/**
 * Sends notification and push to a single student
 */
export async function notifyStudent(
  studentId: string,
  payload: NotificationPayload
) {
  return await notifyStudents([studentId], payload);
}

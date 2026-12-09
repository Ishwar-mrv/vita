import { NextResponse } from "next/server";
import { timingSafeEqual } from "crypto";
import { supabaseAdmin } from "@/lib/supabase-admin";
import {
  filterEligibleStudentIds,
  isStudentEligible,
  notifyStudent,
  notifyStudents,
} from "@/lib/notify";

function formatIstDate(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

/**
 * Periodically nudges active students (at most once every 3 days per student)
 * who still have pending/uncompleted published classes in their enrolled course.
 */
async function sendPendingCourseReminders(): Promise<number> {
  try {
    const [
      { data: enrollments },
      { data: modules },
      { data: lessons },
      { data: completedProgress },
      { data: recentNudges },
    ] = await Promise.all([
      supabaseAdmin
        .from("enrollments")
        .select("student_id, course_id, courses(id, title)"),
      supabaseAdmin.from("lms_modules").select("id, course_id"),
      supabaseAdmin
        .from("lessons")
        .select("id, module_id, lesson_type")
        .eq("status", "published"),
      supabaseAdmin
        .from("user_progress")
        .select("user_id, lesson_id")
        .eq("completed", true),
      supabaseAdmin
        .from("notification_history")
        .select("target_value")
        .eq("target_type", "pending_course_reminder")
        .gte("created_at", new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString()),
    ]);

    if (!enrollments || enrollments.length === 0 || !lessons || lessons.length === 0) {
      return 0;
    }

    const recentlyNotifiedIds = new Set(
      (recentNudges || [])
        .map((n: { target_value?: string | null }) => n.target_value)
        .filter((v): v is string => Boolean(v))
    );

    const eligibleStudentIds = new Set(
      await filterEligibleStudentIds(
        enrollments.map((e: { student_id: string }) => e.student_id)
      )
    );

    const moduleToCourse = new Map<string, string>();
    (modules || []).forEach((m: { id: string; course_id: string }) => {
      if (m.id && m.course_id) moduleToCourse.set(m.id, m.course_id);
    });

    // Map courseId -> Set<published class/lesson IDs> (exclude standalone MCQ quiz items if non-MCQ lessons exist)
    const courseLessonsMap = new Map<string, Set<string>>();
    lessons.forEach((l: { id: string; module_id: string; lesson_type?: string | null }) => {
      const courseId = moduleToCourse.get(l.module_id);
      if (!courseId) return;
      if (l.lesson_type === "mcq") return;
      const set = courseLessonsMap.get(courseId) || new Set<string>();
      set.add(l.id);
      courseLessonsMap.set(courseId, set);
    });

    const studentCompletedMap = new Map<string, Set<string>>();
    (completedProgress || []).forEach((p: { user_id: string; lesson_id: string }) => {
      if (!p.user_id || !p.lesson_id) return;
      const set = studentCompletedMap.get(p.user_id) || new Set<string>();
      set.add(p.lesson_id);
      studentCompletedMap.set(p.user_id, set);
    });

    // Evaluate first incomplete enrolled course per eligible student
    const payloadGroups = new Map<
      string,
      { title: string; body: string; studentIds: string[] }
    >();

    const seenStudents = new Set<string>();
    for (const enr of enrollments as Array<{
      student_id: string;
      course_id: string;
      courses?: { id?: string; title?: string } | Array<{ id?: string; title?: string }> | null;
    }>) {
      const studentId = enr.student_id;
      if (
        !studentId ||
        seenStudents.has(studentId) ||
        !eligibleStudentIds.has(studentId) ||
        recentlyNotifiedIds.has(studentId)
      ) {
        continue;
      }

      const courseLessonIds = courseLessonsMap.get(enr.course_id);
      if (!courseLessonIds || courseLessonIds.size === 0) continue;

      const completedSet = studentCompletedMap.get(studentId) || new Set<string>();
      let completedInCourse = 0;
      courseLessonIds.forEach((lid) => {
        if (completedSet.has(lid)) completedInCourse += 1;
      });

      const totalCount = courseLessonIds.size;
      const remainingCount = totalCount - completedInCourse;
      if (remainingCount <= 0) continue;

      seenStudents.add(studentId);
      const pct = Math.round((completedInCourse / totalCount) * 100);
      const courseRel = Array.isArray(enr.courses) ? enr.courses[0] : enr.courses;
      const courseTitle = courseRel?.title || "Course";
      const classWord = remainingCount === 1 ? "class" : "classes";

      const title = "Abhi Tak Class Baki Hai 📚";
      const body = `${courseTitle} me abhi ${remainingCount} ${classWord} baki hain (${pct}% complete). Please jaldi pura karein!`.slice(0, 120);

      const groupKey = `${title}::${body}`;
      const existingGroup = payloadGroups.get(groupKey);
      if (existingGroup) {
        existingGroup.studentIds.push(studentId);
      } else {
        payloadGroups.set(groupKey, { title, body, studentIds: [studentId] });
      }
    }

    let sentTotal = 0;
    const historyRows: Array<{
      title: string;
      message: string;
      type: string;
      target_type: string;
      target_value: string;
      sent_count: number;
    }> = [];

    for (const group of payloadGroups.values()) {
      await notifyStudents(group.studentIds, {
        title: group.title,
        body: group.body,
        url: "/curriculum",
        type: "course_progress",
      });
      sentTotal += group.studentIds.length;
      group.studentIds.forEach((sid) => {
        historyRows.push({
          title: group.title,
          message: group.body,
          type: "pending_course_reminder",
          target_type: "pending_course_reminder",
          target_value: sid,
          sent_count: 1,
        });
      });
    }

    if (historyRows.length > 0) {
      await supabaseAdmin.from("notification_history").insert(historyRows);
    }

    return sentTotal;
  } catch (err) {
    console.error("[cron/fee-reminders] Pending course reminders error:", err);
    return 0;
  }
}

/**
 * API Route: /api/cron/fee-reminders
 * Purpose: Automatically runs daily to send push notifications to students
 * whose fee installment due date is in 3 days, today, or overdue.
 *
 * Security:
 * - Fails closed (500) if CRON_SECRET is not configured.
 * - Requires 'Authorization: Bearer <CRON_SECRET>' header.
 * - Constant-time comparison via crypto.timingSafeEqual.
 */
export async function GET(request: Request) {
  try {
    const cronSecret = process.env.CRON_SECRET;
    if (!cronSecret) {
      console.error("[cron/fee-reminders] CRON_SECRET environment variable is missing.");
      return NextResponse.json({ error: "Server misconfiguration" }, { status: 500 });
    }

    const authHeader = request.headers.get("authorization") || "";
    const expectedHeader = `Bearer ${cronSecret}`;

    const bufA = Buffer.from(authHeader);
    const bufB = Buffer.from(expectedHeader);

    const isAuthorized = bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
    if (!isAuthorized) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Calculate dates in Asia/Kolkata (YYYY-MM-DD)
    const now = new Date();
    const todayStr = formatIstDate(now);

    const threeDaysLater = new Date(now);
    threeDaysLater.setDate(threeDaysLater.getDate() + 3);
    const threeDaysLaterStr = formatIstDate(threeDaysLater);

    const todayStartStr = `${todayStr}T00:00:00.000+05:30`;

    // Query pending installments due in <= 3 days (including today and overdue)
    const { data: installments, error: instError } = await supabaseAdmin
      .from("installments")
      .select(`
        id,
        amount,
        due_date,
        status,
        last_reminder_sent_at,
        fees (
          id,
          student_id,
          status,
          courses (
            title
          ),
          students (
            id,
            status,
            is_blocked,
            is_deleted
          )
        )
      `)
      .neq("status", "paid")
      .lte("due_date", threeDaysLaterStr)
      .order("due_date", { ascending: true });

    if (instError) {
      console.error("[cron/fee-reminders] Error fetching installments:", instError);
      return NextResponse.json({ error: "Database query failed" }, { status: 500 });
    }

    let sentCount = 0;
    let skippedCount = 0;

    if (installments && installments.length > 0) {
      for (const inst of installments) {
        const feeData = inst.fees as unknown as {
          id: string;
          student_id: string;
          status: string;
          courses?: { title?: string } | null;
          students?: {
            id?: string;
            status?: string | null;
            is_blocked?: boolean | null;
            is_deleted?: boolean | null;
          } | null;
        } | null;

        const studentId = feeData?.student_id;
        if (!studentId || (feeData?.students && !isStudentEligible(feeData.students))) {
          skippedCount++;
          continue;
        }

        // 1. Check if already sent today via last_reminder_sent_at
        if (inst.last_reminder_sent_at === todayStr) {
          skippedCount++;
          continue;
        }

        // 2. Fallback duplicate check via notification_history
        const { data: existingHistory } = await supabaseAdmin
          .from("notification_history")
          .select("id")
          .eq("target_type", "fee_reminder")
          .eq("target_value", inst.id)
          .gte("created_at", todayStartStr)
          .limit(1);

        if (existingHistory && existingHistory.length > 0) {
          skippedCount++;
          continue;
        }

        // 3. Compose concise Hindi message (no fee amount mentioned)
        const courseTitle = feeData?.courses?.title || "Course";
        const body = `Course: ${courseTitle} की फीस जमा करें। अगर फीस जमा हो गई है तो इस मैसेज को इग्नोर करें।`;

        // 4. Send notification to student (push + db notification record)
        try {
          await notifyStudent(studentId, {
            title: "Fee Due Reminder 💳",
            body,
            url: "/fees",
            type: "fee_reminder",
          });

          // 5. Update last_reminder_sent_at on installment
          await supabaseAdmin
            .from("installments")
            .update({ last_reminder_sent_at: todayStr })
            .eq("id", inst.id);

          // 6. Record in notification_history for auditing and deduplication
          await supabaseAdmin.from("notification_history").insert({
            title: "Fee Due Reminder 💳",
            message: body,
            type: "fee_reminder",
            target_type: "fee_reminder",
            target_value: inst.id,
            sent_count: 1,
          });

          sentCount++;
        } catch (sendErr) {
          console.error(`[cron/fee-reminders] Failed for installment ${inst.id}:`, sendErr);
        }
      }
    }

    const pendingCourseRemindersSent = await sendPendingCourseReminders();

    return NextResponse.json({
      success: true,
      message: "Fee & pending class reminders processed successfully.",
      total_checked: installments?.length || 0,
      reminders_sent: sentCount,
      reminders_skipped: skippedCount,
      pending_course_reminders_sent: pendingCourseRemindersSent,
    });
  } catch (error: unknown) {
    console.error("[cron/fee-reminders] Unexpected error:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}

export async function POST(request: Request) {
  return GET(request);
}

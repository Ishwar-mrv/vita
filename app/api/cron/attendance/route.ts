import { NextResponse } from "next/server";
import { timingSafeEqual } from "crypto";
import { supabaseAdmin } from "@/lib/supabase-admin";
import {
  filterEligibleStudentIds,
  getEligibleStudentIdsByAudience,
  isStudentEligible,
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

function formatShortIstDate(dateStr: string): string {
  try {
    const d = new Date(`${dateStr}T00:00:00+05:30`);
    if (!Number.isNaN(d.getTime())) {
      return d.toLocaleDateString("en-IN", {
        timeZone: "Asia/Kolkata",
        day: "numeric",
        month: "short",
      });
    }
  } catch {}
  return dateStr;
}

function formatClassTimeLabel(timeStr?: string | null): string {
  if (!timeStr) return "";
  const trimmed = timeStr.trim();
  const m12 = trimmed.match(/^(\d{1,2}:\d{2})(?::\d{2})?\s*(AM|PM)$/i);
  if (m12) return `${m12[1]} ${m12[2].toUpperCase()}`;
  const m24 = trimmed.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (m24) {
    const h = Number.parseInt(m24[1], 10);
    const period = h >= 12 ? "PM" : "AM";
    const h12 = h % 12 || 12;
    return `${h12}:${m24[2]} ${period}`;
  }
  return trimmed;
}

/**
 * Sends morning class reminders for today's scheduled classes (deduplicated per IST day).
 */
async function sendDailyClassReminders(todayIST: string): Promise<number> {
  try {
    const { data: alreadySent } = await supabaseAdmin
      .from("notification_history")
      .select("id")
      .eq("target_type", "daily_class_reminder")
      .eq("target_value", todayIST)
      .limit(1);

    if (alreadySent && alreadySent.length > 0) return 0;

    const [{ data: todaySchedules }, { data: todayEvents }] = await Promise.all([
      supabaseAdmin
        .from("schedules")
        .select("title, type, batch, course_id, start_time")
        .eq("date", todayIST),
      supabaseAdmin
        .from("events")
        .select("title, type, course_id, start_time, location")
        .eq("event_date", todayIST),
    ]);

    const holidayEvent = (todayEvents || []).find(
      (ev: { type?: string | null; location?: string | null; course_id?: string | null }) =>
        String(ev.type || "").toLowerCase() === "holiday" && !ev.course_id
    );

    if (holidayEvent) {
      const { data: activeStudents } = await supabaseAdmin
        .from("students")
        .select("id, status, is_blocked, is_deleted");

      const activeIds = (activeStudents || [])
        .filter((s) => s.id && isStudentEligible(s))
        .map((s) => s.id);

      if (activeIds.length > 0) {
        const title = "Aaj Institute Holiday Hai 📢";
        const body = `${holidayEvent.title || "Institute Holiday"} ki wajah se aaj regular classes nahi hongi.`.slice(0, 120);
        await notifyStudents(activeIds, {
          title,
          body,
          url: "/calendar",
          type: "schedule",
        });
        await supabaseAdmin.from("notification_history").insert({
          title,
          message: body,
          type: "daily_class_reminder",
          target_type: "daily_class_reminder",
          target_value: todayIST,
          sent_count: activeIds.length,
        });
      }
      return activeIds.length;
    }

    const scheduleRows = todaySchedules || [];
    if (scheduleRows.length === 0) return 0;

    const studentClassMap = new Map<string, string[]>();

    for (const sched of scheduleRows) {
      if (!sched.batch && !sched.course_id) continue;
      const recipientIds = await getEligibleStudentIdsByAudience({
        batches: sched.batch ? [sched.batch] : undefined,
        courseIds: !sched.batch && sched.course_id ? [sched.course_id] : undefined,
      });
      if (recipientIds.length === 0) continue;

      const timePart = formatClassTimeLabel(sched.start_time);
      const itemLabel = timePart
        ? `${sched.title || "Class"} (${timePart})`
        : sched.title || "Class";

      recipientIds.forEach((studentId) => {
        const existing = studentClassMap.get(studentId) || [];
        if (!existing.includes(itemLabel)) {
          existing.push(itemLabel);
          studentClassMap.set(studentId, existing);
        }
      });
    }

    if (studentClassMap.size === 0) return 0;

    // Group students sharing identical class summary so we batch notifications cleanly
    const payloadGroups = new Map<
      string,
      { title: string; body: string; studentIds: string[] }
    >();

    for (const [studentId, classLabels] of studentClassMap.entries()) {
      const title =
        classLabels.length > 1
          ? `Aaj ${classLabels.length} Classes Scheduled Hain 📅`
          : "Aaj Aapki Class Hai 📅";
      const summary = classLabels.slice(0, 3).join(", ");
      const extraCount = classLabels.length > 3 ? ` (+${classLabels.length - 3} more)` : "";
      const body = `Aaj ka schedule: ${summary}${extraCount}. Time par attend karein.`.slice(0, 120);

      const groupKey = `${title}::${body}`;
      const group = payloadGroups.get(groupKey);
      if (group) {
        group.studentIds.push(studentId);
      } else {
        payloadGroups.set(groupKey, { title, body, studentIds: [studentId] });
      }
    }

    let sentTotal = 0;
    for (const group of payloadGroups.values()) {
      await notifyStudents(group.studentIds, {
        title: group.title,
        body: group.body,
        url: "/calendar",
        type: "schedule",
      });
      sentTotal += group.studentIds.length;
    }

    await supabaseAdmin.from("notification_history").insert({
      title: "Morning Class Reminders 📅",
      message: `${sentTotal} students ko aaj ki classes ka reminder bheja gaya.`,
      type: "daily_class_reminder",
      target_type: "daily_class_reminder",
      target_value: todayIST,
      sent_count: sentTotal,
    });

    return sentTotal;
  } catch (err) {
    console.error("[cron/attendance] Daily class reminders error:", err);
    return 0;
  }
}

/**
 * Sends absentee & low-attendance reminders based on yesterday's finalized attendance
 * (only for courses that actually held classes yesterday so holidays don't false-alert).
 */
async function sendYesterdayAbsentReminders(yesterdayIST: string): Promise<number> {
  try {
    const { data: alreadySent } = await supabaseAdmin
      .from("notification_history")
      .select("id")
      .eq("target_type", "daily_absent_reminder")
      .eq("target_value", yesterdayIST)
      .limit(1);

    if (alreadySent && alreadySent.length > 0) return 0;

    // Skip if yesterday was an institute-wide holiday
    const { data: holidayEvents } = await supabaseAdmin
      .from("events")
      .select("id, course_id, type")
      .eq("event_date", yesterdayIST)
      .eq("type", "holiday")
      .is("course_id", null)
      .limit(1);

    if (holidayEvents && holidayEvents.length > 0) return 0;

    const { data: yestAttendance } = await supabaseAdmin
      .from("attendance")
      .select("student_id, course_id, status, courses(title)")
      .eq("date", yesterdayIST);

    if (!yestAttendance || yestAttendance.length === 0) return 0;

    // Only consider courses where attendance was actively taken (>= 1 present or late student)
    const heldCourseIds = new Set<string>();
    const courseTitles = new Map<string, string>();

    yestAttendance.forEach((row: {
      course_id: string;
      status: string;
      courses?: { title?: string } | Array<{ title?: string }> | null;
    }) => {
      if (row.course_id && (row.status === "present" || row.status === "late")) {
        heldCourseIds.add(row.course_id);
      }
      const rel = Array.isArray(row.courses) ? row.courses[0] : row.courses;
      if (row.course_id && rel?.title) {
        courseTitles.set(row.course_id, rel.title);
      }
    });

    if (heldCourseIds.size === 0) return 0;

    const rawAbsentRows = yestAttendance.filter(
      (row: { student_id: string; course_id: string; status: string }) =>
        row.status === "absent" && heldCourseIds.has(row.course_id)
    );
    if (rawAbsentRows.length === 0) return 0;

    const eligibleAbsentIds = new Set(
      await filterEligibleStudentIds(rawAbsentRows.map((r: { student_id: string }) => r.student_id))
    );

    const missedByStudent = new Map<string, Set<string>>();
    rawAbsentRows.forEach((row: { student_id: string; course_id: string }) => {
      if (!eligibleAbsentIds.has(row.student_id)) return;
      const set = missedByStudent.get(row.student_id) || new Set<string>();
      set.add(courseTitles.get(row.course_id) || "Class");
      missedByStudent.set(row.student_id, set);
    });

    if (missedByStudent.size === 0) return 0;

    // Compute recent overall attendance ratio for eligible absentee students to highlight <75%
    const lookbackDate = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);
    const lookbackStr = formatIstDate(lookbackDate);
    const { data: recentStats } = await supabaseAdmin
      .from("attendance")
      .select("student_id, course_id, status")
      .in("student_id", Array.from(missedByStudent.keys()))
      .gte("date", lookbackStr)
      .lte("date", yesterdayIST);

    const statsByStudent = new Map<string, { attended: number; total: number }>();
    (recentStats || []).forEach((r: { student_id: string; status: string }) => {
      const curr = statsByStudent.get(r.student_id) || { attended: 0, total: 0 };
      curr.total += 1;
      if (r.status === "present" || r.status === "late") curr.attended += 1;
      statsByStudent.set(r.student_id, curr);
    });

    const dateLabel = formatShortIstDate(yesterdayIST);
    const payloadGroups = new Map<
      string,
      { title: string; body: string; studentIds: string[] }
    >();

    for (const [studentId, courseSet] of missedByStudent.entries()) {
      const courseNames = Array.from(courseSet).join(", ");
      const stat = statsByStudent.get(studentId);
      const pct =
        stat && stat.total >= 3 ? Math.round((stat.attended / stat.total) * 100) : null;
      const isLow = pct !== null && pct < 75;

      const title = isLow ? "Low Attendance & Absence Alert ⚠️" : "Missed Class Reminder 📅";
      const pctSuffix = isLow ? ` (Attendance: ${pct}%)` : "";
      const body = `Kal (${dateLabel}) aap ${courseNames} class me absent the${pctSuffix}. Regular class attend karein.`.slice(0, 120);

      const key = `${title}::${body}`;
      const group = payloadGroups.get(key);
      if (group) {
        group.studentIds.push(studentId);
      } else {
        payloadGroups.set(key, { title, body, studentIds: [studentId] });
      }
    }

    let sentTotal = 0;
    for (const group of payloadGroups.values()) {
      await notifyStudents(group.studentIds, {
        title: group.title,
        body: group.body,
        url: "/attendance",
        type: "attendance_reminder",
      });
      sentTotal += group.studentIds.length;
    }

    await supabaseAdmin.from("notification_history").insert({
      title: "Absentee Follow-up Reminders ⚠️",
      message: `${sentTotal} students ko ${dateLabel} absent class reminder bheja gaya.`,
      type: "daily_absent_reminder",
      target_type: "daily_absent_reminder",
      target_value: yesterdayIST,
      sent_count: sentTotal,
    });

    return sentTotal;
  } catch (err) {
    console.error("[cron/attendance] Absentee reminders error:", err);
    return 0;
  }
}

/**
 * API Route: /api/cron/attendance
 * Purpose: Runs daily on Vercel Hobby cron (`0 1 * * *` = 06:30 AM IST):
 * 1. Initializes daily attendance rows
 * 2. Sends today's morning class / holiday reminders
 * 3. Sends yesterday's absentee & low-attendance reminders
 *
 * Strict protection (T5.1):
 * - Fails closed if CRON_SECRET is not configured.
 * - Only accepts 'Authorization: Bearer <CRON_SECRET>' header.
 * - Uses constant-time comparison against timing attacks.
 * - Uses privileged supabaseAdmin client.
 */
export async function GET(request: Request) {
  try {
    const cronSecret = process.env.CRON_SECRET;
    if (!cronSecret) {
      console.error("CRON_SECRET environment variable is missing.");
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

    // 1. Initialize daily attendance sheet
    const { data, error } = await supabaseAdmin.rpc("initialize_daily_attendance");

    if (error) {
      console.error("Cron RPC Error in daily attendance initialization:", error);
      return NextResponse.json({ error: "Cron execution failed" }, { status: 500 });
    }

    // 2. Run morning class & previous-day absentee reminders within same Hobby cron slot
    const now = new Date();
    const todayIST = formatIstDate(now);
    const yesterdayIST = formatIstDate(new Date(now.getTime() - 24 * 60 * 60 * 1000));

    const [classRemindersSent, absentRemindersSent] = await Promise.all([
      sendDailyClassReminders(todayIST),
      sendYesterdayAbsentReminders(yesterdayIST),
    ]);

    return NextResponse.json({
      success: true,
      message: "Daily attendance & student reminders processed successfully.",
      initialized_records_count: data,
      class_reminders_sent: classRemindersSent,
      absent_reminders_sent: absentRemindersSent,
    });
  } catch (error: unknown) {
    console.error("Cron daily attendance initialization API Error:", error);
    return NextResponse.json(
      { error: "Internal Server Error" },
      { status: 500 }
    );
  }
}

export async function POST(request: Request) {
  return GET(request);
}

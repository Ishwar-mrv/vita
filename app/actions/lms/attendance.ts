"use server";

import { requireAdmin } from "@/lib/require-admin";
import { notifyStudents } from "@/lib/notify";
import { supabaseAdmin } from "@/lib/supabase-admin";

type AttendanceStatusType = "present" | "late" | "absent";

function formatShortDateLabel(dateStr: string): string {
  try {
    const d = new Date(`${dateStr}T00:00:00`);
    if (!Number.isNaN(d.getTime())) {
      return d.toLocaleDateString("en-IN", { day: "numeric", month: "short" });
    }
  } catch {}
  return dateStr;
}

async function dispatchAttendanceAlerts(
  items: Array<{ student_id: string; course_id: string; date: string; status: AttendanceStatusType }>
) {
  if (!items || items.length === 0) return;

  try {
    const courseIds = Array.from(new Set(items.map((i) => i.course_id).filter(Boolean)));
    const { data: coursesData } = courseIds.length
      ? await supabaseAdmin.from("courses").select("id, title").in("id", courseIds)
      : { data: [] };

    const courseMap = new Map<string, string>();
    (coursesData || []).forEach((c: { id: string; title: string }) => {
      if (c.id) courseMap.set(c.id, c.title);
    });

    // Group recipients by (course_id | date | status) to avoid duplicate master notification rows
    const groups = new Map<
      string,
      { courseId: string; date: string; status: AttendanceStatusType; studentIds: string[] }
    >();

    for (const item of items) {
      const key = `${item.course_id}|${item.date}|${item.status}`;
      const existing = groups.get(key);
      if (existing) {
        existing.studentIds.push(item.student_id);
      } else {
        groups.set(key, {
          courseId: item.course_id,
          date: item.date,
          status: item.status,
          studentIds: [item.student_id],
        });
      }
    }

    await Promise.allSettled(
      Array.from(groups.values()).map((group) => {
        const courseTitle = courseMap.get(group.courseId) || "Class";
        const dateLabel = formatShortDateLabel(group.date);

        let title = "Attendance Updated";
        let body = `${courseTitle} (${dateLabel}) attendance update hui hai.`;

        if (group.status === "present") {
          title = "Attendance: Present ✅";
          body = `${courseTitle} (${dateLabel}) me aapki attendance Present mark hui hai.`;
        } else if (group.status === "late") {
          title = "Attendance: Late ⏰";
          body = `${courseTitle} (${dateLabel}) me aapki entry Late mark hui hai.`;
        } else if (group.status === "absent") {
          title = "Attendance: Absent ❌";
          body = `${courseTitle} (${dateLabel}) me aapko Absent mark kiya gaya hai.`;
        }

        return notifyStudents(group.studentIds, {
          title,
          body: body.slice(0, 120),
          url: "/attendance",
          type: "attendance",
        });
      })
    );
  } catch (err) {
    console.error("[attendance] Failed to dispatch status notifications:", err);
  }
}

/**
 * Initializes daily attendance records (as 'absent' by default) for all active 
 * enrolled students across all courses for the specified date (defaults to today).
 * Requires admin authentication.
 */
export async function initializeDailyAttendance(dateStr?: string) {
  try {
    const { supabase } = await requireAdmin();
    
    // Call the stored database function using RPC
    const { data, error } = await supabase.rpc("initialize_daily_attendance", {
      target_date: dateStr || undefined
    });

    if (error) {
      console.error("RPC Error in initializeDailyAttendance:", error);
      return { error: "Failed to initialize daily attendance" };
    }

    return { success: true, count: data };
  } catch (err: unknown) {
    console.error("Exception in initializeDailyAttendance:", err);
    return { error: err instanceof Error ? err.message : "Unauthorized" };
  }
}

export async function updateAttendanceCell(data: {
  student_id: string;
  course_id: string;
  date: string;
  status: AttendanceStatusType;
}) {
  try {
    const { supabase, user } = await requireAdmin();

    const { data: existingCell } = await supabase
      .from("attendance")
      .select("status")
      .eq("student_id", data.student_id)
      .eq("course_id", data.course_id)
      .eq("date", data.date)
      .maybeSingle();

    const checkInTime =
      data.status === "present" || data.status === "late"
        ? new Date().toISOString()
        : null;

    const { error } = await supabase.from("attendance").upsert(
      {
        student_id: data.student_id,
        course_id: data.course_id,
        date: data.date,
        status: data.status,
        marked_by: user.id,
        check_in_time: checkInTime,
      },
      { onConflict: "student_id,course_id,date" }
    );

    if (error) {
      console.error("Error in updateAttendanceCell:", error);
      return { error: "Attendance cell update nahi ho payi. Dobara koshish karein." };
    }

    if (!existingCell || existingCell.status !== data.status) {
      await dispatchAttendanceAlerts([
        {
          student_id: data.student_id,
          course_id: data.course_id,
          date: data.date,
          status: data.status,
        },
      ]);
    }

    return { success: true };
  } catch (err: unknown) {
    console.error("Exception in updateAttendanceCell:", err);
    return {
      error: err instanceof Error ? err.message : "Unauthorized",
    };
  }
}

/**
 * Saves bulk attendance for a course & date and notifies students whose status changed.
 */
export async function saveCourseAttendanceBatch(data: {
  course_id: string;
  date: string;
  entries: Array<{ student_id: string; status: AttendanceStatusType }>;
}) {
  try {
    const { supabase, user } = await requireAdmin();
    if (!data.course_id || !data.date || !Array.isArray(data.entries)) {
      return { error: "Invalid attendance payload." };
    }

    const { data: existingRows } = await supabase
      .from("attendance")
      .select("student_id, status")
      .eq("course_id", data.course_id)
      .eq("date", data.date);

    const prevMap = new Map<string, string>();
    (existingRows || []).forEach((r: { student_id: string; status: string }) => {
      prevMap.set(r.student_id, r.status);
    });

    const nowIso = new Date().toISOString();
    const records = data.entries.map((entry) => ({
      student_id: entry.student_id,
      course_id: data.course_id,
      date: data.date,
      status: entry.status,
      marked_by: user.id,
      check_in_time: entry.status === "present" || entry.status === "late" ? nowIso : null,
    }));

    if (records.length > 0) {
      const { error } = await supabase
        .from("attendance")
        .upsert(records, { onConflict: "student_id,course_id,date" });

      if (error) {
        console.error("Error in saveCourseAttendanceBatch:", error);
        return { error: "Failed to save attendance records." };
      }

      const changedAlerts = data.entries
        .filter((entry) => prevMap.get(entry.student_id) !== entry.status)
        .map((entry) => ({
          student_id: entry.student_id,
          course_id: data.course_id,
          date: data.date,
          status: entry.status,
        }));

      if (changedAlerts.length > 0) {
        await dispatchAttendanceAlerts(changedAlerts);
      }
    }

    return { success: true };
  } catch (err: unknown) {
    console.error("Exception in saveCourseAttendanceBatch:", err);
    return {
      error: err instanceof Error ? err.message : "Unauthorized",
    };
  }
}

export interface RosterStudent {
  id: string;
  name: string;
  student_id: string;
  photo_url?: string | null;
  enrollments: Array<{
    course_id: string;
    course_title: string;
    batch: string | null;
  }>;
}

export interface ScannerRosterData {
  date: string;
  roster: RosterStudent[];
  presentKeys: string[];
}

/**
 * Returns full active student roster, enrollments, and today's existing present records.
 * Uses Asia/Kolkata timezone on the server for accurate date calculation.
 */
export async function getScannerRoster(): Promise<
  | { success: true; data: ScannerRosterData }
  | { success: false; error: string }
> {
  try {
    const { supabase } = await requireAdmin();

    // Server-side IST date calculation (e.g. "2026-10-15")
    const todayIST = new Date().toLocaleDateString("en-CA", {
      timeZone: "Asia/Kolkata",
    });

    const [studentsRes, enrollmentsRes, attendanceRes] = await Promise.all([
      supabase
        .from("students")
        .select("id, name, student_id, photo_url, status")
        .eq("status", "active"),
      supabase
        .from("enrollments")
        .select("student_id, course_id, batch, courses(id, title)"),
      supabase
        .from("attendance")
        .select("student_id, course_id, status")
        .eq("date", todayIST)
        .eq("status", "present"),
    ]);

    if (studentsRes.error) throw studentsRes.error;
    if (enrollmentsRes.error) throw enrollmentsRes.error;
    if (attendanceRes.error) throw attendanceRes.error;

    const studentMap = new Map<string, RosterStudent>();
    (studentsRes.data || []).forEach((s) => {
      const normalizedCode = s.student_id ? s.student_id.toUpperCase().trim() : "";
      studentMap.set(s.id, {
        id: s.id,
        name: s.name || "Student",
        student_id: normalizedCode,
        photo_url: s.photo_url || null,
        enrollments: [],
      });
    });

    interface CourseJoin {
      id?: string;
      title?: string;
    }

    (enrollmentsRes.data || []).forEach((e) => {
      const student = studentMap.get(e.student_id);
      if (student) {
        const courseObj = e.courses as unknown as CourseJoin | null;
        student.enrollments.push({
          course_id: e.course_id,
          course_title: courseObj?.title || "Enrolled Course",
          batch: e.batch || null,
        });
      }
    });

    const roster = Array.from(studentMap.values());
    const presentKeys = (attendanceRes.data || []).map(
      (a) => `${a.student_id}|${a.course_id}`
    );

    return {
      success: true,
      data: {
        date: todayIST,
        roster,
        presentKeys,
      },
    };
  } catch (err: unknown) {
    console.error("Exception in getScannerRoster:", err);
    return {
      success: false,
      error: err instanceof Error ? err.message : "Roster fetch karne mein asafalta.",
    };
  }
}

export interface CheckInItem {
  student_id: string;
  course_id: string;
  date: string;
}

/**
 * High-speed batch check-in server action.
 * Takes array of check-in items, validates, checks already-present rows to preserve check_in_time,
 * and upserts in a single batch.
 */
export async function checkInStudents(items: CheckInItem[]): Promise<
  | { success: true; count: number; message?: string }
  | { success: false; error: string }
> {
  try {
    const { supabase, user } = await requireAdmin();

    if (!Array.isArray(items) || items.length === 0) {
      return { success: true, count: 0 };
    }

    // Input validation: UUID format and date YYYY-MM-DD
    const uuidRegex =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const dateRegex = /^\d{4}-\d{2}-\d{2}$/;

    const validItems = items.filter(
      (item) =>
        item &&
        uuidRegex.test(item.student_id) &&
        uuidRegex.test(item.course_id) &&
        dateRegex.test(item.date)
    );

    if (validItems.length === 0) {
      return { success: false, error: "Awaidh input data (Invalid check-in items)." };
    }

    // Check existing records to preserve original check_in_time for rows already present
    const studentIds = Array.from(new Set(validItems.map((i) => i.student_id)));
    const courseIds = Array.from(new Set(validItems.map((i) => i.course_id)));
    const dates = Array.from(new Set(validItems.map((i) => i.date)));

    const { data: existingRows } = await supabase
      .from("attendance")
      .select("student_id, course_id, date, status")
      .in("student_id", studentIds)
      .in("course_id", courseIds)
      .in("date", dates);

    const existingPresentSet = new Set(
      (existingRows || [])
        .filter((r) => r.status === "present")
        .map((r) => `${r.student_id}|${r.course_id}|${r.date}`)
    );

    // Filter out items already marked present
    const itemsToUpsert = validItems.filter(
      (item) => !existingPresentSet.has(`${item.student_id}|${item.course_id}|${item.date}`)
    );

    if (itemsToUpsert.length === 0) {
      return { success: true, count: 0, message: "Pehle se present hain." };
    }

    const serverNow = new Date().toISOString();
    const records = itemsToUpsert.map((item) => ({
      student_id: item.student_id,
      course_id: item.course_id,
      date: item.date,
      status: "present" as const,
      check_in_time: serverNow,
      marked_by: user.id,
    }));

    const { error: upsertError } = await supabase.from("attendance").upsert(records, {
      onConflict: "student_id,course_id,date",
    });

    if (upsertError) {
      console.error("Error in checkInStudents upsert:", upsertError);
      return { success: false, error: "Database mein attendance save nahi ho payi." };
    }

    await dispatchAttendanceAlerts(
      itemsToUpsert.map((item) => ({
        student_id: item.student_id,
        course_id: item.course_id,
        date: item.date,
        status: "present" as const,
      }))
    );

    return { success: true, count: records.length };
  } catch (err: unknown) {
    console.error("Exception in checkInStudents:", err);
    return {
      success: false,
      error: err instanceof Error ? err.message : "Unauthorized",
    };
  }
}

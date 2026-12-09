"use server";

import { requireAdmin } from "@/lib/require-admin";
import { revalidatePath } from "next/cache";
import { getEligibleStudentIdsByAudience, notifyStudents } from "@/lib/notify";

async function getStudentIdsForBatch(batch?: string, courseId?: string): Promise<string[]> {
  return await getEligibleStudentIdsByAudience({
    batches: batch ? [batch] : undefined,
    courseIds: !batch && courseId ? [courseId] : undefined,
  });
}

export async function createSchedule(data: {
  course_id?: string;
  batch?: string;
  type: 'class' | 'test' | 'assignment' | 'project' | 'quiz' | 'holiday' | 'event';
  title: string;
  description?: string;
  date: string;
  start_time?: string;
  end_time?: string;
}) {
  try {
    const { supabase } = await requireAdmin();

    if (data.type === 'holiday' || data.type === 'event') {
      const { error } = await supabase.from("events").insert({
        course_id: data.course_id || null,
        type: data.type,
        title: data.title,
        description: data.description || null,
        event_date: data.date,
        start_time: data.start_time || null,
        end_time: data.end_time || null,
        location: data.type === 'holiday' ? 'Institute-Wide' : 'Online'
      });

      if (error) return { error: "Failed to create event" };

      if (data.batch || data.course_id) {
        try {
          const studentIds = await getStudentIdsForBatch(data.batch, data.course_id);
          if (studentIds.length > 0) {
            await notifyStudents(studentIds, {
              title: data.type === "holiday" ? "Institute Holiday Notice 📢" : "Naya Event Update 📅",
              body: `${data.title}: ${data.date}${data.start_time ? ` (${data.start_time})` : ""}.`,
              url: "/calendar",
              type: "schedule",
            });
          }
        } catch (notifErr) {
          console.error("[createSchedule] Failed to notify event:", notifErr);
        }
      }

      revalidatePath("/schedule");
      revalidatePath("/calendar");
      return { success: true };
    }

    const { error } = await supabase.from("schedules").insert({
      course_id: data.course_id || null,
      batch: data.batch,
      type: data.type,
      title: data.title,
      description: data.description,
      date: data.date,
      start_time: data.start_time || null,
      end_time: data.end_time || null
    });

    if (error) return { error: "Failed to create schedule" };

    // Trigger 3: Send notification to related batch students
    try {
      const studentIds = await getStudentIdsForBatch(data.batch, data.course_id);
      if (studentIds.length > 0) {
        const timePart = data.start_time ? ` ko ${data.start_time}` : "";
        await notifyStudents(studentIds, {
          title: "Nayi Class Schedule 📅",
          body: `${data.title}: ${data.date}${timePart} par hai.`,
          url: "/calendar",
          type: "schedule"
        });
      }
    } catch (notifErr) {
      console.error("[createSchedule] Failed to notify students:", notifErr);
    }

    revalidatePath("/schedule");
    revalidatePath("/calendar");
    return { success: true };
  } catch (err: unknown) {
    console.error("createSchedule error:", err);
    return { error: err instanceof Error ? err.message : "Unauthorized" };
  }
}

export async function createBulkSchedule(items: Array<{
  course_id?: string;
  batch?: string;
  type: 'class' | 'test' | 'assignment' | 'project' | 'quiz' | 'holiday' | 'event';
  title: string;
  description?: string;
  date: string;
  start_time?: string;
  end_time?: string;
}>) {
  try {
    if (!items || items.length === 0) {
      return { error: "No items provided for scheduling" };
    }
    const { supabase } = await requireAdmin();

    const scheduleRecords: any[] = [];
    const eventRecords: any[] = [];

    for (const item of items) {
      if (item.type === 'holiday' || item.type === 'event') {
        eventRecords.push({
          course_id: item.course_id || null,
          type: item.type,
          title: item.title,
          description: item.description || null,
          event_date: item.date,
          start_time: item.start_time || null,
          end_time: item.end_time || null,
          location: item.type === 'holiday' ? 'Institute-Wide' : 'Online'
        });
      } else {
        scheduleRecords.push({
          course_id: item.course_id || null,
          batch: item.batch,
          type: item.type,
          title: item.title,
          description: item.description || null,
          date: item.date,
          start_time: item.start_time || null,
          end_time: item.end_time || null
        });
      }
    }

    if (scheduleRecords.length > 0) {
      const { error } = await supabase.from("schedules").insert(scheduleRecords);
      if (error) {
        console.error("Bulk schedule insert error:", error);
        return { error: `Failed to insert schedules: ${error.message}` };
      }
    }

    if (eventRecords.length > 0) {
      const { error } = await supabase.from("events").insert(eventRecords);
      if (error) {
        console.error("Bulk event insert error:", error);
        return { error: `Failed to insert events: ${error.message}` };
      }
    }

    // Trigger single consolidated notification across all targeted batches/courses
    try {
      const allBatches = items.map((item) => item.batch).filter((b): b is string => Boolean(b));
      const allCourseIds = items.map((item) => item.course_id).filter((c): c is string => Boolean(c));
      const studentIds = await getEligibleStudentIdsByAudience({
        batches: allBatches,
        courseIds: allBatches.length === 0 ? allCourseIds : undefined,
      });
      if (studentIds.length > 0) {
        await notifyStudents(studentIds, {
          title: "Nayi Classes Schedule Huin 📅",
          body: `Aapke batch ke liye ${items.length} nayi classes schedule ki gayi hain.`,
          url: "/calendar",
          type: "schedule"
        });
      }
    } catch (notifErr) {
      console.error("[createBulkSchedule] Failed to notify students:", notifErr);
    }

    revalidatePath("/schedule");
    revalidatePath("/calendar");
    return { success: true, count: items.length };
  } catch (err: unknown) {
    console.error("createBulkSchedule error:", err);
    return { error: err instanceof Error ? err.message : "Unauthorized" };
  }
}

export async function deleteSchedule(id: string) {
  try {
    const { supabase } = await requireAdmin();
    const [res1, res2] = await Promise.all([
      supabase.from("schedules").delete().eq("id", id),
      supabase.from("events").delete().eq("id", id)
    ]);
    if (res1.error && res2.error) return { error: "Failed to delete item" };
    revalidatePath("/schedule");
    revalidatePath("/calendar");
    return { success: true };
  } catch (err: unknown) {
    console.error("deleteSchedule error:", err);
    return { error: err instanceof Error ? err.message : "Unauthorized" };
  }
}

export async function updateScheduleDate(data: {
  id: string;
  date: string;
  isEvent?: boolean;
}) {
  try {
    const { supabase } = await requireAdmin();

    // Fetch existing schedule details for notification
    const { data: sched } = await supabase
      .from("schedules")
      .select("title, batch, course_id, start_time")
      .eq("id", data.id)
      .single();

    if (data.isEvent) {
      const { error } = await supabase
        .from("events")
        .update({ event_date: data.date })
        .eq("id", data.id);

      if (error) return { error: "Failed to update event date" };
    } else {
      const { data: updated, error } = await supabase
        .from("schedules")
        .update({ date: data.date })
        .eq("id", data.id)
        .select("id");

      if (error) return { error: "Failed to update schedule date" };

      if (!updated || updated.length === 0) {
        const { error: evError } = await supabase
          .from("events")
          .update({ event_date: data.date })
          .eq("id", data.id);
        if (evError) return { error: "Failed to update event date" };
      }
    }

    // Trigger 3: Send reschedule notification to related batch students
    try {
      const batch = sched?.batch;
      const courseId = sched?.course_id;
      const studentIds = await getStudentIdsForBatch(batch, courseId);
      if (studentIds.length > 0) {
        await notifyStudents(studentIds, {
          title: "Class Reschedule Hui ⏰",
          body: `${sched?.title || "Class"} reschedule hui: Nayi date ${data.date} hai.`,
          url: "/calendar",
          type: "schedule"
        });
      }
    } catch (notifErr) {
      console.error("[updateScheduleDate] Failed to notify students:", notifErr);
    }

    revalidatePath("/schedule");
    revalidatePath("/calendar");
    return { success: true };
  } catch (err: unknown) {
    console.error("updateScheduleDate error:", err);
    return { error: err instanceof Error ? err.message : "Unauthorized" };
  }
}

export async function duplicateSchedule(id: string, targetDate: string) {
  try {
    const { supabase } = await requireAdmin();
    
    const { data: item } = await supabase
      .from("schedules")
      .select("*")
      .eq("id", id)
      .single();

    if (item) {
      const { id: _, created_at: __, ...rest } = item;
      const { error } = await supabase.from("schedules").insert({
        ...rest,
        date: targetDate
      });
      if (error) return { error: "Failed to duplicate schedule" };
    } else {
      const { data: evItem } = await supabase
        .from("events")
        .select("*")
        .eq("id", id)
        .single();

      if (!evItem) return { error: "Item not found" };

      const { id: _, created_at: __, ...rest } = evItem;
      const { error } = await supabase.from("events").insert({
        ...rest,
        event_date: targetDate
      });
      if (error) return { error: "Failed to duplicate event" };
    }

    revalidatePath("/schedule");
    revalidatePath("/calendar");
    return { success: true };
  } catch (err: any) {
    console.error("duplicateSchedule error:", err);
    return { error: err.message || "Unauthorized" };
  }
}

export async function getCurriculumTopics(courseId: string) {
  try {
    const { supabase } = await requireAdmin();
    
    // 1. Fetch modules, chapters, and lessons
    const { data: modules, error } = await supabase
      .from("lms_modules")
      .select(`
        id,
        title,
        subtitle,
        order_index,
        batches,
        lms_chapters(
          id,
          title,
          order_index,
          batches,
          lessons(
            id,
            title,
            lesson_type,
            order_index,
            batches
          )
        ),
        lessons(
          id,
          title,
          lesson_type,
          chapter_id,
          order_index,
          batches
        )
      `)
      .eq("course_id", courseId)
      .order("order_index");

    if (error) {
      console.error("Error in getCurriculumTopics:", error);
      return { modules: [], tests: [], materials: [] };
    }

    // Sort and clean nested arrays
    const cleanedModules = (modules || []).map((mod: any) => {
      const sortedChapters = (mod.lms_chapters || [])
        .sort((a: any, b: any) => (a.order_index || 0) - (b.order_index || 0))
        .map((chap: any) => ({
          ...chap,
          lessons: (chap.lessons || []).sort((a: any, b: any) => (a.order_index || 0) - (b.order_index || 0))
        }));

      const uncategorizedLessons = (mod.lessons || [])
        .filter((l: any) => !l.chapter_id)
        .sort((a: any, b: any) => (a.order_index || 0) - (b.order_index || 0));

      return {
        ...mod,
        lms_chapters: sortedChapters,
        lessons: uncategorizedLessons
      };
    });

    // 2. Fetch tests for this course
    const { data: tests } = await supabase
      .from("tests")
      .select("id, title, batches")
      .eq("course_id", courseId);

    // 3. Fetch materials for this course
    const { data: materials } = await supabase
      .from("materials")
      .select("id, title, batches")
      .eq("course_id", courseId);

    return {
      modules: cleanedModules,
      tests: tests || [],
      materials: materials || []
    };
  } catch (err: any) {
    console.error("getCurriculumTopics error:", err);
    return { modules: [], tests: [], materials: [] };
  }
}

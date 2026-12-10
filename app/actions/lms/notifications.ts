"use server";

import { requireAdmin } from "@/lib/require-admin";
import { supabaseAdmin } from "@/lib/supabase-admin";
import {
  filterEligibleStudentIds,
  getEligibleStudentIdsByAudience,
  isStudentEligible,
} from "@/lib/notify";
import { sendPushNotification } from "@/lib/push";
import { revalidatePath } from "next/cache";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function sendNotification(data: {
  title: string;
  message: string;
  type: string;
  target_type: string;
  target_value?: string;
  url?: string;
}) {
  try {
    await requireAdmin();

    const title = data.title?.trim();
    const message = data.message?.trim();
    if (!title || !message) {
      return { error: "Title and message are required." };
    }

    const targetValue = data.target_value?.trim();
    let historyTargetValue = targetValue;
    let studentIds: string[] = [];

    // 1. Resolve eligible, active, admitted, non-blocked, non-deleted recipients
    if (data.target_type === "batch" && targetValue) {
      studentIds = await getEligibleStudentIdsByAudience({
        batches: [targetValue],
      });
    } else if (data.target_type === "course" && targetValue) {
      if (UUID_REGEX.test(targetValue)) {
        const { data: courseRow } = await supabaseAdmin
          .from("courses")
          .select("id, title")
          .eq("id", targetValue)
          .maybeSingle();

        const courseTitles = courseRow?.title ? [courseRow.title] : [];
        if (courseRow?.title) historyTargetValue = courseRow.title;

        studentIds = await getEligibleStudentIdsByAudience({
          courseIds: [targetValue],
          courseTitles,
        });
      } else {
        const { data: courseRow } = await supabaseAdmin
          .from("courses")
          .select("id, title")
          .ilike("title", targetValue)
          .maybeSingle();

        studentIds = await getEligibleStudentIdsByAudience({
          courseIds: courseRow?.id ? [courseRow.id] : undefined,
          courseTitles: [targetValue, ...(courseRow?.title ? [courseRow.title] : [])],
        });
      }
    } else if (
      (data.target_type === "student" || data.target_type === "individual") &&
      targetValue
    ) {
      studentIds = await filterEligibleStudentIds([targetValue]);
    } else {
      // All eligible active/admitted students
      const { data: allStudents } = await supabaseAdmin
        .from("students")
        .select("id, status, is_blocked, is_deleted");

      studentIds = (allStudents || [])
        .filter((s) => s.id && isStudentEligible(s))
        .map((s) => s.id);
    }

    const students = studentIds.map((id) => ({ id }));

    // 2. Create Record in 'notifications' table (Master Record)
    const { data: masterNotification, error: masterError } = await supabaseAdmin
      .from("notifications")
      .insert({
        title,
        message,
        type: data.type || "info",
      })
      .select()
      .single();

    if (masterError || !masterNotification) {
      console.error("Master Notification error:", masterError);
      return { error: "Failed to create notification" };
    }

    // 3. Create History Record (non-blocking log)
    const { error: historyError } = await supabaseAdmin
      .from("notification_history")
      .insert({
        title,
        message,
        type: data.type || "info",
        target_type: data.target_type,
        target_value: historyTargetValue,
        sent_count: students.length,
      });

    if (historyError) console.error("History error:", historyError);

    // 4. Link eligible students in 'user_notifications' table
    if (students.length > 0) {
      const userLinks = students.map((s) => ({
        user_id: s.id,
        notification_id: masterNotification.id,
        is_read: false,
      }));

      const { error: linkError } = await supabaseAdmin
        .from("user_notifications")
        .insert(userLinks);

      if (linkError) {
        console.error("user_notifications link error:", linkError);
        return { error: "Failed to link user notifications" };
      }

      // 5. Send Push Notifications in parallel without aborting batch on single failure
      let pushDelivered = 0;
      let pushFailed = 0;
      let pushSampleError: string | undefined;

      const pushResults = await Promise.allSettled(
        students.map((s) =>
          sendPushNotification(s.id, {
            title,
            body: message,
            url: data.url || "/notifications",
            type: data.type || "info",
          })
        )
      );

      for (const r of pushResults) {
        if (r.status === "fulfilled") {
          pushDelivered += r.value.deliveredCount || 0;
          pushFailed += r.value.failedCount || 0;
          if (
            !pushSampleError &&
            r.value.error &&
            r.value.error !== "No subscriptions found"
          ) {
            pushSampleError = r.value.error;
          }
        }
      }

      revalidatePath("/notifications");
      return {
        success: true,
        count: students.length,
        pushDelivered,
        pushFailed,
        pushSampleError,
      };
    }

    revalidatePath("/notifications");
    return {
      success: true,
      count: students.length,
      pushDelivered: 0,
      pushFailed: 0,
    };
  } catch (err: unknown) {
    console.error("sendNotification error:", err);
    return { error: err instanceof Error ? err.message : "Unauthorized" };
  }
}

export async function sendBatchNotification(data: {
  batch?: string;
  course_id?: string;
  title: string;
  body: string;
  url?: string;
}) {
  await requireAdmin();
  const targetType = data.batch
    ? "batch"
    : data.course_id
      ? "course"
      : "all";
  const targetValue = data.batch || data.course_id || undefined;

  return sendNotification({
    title: data.title,
    message: data.body,
    type: "alert",
    target_type: targetType,
    target_value: targetValue,
    url: data.url,
  });
}

/**
 * Sends a targeted notification & Web Push to an explicit list of student IDs (e.g. from Attendance sheet).
 */
export async function notifySelectedStudents(data: {
  studentIds: string[];
  title: string;
  message: string;
  type?: string;
  url?: string;
}) {
  try {
    await requireAdmin();

    const title = data.title?.trim();
    const message = data.message?.trim();
    if (!title || !message) {
      return { error: "Title and message are required." };
    }

    const eligibleIds = await filterEligibleStudentIds(data.studentIds || []);
    if (eligibleIds.length === 0) {
      return { error: "No eligible active students selected." };
    }

    const { data: masterNotification, error: masterError } = await supabaseAdmin
      .from("notifications")
      .insert({
        title,
        message,
        type: data.type || "info",
      })
      .select("id")
      .single();

    if (masterError || !masterNotification) {
      return { error: "Failed to create notification." };
    }

    const userLinks = eligibleIds.map((id) => ({
      user_id: id,
      notification_id: masterNotification.id,
      is_read: false,
    }));

    const { error: linkError } = await supabaseAdmin
      .from("user_notifications")
      .insert(userLinks);

    if (linkError) {
      return { error: "Failed to deliver notification links." };
    }

    await supabaseAdmin.from("notification_history").insert({
      title,
      message,
      type: data.type || "info",
      target_type: "selected_students",
      target_value: `${eligibleIds.length} students`,
      sent_count: eligibleIds.length,
    });

    let pushDelivered = 0;
    let pushFailed = 0;
    let pushSampleError: string | undefined;

    const pushResults = await Promise.allSettled(
      eligibleIds.map((studentId) =>
        sendPushNotification(studentId, {
          title,
          body: message,
          url: data.url || "/notifications",
          type: data.type || "info",
        })
      )
    );

    for (const r of pushResults) {
      if (r.status === "fulfilled") {
        pushDelivered += r.value.deliveredCount || 0;
        pushFailed += r.value.failedCount || 0;
        if (
          !pushSampleError &&
          r.value.error &&
          r.value.error !== "No subscriptions found"
        ) {
          pushSampleError = r.value.error;
        }
      }
    }

    revalidatePath("/notifications");
    return {
      success: true,
      count: eligibleIds.length,
      pushDelivered,
      pushFailed,
      pushSampleError,
    };
  } catch (err: unknown) {
    console.error("notifySelectedStudents error:", err);
    return { error: err instanceof Error ? err.message : "Unauthorized" };
  }
}

export async function deleteNotification(id: string) {
  try {
    await requireAdmin();
    if (!id) return { error: "Missing notification id" };

    // 1. Fetch master details first so matching notification_history row can also be cleaned up
    const { data: notif } = await supabaseAdmin
      .from("notifications")
      .select("id, title, message, created_at")
      .eq("id", id)
      .maybeSingle();

    const { error: unlinkError } = await supabaseAdmin
      .from("user_notifications")
      .delete()
      .eq("notification_id", id);
    if (unlinkError) {
      return { error: "Failed to remove recipient notification links" };
    }

    await supabaseAdmin.from("notification_history").delete().eq("id", id);

    if (notif?.title && notif?.message && notif?.created_at) {
      const createdMs = new Date(notif.created_at).getTime();
      if (!Number.isNaN(createdMs)) {
        const minIso = new Date(createdMs - 15_000).toISOString();
        const maxIso = new Date(createdMs + 15_000).toISOString();
        await supabaseAdmin
          .from("notification_history")
          .delete()
          .eq("title", notif.title)
          .eq("message", notif.message)
          .gte("created_at", minIso)
          .lte("created_at", maxIso);
      }
    }

    const { error } = await supabaseAdmin.from("notifications").delete().eq("id", id);
    if (error) return { error: "Failed to delete notification" };

    revalidatePath("/notifications");
    return { success: true };
  } catch (err: unknown) {
    console.error("deleteNotification error:", err);
    return { error: err instanceof Error ? err.message : "Unauthorized" };
  }
}

/**
 * Fetches notifications scoped to the signed-in admin user for the top navbar bell.
 */
export async function getAdminInboxNotifications() {
  try {
    const { user } = await requireAdmin();

    const [listRes, unreadRes] = await Promise.all([
      supabaseAdmin
        .from("user_notifications")
        .select(`
          id,
          is_read,
          created_at,
          notifications (
            id,
            title,
            message,
            type,
            created_at
          )
        `)
        .eq("user_id", user.id)
        .order("created_at", { ascending: false })
        .limit(8),
      supabaseAdmin
        .from("user_notifications")
        .select("id", { count: "exact", head: true })
        .eq("user_id", user.id)
        .eq("is_read", false),
    ]);

    return {
      userId: user.id,
      items: listRes.data || [],
      unreadCount: unreadRes.count || 0,
    };
  } catch {
    return { userId: null, items: [], unreadCount: 0 };
  }
}

export async function markAdminInboxRead(userNotificationId?: string) {
  try {
    const { user } = await requireAdmin();
    const nowIso = new Date().toISOString();

    if (userNotificationId) {
      await supabaseAdmin
        .from("user_notifications")
        .update({ is_read: true, read_at: nowIso })
        .eq("id", userNotificationId)
        .eq("user_id", user.id);
    } else {
      await supabaseAdmin
        .from("user_notifications")
        .update({ is_read: true, read_at: nowIso })
        .eq("user_id", user.id)
        .eq("is_read", false);
    }

    const { count } = await supabaseAdmin
      .from("user_notifications")
      .select("id", { count: "exact", head: true })
      .eq("user_id", user.id)
      .eq("is_read", false);

    return { success: true, unreadCount: count || 0 };
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : "Unauthorized" };
  }
}

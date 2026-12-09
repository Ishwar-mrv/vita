import { createServerSupabaseClient } from "@/lib/supabase-server";
import NotificationsClient from "@/components/lms/notifications/NotificationsClient";

export const unstable_instant = false;

export default async function AdminNotificationsPage() {
  const supabase = await createServerSupabaseClient();

  // 1. Fetch Notification History with Read Counts + delivery target metadata (bounded to recent 100 entries)
  const [{ data: notifications }, { data: historyRows }] = await Promise.all([
    supabase
      .from("notifications")
      .select(`
        *,
        user_notifications(is_read)
      `)
      .order("created_at", { ascending: false })
      .limit(100),
    supabase
      .from("notification_history")
      .select("id, title, message, target_type, target_value, created_at")
      .order("created_at", { ascending: false })
      .limit(150),
  ]);

  const formattedNotifications =
    notifications?.map((n: any) => {
      const nMs = new Date(n.created_at).getTime();
      const matchedHistory = (historyRows || []).find((h: any) => {
        if (h.id === n.id) return true;
        if (h.title !== n.title || h.message !== n.message) return false;
        const hMs = new Date(h.created_at).getTime();
        return !Number.isNaN(nMs) && !Number.isNaN(hMs) && Math.abs(hMs - nMs) <= 20_000;
      });

      return {
        ...n,
        target_type: matchedHistory?.target_type || n.target_type,
        target_value: matchedHistory?.target_value || n.target_value,
        total_delivered: n.user_notifications?.length || 0,
        read_count: n.user_notifications?.filter((un: any) => un.is_read).length || 0,
      };
    }) || [];

  // 2. Fetch unique batches from students
  const { data: studentsList } = await supabase
    .from("students")
    .select("batch")
    .not("batch", "is", null);

  const batches = Array.from(new Set(studentsList?.map((s) => s.batch))).filter(
    Boolean
  ).sort() as string[];

  // 3. Fetch courses for targeting
  const { data: courses } = await supabase
    .from("courses")
    .select("id, title")
    .order("title");

  // 4. Fetch students for targeting
  const { data: students } = await supabase
    .from("students")
    .select("id, name, student_id")
    .order("name");

  return (
    <div className="p-3 sm:p-6 lg:p-8 space-y-4 max-w-6xl mx-auto">
      {/* Page Header */}
      <div>
        <div className="flex items-center gap-2 mb-0.5">
          <h1 className="text-lg sm:text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
            Notification Center
          </h1>
          <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border border-slate-200/60 dark:border-slate-700">
            {formattedNotifications.length}{" "}
            {formattedNotifications.length === 1 ? "announcement" : "announcements"}
          </span>
        </div>
        <p className="text-xs text-slate-400 dark:text-slate-500">
          Broadcast institute announcements and targeted updates to students.
        </p>
      </div>

      <NotificationsClient
        initialNotifications={formattedNotifications}
        courses={courses || []}
        students={students || []}
        batches={batches}
      />
    </div>
  );
}

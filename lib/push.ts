import "server-only";
import webpush from "web-push";
import { supabaseAdmin } from "@/lib/supabase-admin";

const publicKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
const privateKey = process.env.VAPID_PRIVATE_KEY;

if (publicKey && privateKey) {
  try {
    webpush.setVapidDetails(
      "mailto:support@visionit.com",
      publicKey,
      privateKey
    );
  } catch (err) {
    console.error("Failed to initialize webpush VAPID details:", err);
  }
}

export async function sendPushNotification(
  userId: string,
  payload: { title: string; body: string; url?: string; type?: string; tag?: string }
) {
  if (!publicKey || !privateKey) {
    console.warn("VAPID keys not configured, skipping push notification.");
    return { success: false, error: "VAPID keys not configured" };
  }

  const { data: subscriptions, error } = await supabaseAdmin
    .from("push_subscriptions")
    .select("id, subscription")
    .eq("user_id", userId);

  if (error) {
    console.warn("[push] Failed to load subscriptions for user:", userId, error.message);
    return { success: false, error: error.message };
  }

  if (!subscriptions || subscriptions.length === 0) {
    return { success: false, error: "No subscriptions found" };
  }

  const results = await Promise.all(
    subscriptions.map(async (sub: { id?: string; subscription: webpush.PushSubscription }) => {
      try {
        await webpush.sendNotification(
          sub.subscription,
          JSON.stringify(payload)
        );
        return { success: true };
      } catch (err: unknown) {
        const webpushErr = err as { statusCode?: number; message?: string; body?: string };
        console.warn(
          `[push] Send failed (user=${userId}, status=${webpushErr.statusCode ?? "unknown"}):`,
          webpushErr.body || webpushErr.message
        );
        if (webpushErr.statusCode === 410 || webpushErr.statusCode === 404) {
          if (sub.id) {
            await supabaseAdmin
              .from("push_subscriptions")
              .delete()
              .eq("id", sub.id)
              .eq("user_id", userId);
          } else {
            await supabaseAdmin
              .from("push_subscriptions")
              .delete()
              .match({ user_id: userId, subscription: sub.subscription });
          }
        }
        return { success: false, error: webpushErr.message || "Failed to send notification" };
      }
    })
  );

  return { success: true, results };
}

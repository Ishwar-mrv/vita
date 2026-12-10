import "server-only";
import webpush from "web-push";
import { supabaseAdmin } from "@/lib/supabase-admin";

function cleanEnvKey(val?: string): string {
  return (val || "").trim().replace(/^["']|["']$/g, "");
}

function getVapidConfig() {
  const publicKey = cleanEnvKey(process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY);
  const privateKey = cleanEnvKey(process.env.VAPID_PRIVATE_KEY);
  return { publicKey, privateKey };
}

export async function sendPushNotification(
  userId: string,
  payload: { title: string; body: string; url?: string; type?: string; tag?: string }
): Promise<{
  success: boolean;
  deliveredCount: number;
  failedCount: number;
  error?: string;
  results?: Array<{ success: boolean; error?: string }>;
}> {
  const { publicKey, privateKey } = getVapidConfig();
  if (!publicKey || !privateKey) {
    console.warn("[push] VAPID keys not configured, skipping push notification.");
    return {
      success: false,
      deliveredCount: 0,
      failedCount: 0,
      error: "VAPID keys not configured on server",
    };
  }

  const serviceKey = cleanEnvKey(process.env.SUPABASE_SERVICE_ROLE_KEY);
  if (serviceKey.startsWith("sb_publishable_")) {
    console.warn("[push] SUPABASE_SERVICE_ROLE_KEY is a publishable key; RLS may hide push_subscriptions.");
  }

  const { data: subscriptions, error } = await supabaseAdmin
    .from("push_subscriptions")
    .select("id, subscription")
    .eq("user_id", userId);

  if (error) {
    console.warn("[push] Failed to load subscriptions for user:", userId, error.message);
    return { success: false, deliveredCount: 0, failedCount: 0, error: error.message };
  }

  if (!subscriptions || subscriptions.length === 0) {
    return { success: false, deliveredCount: 0, failedCount: 0, error: "No subscriptions found" };
  }

  const results = await Promise.all(
    subscriptions.map(async (sub: { id?: string; subscription: webpush.PushSubscription }) => {
      try {
        await webpush.sendNotification(sub.subscription, JSON.stringify(payload), {
          TTL: 86400,
          urgency: "high",
          vapidDetails: {
            subject: "mailto:support@visionitinstitute.com",
            publicKey,
            privateKey,
          },
        });
        return { success: true };
      } catch (err: unknown) {
        const webpushErr = err as { statusCode?: number; message?: string; body?: string };
        const detail =
          (webpushErr.body && webpushErr.body.trim()) ||
          webpushErr.message ||
          "Failed to send push notification";
        console.warn(
          `[push] Send failed (user=${userId}, status=${webpushErr.statusCode ?? "unknown"}):`,
          detail
        );
        if (
          webpushErr.statusCode === 410 ||
          webpushErr.statusCode === 404 ||
          webpushErr.statusCode === 403 ||
          webpushErr.statusCode === 401
        ) {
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
        return {
          success: false,
          error: webpushErr.statusCode ? `HTTP ${webpushErr.statusCode}: ${detail}` : detail,
        };
      }
    })
  );

  const deliveredCount = results.filter((r) => r.success).length;
  const failedCount = results.length - deliveredCount;
  const sampleError = results.find((r) => !r.success)?.error;

  return {
    success: deliveredCount > 0,
    deliveredCount,
    failedCount,
    error: deliveredCount > 0 ? undefined : sampleError,
    results,
  };
}

import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/require-admin";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { sendPushNotification } from "@/lib/push";

interface StoredPushPayload {
  endpoint: string;
  expirationTime?: number | null;
  keys?: { p256dh?: string; auth?: string };
  [key: string]: unknown;
}

interface StoredPushSubRow {
  id?: string;
  user_id?: string;
  subscription?: StoredPushPayload | null;
}

async function saveAdminPushSubscription(
  userId: string,
  subscription: StoredPushPayload
): Promise<{ errorMessage: string | null }> {
  try {
    await supabaseAdmin
      .from("push_subscriptions")
      .delete()
      .eq("subscription->>endpoint", subscription.endpoint)
      .neq("user_id", userId);
  } catch {
    // Ignore if JSON path filter is unsupported
  }

  const { data: existingRows, error: fetchError } = await supabaseAdmin
    .from("push_subscriptions")
    .select("id, subscription")
    .eq("user_id", userId);

  if (fetchError) {
    return { errorMessage: fetchError.message };
  }

  const rows = (existingRows || []) as StoredPushSubRow[];
  const matching = rows.filter(
    (row) => row.subscription?.endpoint === subscription.endpoint
  );

  const exactMatch = matching.find(
    (row) =>
      row.subscription?.keys?.p256dh === subscription.keys?.p256dh &&
      row.subscription?.keys?.auth === subscription.keys?.auth
  );

  if (exactMatch) {
    for (const extra of matching) {
      if (extra !== exactMatch && extra.id) {
        await supabaseAdmin.from("push_subscriptions").delete().eq("id", extra.id).eq("user_id", userId);
      }
    }
    return { errorMessage: null };
  }

  for (const stale of matching) {
    if (stale.id) {
      await supabaseAdmin.from("push_subscriptions").delete().eq("id", stale.id).eq("user_id", userId);
    } else if (stale.subscription) {
      await supabaseAdmin
        .from("push_subscriptions")
        .delete()
        .match({ user_id: userId, subscription: stale.subscription });
    }
  }

  const { error: insertError } = await supabaseAdmin
    .from("push_subscriptions")
    .insert({ user_id: userId, subscription });

  if (insertError) {
    const isRls =
      insertError.code === "42501" ||
      insertError.message?.toLowerCase().includes("row-level security");
    if (isRls) {
      console.error("[admin-push] RLS blocked push_subscriptions insert. Verify SUPABASE_SERVICE_ROLE_KEY is a secret/service_role key.");
      return {
        errorMessage:
          "Push subscription blocked by database permissions (verify SUPABASE_SERVICE_ROLE_KEY).",
      };
    }
    return { errorMessage: insertError.message };
  }

  return { errorMessage: null };
}

export async function GET() {
  try {
    const { user } = await requireAdmin();
    const { count } = await supabaseAdmin
      .from("push_subscriptions")
      .select("id", { count: "exact", head: true })
      .eq("user_id", user.id);

    const publicKey = (process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY || "").trim();
    const privateKey = (process.env.VAPID_PRIVATE_KEY || "").trim();
    const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

    return NextResponse.json({
      serverSubscriptionCount: count || 0,
      hasVapidPublicKey: Boolean(publicKey),
      hasVapidPrivateKey: Boolean(privateKey),
      hasServiceRoleKey: Boolean(serviceKey && !serviceKey.startsWith("sb_publishable_")),
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Unauthorized";
    return NextResponse.json({ error: msg }, { status: 401 });
  }
}

export async function POST(request: Request) {
  try {
    const { user } = await requireAdmin();
    const { searchParams } = new URL(request.url);
    const action = searchParams.get("action")?.trim();

    if (action === "test") {
      const result = await sendPushNotification(user.id, {
        title: "Vision Admin Test Alert 🔔",
        body: "OS notification bar push alerts active hain!",
        url: "/notifications",
        type: "info",
        tag: `admin-test-${Date.now()}`,
      });
      return NextResponse.json(result, {
        status: result.success ? 200 : 422,
      });
    }

    const body = await request.json().catch(() => ({}));
    const { subscription } = body as { subscription?: unknown };

    if (!subscription || typeof subscription !== "object" || Array.isArray(subscription)) {
      return NextResponse.json({ error: "Invalid push subscription" }, { status: 400 });
    }

    const subRecord = subscription as StoredPushPayload;
    if (typeof subRecord.endpoint !== "string" || !subRecord.endpoint.startsWith("https://")) {
      return NextResponse.json({ error: "Invalid subscription endpoint" }, { status: 400 });
    }

    const { errorMessage } = await saveAdminPushSubscription(user.id, subRecord);
    if (errorMessage) {
      return NextResponse.json({ error: errorMessage }, { status: 500 });
    }

    return NextResponse.json({ success: true });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Unauthorized";
    const status = msg.toLowerCase().includes("forbidden") ? 403 : 401;
    return NextResponse.json({ error: msg }, { status });
  }
}

export async function DELETE(request: Request) {
  try {
    const { user } = await requireAdmin();
    const { searchParams } = new URL(request.url);
    const endpoint = searchParams.get("endpoint")?.trim();

    if (endpoint) {
      const { data: rows } = await supabaseAdmin
        .from("push_subscriptions")
        .select("id, subscription")
        .eq("user_id", user.id);

      const matching = (rows || []).filter(
        (r: { subscription?: { endpoint?: string } | null }) =>
          r.subscription?.endpoint === endpoint
      );

      await Promise.all(
        matching.map((r: { id?: string; subscription?: unknown }) =>
          r.id
            ? supabaseAdmin.from("push_subscriptions").delete().eq("id", r.id).eq("user_id", user.id)
            : supabaseAdmin
                .from("push_subscriptions")
                .delete()
                .match({ user_id: user.id, subscription: r.subscription })
        )
      );
    } else {
      await supabaseAdmin.from("push_subscriptions").delete().eq("user_id", user.id);
    }

    return NextResponse.json({ success: true });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Unauthorized";
    return NextResponse.json({ error: msg }, { status: 401 });
  }
}

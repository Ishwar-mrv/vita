import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/require-admin";
import { supabaseAdmin } from "@/lib/supabase-admin";

export async function POST(request: Request) {
  try {
    const { user } = await requireAdmin();
    const body = await request.json().catch(() => ({}));
    const { subscription } = body as { subscription?: unknown };

    if (!subscription || typeof subscription !== "object" || Array.isArray(subscription)) {
      return NextResponse.json({ error: "Invalid push subscription" }, { status: 400 });
    }

    const subRecord = subscription as { endpoint?: unknown };
    if (typeof subRecord.endpoint !== "string" || !subRecord.endpoint.startsWith("https://")) {
      return NextResponse.json({ error: "Invalid subscription endpoint" }, { status: 400 });
    }

    // Prevent stale cross-user rows for the same browser endpoint
    try {
      await supabaseAdmin
        .from("push_subscriptions")
        .delete()
        .eq("subscription->>endpoint", subRecord.endpoint)
        .neq("user_id", user.id);
    } catch {
      // Ignore if JSON path filter is unsupported
    }

    const { error } = await supabaseAdmin
      .from("push_subscriptions")
      .upsert(
        {
          user_id: user.id,
          subscription,
        },
        { onConflict: "user_id,subscription" }
      );

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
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

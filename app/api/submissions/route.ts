import { NextResponse } from "next/server";
import { timingSafeEqual } from "crypto";
import { requireAdmin } from "@/lib/require-admin";
import { notifyVerifiedSubmissionToAdmins } from "@/lib/notify";

function hasValidWebhookToken(request: Request): boolean {
  const secret = process.env.INTERNAL_WEBHOOK_SECRET || process.env.CRON_SECRET;
  if (!secret) return false;

  const authHeader = request.headers.get("authorization") || "";
  const expected = `Bearer ${secret}`;
  const bufA = Buffer.from(authHeader);
  const bufB = Buffer.from(expected);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

export async function POST(req: Request) {
  try {
    const isWebhookAuthorized = hasValidWebhookToken(req);
    if (!isWebhookAuthorized) {
      try {
        await requireAdmin();
      } catch {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
      }
    }

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 });
    }

    const studentId =
      typeof (body.student_id || body.studentId) === "string"
        ? (body.student_id || body.studentId).trim()
        : "";
    const assignmentId =
      typeof (body.assignment_id || body.assignmentId) === "string"
        ? (body.assignment_id || body.assignmentId).trim()
        : undefined;
    const lessonId =
      typeof (body.lesson_id || body.lessonId) === "string"
        ? (body.lesson_id || body.lessonId).trim()
        : undefined;

    if (!studentId || (!assignmentId && !lessonId)) {
      return NextResponse.json(
        { error: "student_id and assignment_id or lesson_id are required" },
        { status: 400 }
      );
    }

    const result = await notifyVerifiedSubmissionToAdmins({
      studentId,
      assignmentId,
      lessonId,
      requireVerifiedSubmission: true,
    });

    if (!result.success) {
      return NextResponse.json(result, { status: 404 });
    }

    return NextResponse.json(result);
  } catch (err: unknown) {
    console.error("[api/submissions] Error:", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Internal Error" },
      { status: 500 }
    );
  }
}

"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight, Bell, BellRing, Loader2, Volume2, VolumeX, X } from "lucide-react";
import {
  isAdminNotificationSoundEnabled,
  playAdminNotificationSound,
  setAdminNotificationSoundEnabled,
  unlockAdminNotificationSound,
} from "@/lib/notification-sound";

export interface AdminFloatingToast {
  localId: string;
  dbId?: string;
  title: string;
  body: string;
  type: string;
  href: string;
}

interface AdminFloatingNotificationsProps {
  adminUserId: string | null;
  inboxItems: Array<{
    id: string;
    is_read?: boolean;
    created_at?: string;
    notifications?:
      | { title?: string | null; message?: string | null; type?: string | null }
      | Array<{ title?: string | null; message?: string | null; type?: string | null }>
      | null;
  }>;
  pushPermission: NotificationPermission;
  pushHasChecked: boolean;
  isPushSubscribed: boolean;
  isPushBusy: boolean;
  hasVapidKey: boolean;
  pushError: string | null;
  onEnablePush: () => Promise<boolean>;
  onMarkRead: (id: string) => Promise<void>;
  resolveHref: (type?: string) => string;
}

const ADMIN_PROMPT_DISMISS_KEY = "vision_admin_push_prompt_dismissed";
const MAX_SEEN_ADMIN_IDS = 60;
const DEDUP_WINDOW_MS = 120_000;
const AUTO_DISMISS_MS = 8_000;

function readSeenIds(key: string): string[] {
  try {
    const raw = window.localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function writeSeenIds(key: string, ids: string[]) {
  try {
    window.localStorage.setItem(key, JSON.stringify(Array.from(new Set(ids)).slice(-MAX_SEEN_ADMIN_IDS)));
  } catch {}
}

function fingerprint(title: string, body: string) {
  return `${title.trim().toLowerCase()}|${body.trim().toLowerCase()}`;
}

function AdminToastCountdownBar({ durationMs }: { durationMs: number }) {
  const [shrunk, setShrunk] = useState(false);

  useEffect(() => {
    const id = window.requestAnimationFrame(() => setShrunk(true));
    return () => window.cancelAnimationFrame(id);
  }, []);

  return (
    <div className="h-[3px] w-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
      <div
        className="h-full bg-blue-600 origin-left transition-all ease-linear"
        style={{
          width: shrunk ? "0%" : "100%",
          transitionDuration: `${durationMs}ms`,
        }}
      />
    </div>
  );
}

export function AdminFloatingNotifications({
  adminUserId,
  inboxItems,
  pushPermission,
  pushHasChecked,
  isPushSubscribed,
  isPushBusy,
  hasVapidKey,
  pushError,
  onEnablePush,
  onMarkRead,
  resolveHref,
}: AdminFloatingNotificationsProps) {
  const router = useRouter();
  const [toasts, setToasts] = useState<AdminFloatingToast[]>([]);
  const [showPushPrompt, setShowPushPrompt] = useState(false);
  const [promptError, setPromptError] = useState<string | null>(null);
  const [soundOn, setSoundOn] = useState(true);
  const recentFingerprintsRef = useRef<Map<string, number>>(new Map());
  const timersRef = useRef<Map<string, number>>(new Map());

  const dismissToast = useCallback((localId: string) => {
    const timer = timersRef.current.get(localId);
    if (timer) {
      window.clearTimeout(timer);
      timersRef.current.delete(localId);
    }
    setToasts((prev) => prev.filter((item) => item.localId !== localId));
  }, []);

  const queueToast = useCallback(
    (incoming: Omit<AdminFloatingToast, "localId">) => {
      const now = Date.now();
      const fp = fingerprint(incoming.title, incoming.body);
      const last = recentFingerprintsRef.current.get(fp);
      if (last && now - last < DEDUP_WINDOW_MS) return;
      recentFingerprintsRef.current.set(fp, now);

      const localId = `${now}-${Math.random().toString(36).slice(2, 7)}`;
      const item: AdminFloatingToast = { ...incoming, localId };
      setToasts((prev) => [item, ...prev].slice(0, 2));
      playAdminNotificationSound(incoming.type);

      const timer = window.setTimeout(() => {
        dismissToast(localId);
      }, AUTO_DISMISS_MS);
      timersRef.current.set(localId, timer);
    },
    [dismissToast]
  );

  // Surface newly arrived unread inbox alerts cleanly
  useEffect(() => {
    unlockAdminNotificationSound();
    const syncSoundId = window.requestAnimationFrame(() => {
      setSoundOn(isAdminNotificationSoundEnabled());
    });
    if (!adminUserId || !Array.isArray(inboxItems) || inboxItems.length === 0) {
      return () => window.cancelAnimationFrame(syncSoundId);
    }

    const storageKey = `vision_admin_seen_toast_${adminUserId}`;
    const seenIds = readSeenIds(storageKey);
    const seenSet = new Set(seenIds);
    const now = Date.now();
    const maxAgeMs = 48 * 60 * 60 * 1000;
    const toRecord: string[] = [];
    const toShow: Array<Omit<AdminFloatingToast, "localId">> = [];

    for (const row of inboxItems) {
      if (!row?.id || row.is_read || seenSet.has(row.id)) continue;
      toRecord.push(row.id);

      const notif = Array.isArray(row.notifications) ? row.notifications[0] : row.notifications;
      const title = notif?.title?.trim() || "Admin Alert";
      const body = notif?.message?.trim() || "";
      const type = String(notif?.type || "info").toLowerCase();
      const rowTime = row.created_at ? new Date(row.created_at).getTime() : now;
      const isRecent = Number.isNaN(rowTime) || now - rowTime <= maxAgeMs;

      if (isRecent && !recentFingerprintsRef.current.has(fingerprint(title, body))) {
        toShow.push({
          dbId: row.id,
          title,
          body,
          type,
          href: resolveHref(type),
        });
      }
    }

    if (toRecord.length > 0) {
      writeSeenIds(storageKey, [...seenIds, ...toRecord]);
    }

    if (toShow.length > 0) {
      const timer = window.setTimeout(() => {
        toShow
          .slice(0, 2)
          .reverse()
          .forEach((toast) => queueToast(toast));
      }, 0);
      return () => window.clearTimeout(timer);
    }
  }, [adminUserId, inboxItems, queueToast, resolveHref]);

  // Listen to Service Worker push arrivals
  useEffect(() => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;

    const handleSwMessage = (event: MessageEvent) => {
      if (event.data?.type !== "VISION_PUSH_RECEIVED") return;
      const payload = (event.data.payload || {}) as {
        title?: string;
        body?: string;
        type?: string;
        url?: string;
      };
      const type = String(payload.type || "info").toLowerCase();
      const href =
        payload.url && payload.url.startsWith("/") ? payload.url : resolveHref(type);

      queueToast({
        title: payload.title?.trim() || "Admin Alert",
        body: payload.body?.trim() || "New activity detected.",
        type,
        href,
      });
    };

    navigator.serviceWorker.addEventListener("message", handleSwMessage);
    return () => navigator.serviceWorker.removeEventListener("message", handleSwMessage);
  }, [queueToast, resolveHref]);

  // Show sleek push opt-in card once if permission === "default"
  useEffect(() => {
    if (
      !adminUserId ||
      !hasVapidKey ||
      !pushHasChecked ||
      process.env.NODE_ENV === "development"
    ) {
      return;
    }

    const dismissed = window.sessionStorage.getItem(ADMIN_PROMPT_DISMISS_KEY) === "1";
    if (pushPermission !== "default" || isPushSubscribed || dismissed) {
      const hideTimer = window.setTimeout(() => setShowPushPrompt(false), 0);
      return () => window.clearTimeout(hideTimer);
    }

    const timer = window.setTimeout(() => setShowPushPrompt(true), 1500);
    return () => window.clearTimeout(timer);
  }, [adminUserId, hasVapidKey, pushHasChecked, pushPermission, isPushSubscribed]);

  useEffect(() => {
    const activeTimers = timersRef.current;
    return () => {
      activeTimers.forEach((id) => window.clearTimeout(id));
      activeTimers.clear();
    };
  }, []);

  if (toasts.length === 0 && !showPushPrompt) return null;

  return (
    <div
      aria-live="polite"
      className="fixed top-20 right-4 sm:right-6 z-50 w-[calc(100vw-2rem)] max-w-sm flex flex-col gap-2.5 pointer-events-none"
    >
      {toasts.map((toast) => (
        <div
          key={toast.localId}
          role="status"
          className="pointer-events-auto rounded-2xl border border-slate-200/90 dark:border-slate-800 bg-white/95 dark:bg-slate-900/95 overflow-hidden shadow-[0_18px_42px_-12px_rgba(15,23,42,0.28)] backdrop-blur-xl animate-in slide-in-from-top-3 fade-in duration-200"
        >
          <div className="p-3.5 flex items-start gap-3">
            <div className="w-9 h-9 rounded-xl bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0 mt-0.5 ring-1 ring-inset ring-blue-500/15">
              <BellRing size={16} />
            </div>
            <button
              type="button"
              onClick={async () => {
                dismissToast(toast.localId);
                if (toast.dbId) await onMarkRead(toast.dbId);
                router.push(toast.href || "/notifications");
              }}
              className="flex-1 min-w-0 text-left cursor-pointer"
            >
              <div className="flex items-center gap-1.5 mb-0.5">
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-wide bg-blue-500/10 text-blue-600 dark:text-blue-400">
                  <span className="w-1.5 h-1.5 rounded-full bg-current animate-pulse" />
                  {toast.type ? toast.type.replace(/_/g, " ") : "Alert"}
                </span>
                <span className="text-[10px] font-medium text-slate-400">Just now</span>
              </div>
              <p className="text-xs font-bold text-slate-900 dark:text-white line-clamp-1">
                {toast.title}
              </p>
              {toast.body && (
                <p className="text-[11px] text-slate-500 dark:text-slate-400 line-clamp-2 mt-0.5 leading-relaxed">
                  {toast.body}
                </p>
              )}
              <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-blue-600 dark:text-blue-400 mt-1.5">
                <span>View Details</span>
                <ArrowRight size={11} />
              </span>
            </button>
            <div className="flex items-center gap-0.5 shrink-0">
              <button
                type="button"
                onClick={() => {
                  const next = !soundOn;
                  setSoundOn(next);
                  setAdminNotificationSoundEnabled(next);
                  if (next) playAdminNotificationSound("info", true);
                }}
                aria-label={soundOn ? "Mute admin notification sound" : "Unmute admin notification sound"}
                className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-white rounded-lg cursor-pointer"
              >
                {soundOn ? <Volume2 size={14} /> : <VolumeX size={14} />}
              </button>
              <button
                type="button"
                onClick={() => dismissToast(toast.localId)}
                aria-label="Dismiss notification"
                className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-white rounded-lg cursor-pointer"
              >
                <X size={14} />
              </button>
            </div>
          </div>
          <AdminToastCountdownBar durationMs={AUTO_DISMISS_MS} />
        </div>
      ))}

      {showPushPrompt && (
        <div
          role="region"
          aria-label="Enable admin push notifications"
          className="pointer-events-auto rounded-xl border border-blue-200 dark:border-blue-800/70 bg-white/95 dark:bg-slate-900/95 p-3.5 shadow-xl backdrop-blur-md animate-in slide-in-from-top-3 fade-in duration-200"
        >
          <div className="flex items-start gap-3">
            <div className="w-8 h-8 rounded-lg bg-blue-600 text-white flex items-center justify-center shrink-0 mt-0.5">
              <Bell size={15} />
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-xs font-bold text-slate-900 dark:text-white">
                Enable Admin Push Alerts
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 leading-snug">
                Naye submissions, enquiries aur payments ke live alerts paayein.
              </p>
              {(promptError || pushError) && (
                <p className="text-[11px] font-semibold text-rose-600 dark:text-rose-400 mt-1">
                  {promptError || pushError}
                </p>
              )}
              <div className="flex items-center gap-2 mt-2.5">
                <button
                  type="button"
                  disabled={isPushBusy}
                  onClick={async () => {
                    setPromptError(null);
                    const ok = await onEnablePush();
                    if (ok) {
                      setShowPushPrompt(false);
                      queueToast({
                        title: "Admin Push Alerts Enabled",
                        body: "Ab aapko browser alerts bhi milenge.",
                        type: "info",
                        href: "/notifications",
                      });
                    } else {
                      setPromptError(pushError || "Could not enable push alerts.");
                    }
                  }}
                  className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-[11px] font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  {isPushBusy ? (
                    <>
                      <Loader2 size={12} className="animate-spin" />
                      <span>Enabling...</span>
                    </>
                  ) : (
                    <span>Enable Alerts</span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    try {
                      window.sessionStorage.setItem(ADMIN_PROMPT_DISMISS_KEY, "1");
                    } catch {}
                    setShowPushPrompt(false);
                  }}
                  className="px-2.5 py-1.5 rounded-lg text-[11px] font-medium text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  Later
                </button>
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                try {
                  window.sessionStorage.setItem(ADMIN_PROMPT_DISMISS_KEY, "1");
                } catch {}
                setShowPushPrompt(false);
              }}
              aria-label="Close push prompt"
              className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-white rounded-lg cursor-pointer shrink-0"
            >
              <X size={14} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

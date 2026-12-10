"use client";

import { useState, useEffect, useCallback } from "react";

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function keysMatch(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  if (!a) return false;
  const view = new Uint8Array(a);
  if (view.length !== b.length) return false;
  for (let i = 0; i < view.length; i++) {
    if (view[i] !== b[i]) return false;
  }
  return true;
}

export function useAdminPushNotifications(adminId: string | null) {
  const vapidPublicKey = (process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY || "")
    .trim()
    .replace(/^["']|["']$/g, "");
  const [permission, setPermission] = useState<NotificationPermission>("default");
  const [hasChecked, setHasChecked] = useState(false);
  const [isSubscribed, setIsSubscribed] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [pushError, setPushError] = useState<string | null>(null);

  const registerAndSubscribe = useCallback(async (showDevWarning = false): Promise<boolean> => {
    if (process.env.NODE_ENV === "development") {
      if (showDevWarning) {
        setPushError("Admin push alerts activate in production builds.");
      }
      return false;
    }
    if (!adminId || !vapidPublicKey || typeof window === "undefined") {
      if (showDevWarning && !vapidPublicKey) {
        setPushError("NEXT_PUBLIC_VAPID_PUBLIC_KEY is missing in environment configuration.");
      }
      return false;
    }
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
      if (showDevWarning) setPushError("Browser does not support push notifications.");
      return false;
    }

    setIsLoading(true);
    setPushError(null);
    try {
      const registration = await navigator.serviceWorker.register("/sw.js", {
        scope: "/",
      });
      await navigator.serviceWorker.ready;

      const expectedKey = urlBase64ToUint8Array(vapidPublicKey);
      let sub = await registration.pushManager.getSubscription();
      const storedKey = localStorage.getItem(`vision_admin_push_vapid_key_${adminId}`);
      const keyMismatch =
        (sub?.options?.applicationServerKey &&
          !keysMatch(sub.options.applicationServerKey, expectedKey)) ||
        (Boolean(sub) && storedKey !== null && storedKey !== vapidPublicKey);

      if (sub && keyMismatch) {
        const staleEndpoint = sub.endpoint;
        await sub.unsubscribe().catch(() => {});
        await fetch(
          `/api/notifications/push?endpoint=${encodeURIComponent(staleEndpoint)}`,
          { method: "DELETE", credentials: "same-origin" }
        ).catch(() => {});
        sub = null;
      }

      if (!sub) {
        sub = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: expectedKey.buffer as ArrayBuffer,
        });
      }

      const res = await fetch("/api/notifications/push", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ subscription: sub.toJSON() }),
      });

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        const msg =
          typeof errData?.error === "string" && errData.error.trim()
            ? errData.error
            : "Failed to save admin push subscription.";
        setPushError(msg);
        setIsSubscribed(false);
        return false;
      }

      try {
        localStorage.setItem(`vision_admin_push_vapid_key_${adminId}`, vapidPublicKey);
      } catch {}
      setIsSubscribed(true);
      return true;
    } catch (error) {
      const msg =
        error instanceof Error && error.message
          ? error.message
          : "Failed to subscribe to push notifications.";
      setPushError(msg);
      console.error("[admin-push] Failed to subscribe:", error);
      return false;
    } finally {
      setIsLoading(false);
    }
  }, [adminId, vapidPublicKey]);

  const requestPermission = useCallback(async (): Promise<boolean> => {
    if (typeof window === "undefined" || !("Notification" in window)) return false;

    setIsLoading(true);
    setPushError(null);
    try {
      const result = await window.Notification.requestPermission();
      setPermission(result);
      if (result === "granted") {
        return await registerAndSubscribe(true);
      }
      if (result === "denied") {
        setPushError("Browser blocked notification permission.");
      }
      return false;
    } catch (error) {
      setPushError(error instanceof Error ? error.message : "Permission request failed.");
      console.error("[admin-push] Permission request failed:", error);
      return false;
    } finally {
      setIsLoading(false);
    }
  }, [registerAndSubscribe]);

  const unsubscribe = useCallback(async (): Promise<void> => {
    if (typeof window === "undefined" || !("serviceWorker" in navigator)) return;
    setIsLoading(true);
    setPushError(null);
    try {
      const reg = await navigator.serviceWorker.getRegistration("/");
      const sub = await reg?.pushManager?.getSubscription();
      const endpoint = sub?.endpoint;
      if (sub) await sub.unsubscribe().catch(() => {});
      await fetch(
        endpoint
          ? `/api/notifications/push?endpoint=${encodeURIComponent(endpoint)}`
          : "/api/notifications/push",
        { method: "DELETE", credentials: "same-origin" }
      );
      setIsSubscribed(false);
    } catch (error) {
      console.error("[admin-push] Unsubscribe failed:", error);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!adminId || typeof window === "undefined" || !("Notification" in window)) return;
    let cancelled = false;

    const sync = async () => {
      const perm = window.Notification.permission;
      let existingSub: PushSubscription | null = null;
      if ("serviceWorker" in navigator) {
        const reg = await navigator.serviceWorker.getRegistration("/").catch(() => undefined);
        existingSub = (await reg?.pushManager?.getSubscription().catch(() => null)) ?? null;
      }
      if (!cancelled) {
        setPermission(perm);
        setIsSubscribed(Boolean(existingSub));
        setHasChecked(true);
      }
      if (perm === "granted") {
        await registerAndSubscribe(false);
      }
    };

    sync();
    return () => {
      cancelled = true;
    };
  }, [adminId, registerAndSubscribe]);

  const sendTestPush = useCallback(async (): Promise<{ ok: boolean; message: string }> => {
    if (typeof window === "undefined" || !("Notification" in window)) {
      return { ok: false, message: "Browser does not support notifications." };
    }
    if (window.Notification.permission !== "granted") {
      const ok = await requestPermission();
      if (!ok) {
        return { ok: false, message: "Allow notification permission first." };
      }
    } else {
      await registerAndSubscribe(true);
    }

    try {
      const res = await fetch("/api/notifications/push?action=test", {
        method: "POST",
        credentials: "same-origin",
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        return {
          ok: true,
          message: `Test push sent (${data.deliveredCount || 1} device). Check OS notification bar!`,
        };
      }
      const diagRes = await fetch("/api/notifications/push", {
        credentials: "same-origin",
      }).catch(() => null);
      const diag = diagRes?.ok ? await diagRes.json().catch(() => ({})) : {};
      if (diag.hasServiceRoleKey === false) {
        return {
          ok: false,
          message: "Server SUPABASE_SERVICE_ROLE_KEY is missing/invalid.",
        };
      }
      if (diag.hasVapidPrivateKey === false) {
        return {
          ok: false,
          message: "Server VAPID_PRIVATE_KEY is missing.",
        };
      }
      return { ok: false, message: data.error || "Test push failed." };
    } catch {
      return { ok: false, message: "Network error sending test push." };
    }
  }, [registerAndSubscribe, requestPermission]);

  return {
    permission,
    hasChecked,
    isSubscribed,
    isLoading,
    error: pushError,
    hasVapidKey: Boolean(vapidPublicKey),
    requestPermission,
    unsubscribe,
    sendTestPush,
  };
}

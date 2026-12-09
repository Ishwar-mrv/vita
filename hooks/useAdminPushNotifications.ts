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
  const vapidPublicKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY || "";
  const [permission, setPermission] = useState<NotificationPermission>(() => {
    if (typeof window !== "undefined" && "Notification" in window) {
      return window.Notification.permission;
    }
    return "default";
  });
  const [isSubscribed, setIsSubscribed] = useState(false);
  const [isLoading, setIsLoading] = useState(false);

  const registerAndSubscribe = useCallback(async (): Promise<boolean> => {
    if (process.env.NODE_ENV === "development") return false;
    if (!adminId || !vapidPublicKey || typeof window === "undefined") return false;
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) return false;

    setIsLoading(true);
    try {
      const registration = await navigator.serviceWorker.register("/sw.js", {
        scope: "/",
      });
      await navigator.serviceWorker.ready;

      const expectedKey = urlBase64ToUint8Array(vapidPublicKey);
      let sub = await registration.pushManager.getSubscription();

      if (sub && sub.options?.applicationServerKey && !keysMatch(sub.options.applicationServerKey, expectedKey)) {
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

      setIsSubscribed(res.ok);
      return res.ok;
    } catch (error) {
      console.error("[admin-push] Failed to subscribe:", error);
      return false;
    } finally {
      setIsLoading(false);
    }
  }, [adminId, vapidPublicKey]);

  const requestPermission = useCallback(async (): Promise<boolean> => {
    if (typeof window === "undefined" || !("Notification" in window)) return false;

    setIsLoading(true);
    try {
      const result = await window.Notification.requestPermission();
      setPermission(result);
      if (result === "granted") {
        return await registerAndSubscribe();
      }
      return false;
    } catch (error) {
      console.error("[admin-push] Permission request failed:", error);
      return false;
    } finally {
      setIsLoading(false);
    }
  }, [registerAndSubscribe]);

  const unsubscribe = useCallback(async (): Promise<void> => {
    if (typeof window === "undefined" || !("serviceWorker" in navigator)) return;
    setIsLoading(true);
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
      if (!cancelled) setPermission(perm);
      if (perm === "granted") {
        await registerAndSubscribe();
      }
    };

    sync();
    return () => {
      cancelled = true;
    };
  }, [adminId, registerAndSubscribe]);

  return {
    permission,
    isSubscribed,
    isLoading,
    hasVapidKey: Boolean(vapidPublicKey),
    requestPermission,
    unsubscribe,
  };
}

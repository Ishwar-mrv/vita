"use client";

const SOUND_PREF_KEY = "vision_admin_notification_sound_enabled";

let sharedAudioCtx: AudioContext | null = null;
let unlockAttached = false;

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  if (!sharedAudioCtx) {
    sharedAudioCtx = new AudioCtx();
  }
  return sharedAudioCtx;
}

export function isAdminNotificationSoundEnabled(): boolean {
  if (typeof window === "undefined") return true;
  try {
    const raw = window.localStorage.getItem(SOUND_PREF_KEY);
    return raw === null ? true : raw !== "false";
  } catch {
    return true;
  }
}

export function setAdminNotificationSoundEnabled(enabled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SOUND_PREF_KEY, enabled ? "true" : "false");
  } catch {}
}

export function unlockAdminNotificationSound(): void {
  if (typeof window === "undefined" || unlockAttached) return;
  unlockAttached = true;

  const resumeAudio = () => {
    try {
      const ctx = getAudioContext();
      if (ctx && ctx.state === "suspended") {
        void ctx.resume();
      }
    } catch {}
  };

  window.addEventListener("pointerdown", resumeAudio, { passive: true, once: true });
  window.addEventListener("keydown", resumeAudio, { passive: true, once: true });
}

function scheduleTone(
  ctx: AudioContext,
  freq: number,
  startOffsetSec: number,
  durationSec: number,
  peakGain: number
) {
  const start = ctx.currentTime + startOffsetSec;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();

  osc.type = "sine";
  osc.frequency.setValueAtTime(freq, start);

  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(peakGain, start + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + durationSec);

  osc.connect(gain);
  gain.connect(ctx.destination);

  osc.start(start);
  osc.stop(start + durationSec + 0.02);
}

export function playAdminNotificationSound(type?: string, force = false): void {
  if (typeof window === "undefined") return;
  if (!force && !isAdminNotificationSoundEnabled()) return;

  try {
    const ctx = getAudioContext();
    if (!ctx) return;

    const triggerChime = () => {
      const normalized = (type || "").toLowerCase();
      const isUrgent =
        normalized === "alert" ||
        normalized === "warning" ||
        normalized === "fee_payment" ||
        normalized === "admission";

      if (isUrgent) {
        scheduleTone(ctx, 783.99, 0.0, 0.14, 0.13);
        scheduleTone(ctx, 987.77, 0.11, 0.14, 0.13);
        scheduleTone(ctx, 1174.66, 0.22, 0.22, 0.14);
      } else {
        scheduleTone(ctx, 659.25, 0.0, 0.15, 0.11);
        scheduleTone(ctx, 880.0, 0.1, 0.22, 0.12);
      }
    };

    if (ctx.state === "suspended") {
      void ctx.resume().then(triggerChime).catch(() => {});
      return;
    }

    triggerChime();
  } catch {}
}

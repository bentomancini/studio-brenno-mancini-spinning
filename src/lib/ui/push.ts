// Web Push in the browser: feature detection, iOS install rule, VAPID key
// decoding and the subscribe/unsubscribe calls. Pure helpers take their inputs
// as arguments so they can be unit tested without a browser.

export type PushState = 'unsupported' | 'ios-install' | 'denied' | 'default' | 'granted';
export type PushEnvironment = {
  hasServiceWorker: boolean; hasPushManager: boolean; hasNotification: boolean;
  permission: NotificationPermission | null;
  userAgent: string; maxTouchPoints: number; standalone: boolean;
};

// iPadOS reports a Mac user agent; touch support tells them apart.
export function isIos(userAgent: string, maxTouchPoints = 0) {
  return /iPhone|iPad|iPod/i.test(userAgent) || (/Macintosh/i.test(userAgent) && maxTouchPoints > 1);
}

export function pushState(env: PushEnvironment): PushState {
  // On iPhone/iPad, Web Push only exists for apps added to the Home Screen.
  if (isIos(env.userAgent, env.maxTouchPoints) && !env.standalone) return 'ios-install';
  if (!env.hasServiceWorker || !env.hasPushManager || !env.hasNotification || !env.permission) return 'unsupported';
  return env.permission;
}

// VAPID public keys travel as base64url; PushManager wants the raw bytes.
export function urlBase64ToUint8Array(value: string): Uint8Array<ArrayBuffer> {
  const base64 = (value + '='.repeat((4 - (value.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let index = 0; index < raw.length; index++) bytes[index] = raw.charCodeAt(index);
  return bytes;
}

export function browserPushEnvironment(): PushEnvironment {
  const nav = navigator as Navigator & { standalone?: boolean };
  const hasNotification = typeof Notification !== 'undefined';
  return {
    hasServiceWorker: 'serviceWorker' in navigator, hasPushManager: typeof PushManager !== 'undefined', hasNotification,
    permission: hasNotification ? Notification.permission : null,
    userAgent: navigator.userAgent, maxTouchPoints: navigator.maxTouchPoints ?? 0,
    standalone: nav.standalone === true || window.matchMedia('(display-mode: standalone)').matches,
  };
}

// The app registers /sw.js in production; wait for it without hanging forever.
export async function pushRegistration(timeoutMs = 8000): Promise<ServiceWorkerRegistration | null> {
  if (!('serviceWorker' in navigator)) return null;
  const existing = await navigator.serviceWorker.getRegistration('/');
  if (!existing) {
    try { await navigator.serviceWorker.register('/sw.js', { scope: '/' }); } catch { return null; }
  }
  return Promise.race([navigator.serviceWorker.ready, new Promise<null>(resolve => setTimeout(() => resolve(null), timeoutMs))]);
}

export async function currentPushSubscription() {
  const registration = await pushRegistration();
  return registration ? registration.pushManager.getSubscription() : null;
}

// Must run from a user gesture: asks permission, then subscribes this device.
export async function subscribeThisDevice(publicKey: string): Promise<PushSubscription | 'denied' | 'unavailable'> {
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') return permission === 'denied' ? 'denied' : 'unavailable';
  const registration = await pushRegistration();
  if (!registration) return 'unavailable';
  const key = urlBase64ToUint8Array(publicKey);
  const existing = await registration.pushManager.getSubscription();
  if (existing) {
    // A subscription made with an older VAPID key cannot receive our pushes.
    if (sameKey(existing.options?.applicationServerKey ?? null, key)) return existing;
    await existing.unsubscribe().catch(() => false);
  }
  return registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
}

// On sign-out, stop this device from receiving the previous user's notifications
// (shared phones). Local only: the push service invalidates the endpoint and the
// server deletes the stored subscription on its next 404/410. Never blocks sign-out.
// Also clears the "Agora não" of the activation request, so the next sign-in asks again.
export async function unsubscribeThisDevice(timeoutMs = 2000): Promise<void> {
  try { sessionStorage.removeItem('studio:push-gate-later'); } catch { /* No storage: nothing to clear. */ }
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  const work = (async () => {
    const registration = await navigator.serviceWorker.getRegistration('/');
    const subscription = registration ? await registration.pushManager?.getSubscription() : null;
    if (subscription) await subscription.unsubscribe();
  })().catch(() => undefined);
  await Promise.race([work, new Promise<void>(resolve => setTimeout(resolve, timeoutMs))]);
}

export function sameKey(current: ArrayBuffer | null, expected: Uint8Array) {
  if (!current) return true; // Unknown (older browsers): keep the subscription.
  const bytes = new Uint8Array(current);
  return bytes.length === expected.length && bytes.every((byte, index) => byte === expected[index]);
}

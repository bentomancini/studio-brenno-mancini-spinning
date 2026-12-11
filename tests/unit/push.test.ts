import { describe, expect, test } from 'vitest';
import { isIos, pushState, sameKey, urlBase64ToUint8Array, type PushEnvironment } from '@/lib/ui/push';

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1';
const IPAD_DESKTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15';
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36';
const full: PushEnvironment = { hasServiceWorker: true, hasPushManager: true, hasNotification: true, permission: 'default', userAgent: ANDROID, maxTouchPoints: 5, standalone: false };

describe('push helper', () => {
  test('iOS detection includes iPadOS that reports a Mac user agent', () => {
    expect(isIos(IPHONE)).toBe(true);
    expect(isIos(IPAD_DESKTOP_UA, 5)).toBe(true);
    expect(isIos(IPAD_DESKTOP_UA, 0)).toBe(false); // a real Mac
    expect(isIos(ANDROID, 5)).toBe(false);
  });
  test('iPhone outside the Home Screen app must install first, even without PushManager', () => {
    expect(pushState({ ...full, userAgent: IPHONE, hasPushManager: false, hasNotification: false, permission: null })).toBe('ios-install');
    expect(pushState({ ...full, userAgent: IPHONE, standalone: true })).toBe('default');
  });
  test('states follow support and permission', () => {
    expect(pushState(full)).toBe('default');
    expect(pushState({ ...full, permission: 'granted' })).toBe('granted');
    expect(pushState({ ...full, permission: 'denied' })).toBe('denied');
    expect(pushState({ ...full, hasPushManager: false })).toBe('unsupported');
    expect(pushState({ ...full, hasServiceWorker: false })).toBe('unsupported');
    expect(pushState({ ...full, hasNotification: false, permission: null })).toBe('unsupported');
  });
  test('VAPID base64url key decodes to the raw 65-byte P-256 point', () => {
    // Synthetic 65-byte point (not a real key), encoded the way servers send it.
    const raw = Buffer.from(Array.from({ length: 65 }, (_, index) => (index === 0 ? 4 : (index * 37 + 250) % 256)));
    const key = raw.toString('base64url');
    expect(key).toMatch(/[-_]/);
    const bytes = urlBase64ToUint8Array(key);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes.length).toBe(65);
    expect(bytes[0]).toBe(4); // uncompressed point marker
    expect(Buffer.from(bytes).toString('base64url')).toBe(key);
    expect([...urlBase64ToUint8Array('-_8')]).toEqual([251, 255]); // URL-safe alphabet and padding
  });
  test('an existing subscription is kept only for the same key', () => {
    const key = new Uint8Array([4, 1, 2, 3]);
    expect(sameKey(new Uint8Array([4, 1, 2, 3]).buffer, key)).toBe(true);
    expect(sameKey(new Uint8Array([4, 1, 2, 9]).buffer, key)).toBe(false);
    expect(sameKey(null, key)).toBe(true);
  });
});

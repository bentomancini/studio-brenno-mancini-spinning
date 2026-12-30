import 'server-only';
import { pushEndpointPattern } from '@/contracts';
import { STUDIO, type ClaimedItem, type Message } from './messages';

/** sent/skipped are final, failed is retried, null = channel not pending. */
export type ChannelOutcome = { state: 'sent' | 'skipped' | 'failed' | null; error?: string; okEndpoints?: string[]; goneEndpoints?: string[] };

export type EmailConfig = { apiKey: string; senderEmail: string; senderName: string } | null;
export type PushConfig = { publicKey: string; privateKey: string; subject: string } | null;

export function emailConfig(): EmailConfig {
  const apiKey = process.env.BREVO_API_KEY?.trim();
  if (!apiKey || apiKey.length < 20) return null;
  return { apiKey, senderEmail: process.env.NOTIFY_SENDER_EMAIL?.trim() || STUDIO.senderEmail, senderName: STUDIO.name };
}
export function pushConfig(): PushConfig {
  const publicKey = process.env.VAPID_PUBLIC_KEY?.trim(); const privateKey = process.env.VAPID_PRIVATE_KEY?.trim();
  const subject = process.env.VAPID_SUBJECT?.trim() || `mailto:${STUDIO.senderEmail}`;
  if (!publicKey || !privateKey || !/^(mailto:|https:\/\/)/.test(subject)) return null;
  return { publicKey, privateKey, subject };
}

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;
// Brevo transactional e-mail API (no SDK). Never logs addresses or bodies.
export async function sendEmail(item: ClaimedItem, message: Message, config: EmailConfig, fetcher: Fetch = fetch): Promise<ChannelOutcome> {
  if (!item.emailPending) return { state: null };
  if (!item.recipient.email) return { state: 'skipped', error: item.recipient.emailOptOut ? 'email:opt-out' : 'email:no-address' };
  if (!config) return { state: 'skipped', error: 'email:unconfigured' };
  try {
    const response = await fetcher('https://api.brevo.com/v3/smtp/email', {
      method: 'POST', cache: 'no-store', signal: AbortSignal.timeout(8000),
      headers: { 'api-key': config.apiKey, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sender: { name: config.senderName, email: config.senderEmail },
        to: [{ email: item.recipient.email, name: item.recipient.name.slice(0, 70) }],
        subject: message.subject, htmlContent: message.html, textContent: message.text,
        tags: [item.kind],
        // A retry after a slow answer must not send twice: Brevo refuses a repeated key for 30 minutes.
        headers: { idempotencyKey: item.id },
      }),
    });
    if (response.ok) return { state: 'sent' };
    // The previous attempt did arrive.
    if (response.status === 400 && (await response.json().catch(() => null) as { code?: string } | null)?.code === 'duplicate_parameter') return { state: 'sent' };
    // 401/402/403 (key, credits, blocked server) are the account's problem and may be solved in time, like 429.
    // Other 4xx: the message itself is invalid (address); retrying will not help.
    if (response.status >= 400 && response.status < 500 && ![401, 402, 403, 429].includes(response.status)) return { state: 'skipped', error: `email:rejected-${response.status}` };
    return { state: 'failed', error: `email:http-${response.status}` };
  } catch {
    return { state: 'failed', error: 'email:network' };
  }
}

export type PushSend = (subscription: { endpoint: string; keys: { p256dh: string; auth: string } }, payload: string,
  options: { vapidDetails: { subject: string; publicKey: string; privateKey: string }; TTL: number; timeout: number; urgency: 'high' | 'normal' }) => Promise<unknown>;
async function defaultPushSend(...args: Parameters<PushSend>) {
  const webpush = await import('web-push');
  return webpush.sendNotification(...args);
}
export async function sendPush(item: ClaimedItem, message: Message, config: PushConfig, send: PushSend = defaultPushSend): Promise<ChannelOutcome> {
  if (!item.pushPending) return { state: null };
  if (!item.push.length) return { state: 'skipped', error: 'push:no-device' };
  if (!config) return { state: 'skipped', error: 'push:unconfigured' };
  // One tag per notice: a retry replaces itself, but never another notice about the same class.
  const payload = JSON.stringify({ ...message.push, tag: `${item.kind}:${item.id}` });
  // A spot is taken fast and a reminder is useless after the class: short lives.
  const ttl = item.kind === 'class_reminder' ? 7200 : item.kind === 'waitlist_spot' ? 3600 : 86400;
  const okEndpoints: string[] = []; const goneEndpoints: string[] = []; let failed = 0;
  await Promise.all(item.push.map(async device => {
    // Defense in depth: never POST to a host that is not a browser push service.
    if (!pushEndpointPattern.test(device.endpoint)) { goneEndpoints.push(device.endpoint); return; }
    try {
      await send({ endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } }, payload,
        { vapidDetails: config, TTL: ttl, timeout: 5000, urgency: ['session_cancelled', 'session_moved', 'waitlist_spot'].includes(item.kind) ? 'high' : 'normal' });
      okEndpoints.push(device.endpoint);
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) goneEndpoints.push(device.endpoint); else failed++;
    }
  }));
  const base = { okEndpoints, goneEndpoints };
  if (okEndpoints.length) return { ...base, state: 'sent', ...(failed ? { error: `push:partial-${failed}` } : {}) };
  if (failed) return { ...base, state: 'failed', error: 'push:error' };
  return { ...base, state: 'skipped', error: 'push:gone' };
}

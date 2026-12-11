import 'server-only';
import { env } from '../env';
import { buildMessage, NOTIFICATION_KINDS, type ClaimedItem } from './messages';
import { emailConfig, pushConfig, sendEmail, sendPush, type Fetch, type PushSend } from './channels';

export type DispatchRpc = (name: 'studio_notifications_dispatch', args: { p_action: 'claim' | 'ack'; p_body: unknown }) => PromiseLike<{ data: unknown; error: unknown }>;
export type DispatchOptions = { rpc: DispatchRpc; origin?: string; budgetMs?: number; maxItems?: number; batch?: number; fetcher?: Fetch; pushSend?: PushSend; now?: () => Date };
export type DispatchCounts = { claimed: number; emailSent: number; pushSent: number; skipped: number; failed: number; batches: number };

async function call(rpc: DispatchRpc, action: 'claim' | 'ack', body: unknown) {
  const { data, error } = await rpc('studio_notifications_dispatch', { p_action: action, p_body: body });
  if (error) throw new Error(`dispatch ${action} failed`);
  return data as { items?: ClaimedItem[]; acked?: number } | null;
}

/** claim -> send (e-mail and push independently) -> ack, until the budget runs out. */
export async function runDispatch(options: DispatchOptions): Promise<DispatchCounts> {
  const origin = options.origin ?? env().APP_ORIGIN;
  const started = Date.now(); const budget = options.budgetMs ?? 20000; const max = options.maxItems ?? 50; const batch = options.batch ?? 10;
  const email = emailConfig(); const push = pushConfig();
  const counts: DispatchCounts = { claimed: 0, emailSent: 0, pushSent: 0, skipped: 0, failed: 0, batches: 0 };
  // One batch always runs; further batches only while one more send round
  // (8 s e-mail timeout) and its ack still fit in the budget.
  while (counts.claimed < max && (counts.batches === 0 || Date.now() - started < budget - 9000)) {
    const claimed = await call(options.rpc, 'claim', { limit: Math.min(batch, max - counts.claimed), kinds: NOTIFICATION_KINDS });
    const items = Array.isArray(claimed?.items) ? claimed.items : [];
    if (!items.length) break;
    counts.claimed += items.length; counts.batches++;
    const acks = await Promise.all(items.map(async item => {
      let message;
      try { message = buildMessage(item, origin, options.now?.() ?? new Date()); } catch {
        // Unknown kind or missing data (e.g. newer DB than code): close it, never block the batch.
        counts.skipped++;
        return { id: item.id, ...(item.emailPending ? { email: 'skipped' } : {}), ...(item.pushPending ? { push: 'skipped' } : {}), error: 'message:invalid', okEndpoints: [], goneEndpoints: [] };
      }
      const [mail, device] = await Promise.all([sendEmail(item, message, email, options.fetcher), sendPush(item, message, push, options.pushSend)]);
      for (const outcome of [mail, device]) {
        if (outcome.state === 'skipped') counts.skipped++;
        if (outcome.state === 'failed') counts.failed++;
      }
      if (mail.state === 'sent') counts.emailSent++;
      if (device.state === 'sent') counts.pushSent++;
      const error = [mail.error, device.error].filter(Boolean).join('; ');
      return {
        id: item.id, ...(mail.state ? { email: mail.state } : {}), ...(device.state ? { push: device.state } : {}),
        ...(error ? { error } : {}), okEndpoints: device.okEndpoints ?? [], goneEndpoints: device.goneEndpoints ?? [],
      };
    }));
    await call(options.rpc, 'ack', { items: acks });
  }
  return counts;
}

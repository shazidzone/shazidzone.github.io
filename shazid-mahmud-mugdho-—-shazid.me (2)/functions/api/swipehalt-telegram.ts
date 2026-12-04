import {
  SwipehaltEnv,
  answerCallback,
  decideRequest,
  resolveSettings
} from '../../src/utils/swipehalt';

/**
 * Swipehalt — Telegram Bot webhook.
 *
 * Handles the inline Approve / Reject buttons sent with each unlock
 * request. Registered via the admin panel ("Register Webhook" button),
 * which calls setWebhook with a secret token stored in KV settings.
 *
 * Security:
 * - Verifies the X-Telegram-Bot-Api-Secret-Token header when configured.
 * - Verifies the callback comes from the authorized Admin Chat ID.
 * - Always returns 200 to Telegram so it does not retry; decisions are
 *   idempotent in decideRequest(), so double-taps cannot double-email.
 */

export const onRequestPost = async (context: {
  request: Request;
  env: SwipehaltEnv;
}): Promise<Response> => {
  const { request, env } = context;
  const ok = () =>
    new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });

  let update: any;
  try {
    update = await request.json();
  } catch {
    return ok();
  }

  const settings = await resolveSettings(env);

  // Verify Telegram's secret token header (set at webhook registration).
  if (settings.webhookSecret) {
    const header = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
    if (header !== settings.webhookSecret) {
      return ok(); // silently ignore forged updates
    }
  }

  const callback = update?.callback_query;
  if (!callback || typeof callback.data !== 'string') {
    return ok(); // only inline-button callbacks are handled
  }

  const match = callback.data.match(/^(approve|reject):([0-9a-f]{12})$/);
  if (!match) return ok();

  // Verify the callback comes from the authorized Admin Chat ID.
  const chatId = String(callback.message?.chat?.id ?? '');
  const fromId = String(callback.from?.id ?? '');
  if (!settings.chatId || (chatId !== settings.chatId && fromId !== settings.chatId)) {
    await answerCallback(settings, callback.id, '⛔ Not authorized.');
    return ok();
  }

  const decision = match[1] === 'approve' ? 'APPROVED' : 'REJECTED';
  const result = await decideRequest(env, match[2], decision, 'telegram');

  let toast: string;
  if (result.status === 'NOT_FOUND') {
    toast = 'Request not found.';
  } else if (result.alreadyDecided) {
    toast = `Already ${result.status.toLowerCase()}.`;
  } else if (!result.ok) {
    toast = result.error || 'Could not complete. Check admin panel settings.';
  } else if (result.status === 'APPROVED') {
    toast = result.emailSent ? '✅ Approved & PIN emailed.' : '✅ Approved — email failed, see message.';
  } else {
    toast = '❌ Rejected.';
  }

  await answerCallback(settings, callback.id, toast);
  return ok();
};

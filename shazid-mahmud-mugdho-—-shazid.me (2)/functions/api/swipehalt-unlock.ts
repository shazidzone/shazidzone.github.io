import { SlidingWindowRateLimiter } from '../../src/utils/contactValidation';

/**
 * Swipehalt Hard Lock — Web Unlock Request endpoint.
 *
 * Receives unlock requests from the public page at
 * https://ogrolabs.dev/swipehalt/unlock and delivers them to Ogro Labs
 * using the same free delivery setup as the contact form:
 *   1. Email via Resend (onboarding@resend.dev -> hello@shazid.me)
 *   2. Instant Telegram copy (existing bot secrets in Pages dashboard)
 *
 * SECURITY: This endpoint contains NO app secret and NO PIN/HMAC logic.
 * It only forwards the request details the user voluntarily submitted.
 * PIN generation stays in the private offline admin panel.
 */

export interface Env {
  // Free Telegram forward (existing bot secrets, already set in Pages dashboard).
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  // Free automatic mail via Resend (server-friendly HTTPS API).
  // The key lives only as a Pages secret, never in code.
  RESEND_API_KEY?: string;
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': 'https://ogrolabs.dev',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
  Vary: 'Origin'
};

const rateLimiter = new SlidingWindowRateLimiter(5, 15 * 60 * 1000);

const INSTALL_ID_RE = /^[0-9a-f]{16}$/i;
const REQUEST_CODE_RE = /^SH-\d{4}-[0-9A-HJKMNP-TV-Z]{2}$/i;
const ACTIONS: Record<string, string> = {
  UNLOCK_RELIEF_30M: '30-minute emergency relief',
  UNLOCK_END_LOCK: 'End Hard Lock'
};

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS_HEADERS
    }
  });
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

interface UnlockRequest {
  installId: string;
  code: string;
  action: string;
  actionLabel: string;
  contact: string;
  reason: string;
}

async function sendViaResend(env: Env, req: UnlockRequest): Promise<boolean> {
  const apiKey = env.RESEND_API_KEY;
  if (!apiKey) return false;
  try {
    const subject = `Swipehalt unlock request ${req.code} — ${req.actionLabel}`;
    const lines = [
      `Install ID: ${req.installId}`,
      `Request code: ${req.code}`,
      `Action: ${req.action} (${req.actionLabel})`,
      `Send PIN to: ${req.contact}`,
      '',
      'Reason:',
      req.reason,
      '',
      'Note: the request code expires 2 hours after creation in the app.',
      'Review in the offline admin panel and send the single-use 6-digit PIN to the contact above.'
    ];
    const html =
      `<p><strong>Install ID:</strong> ${escapeHtml(req.installId)}</p>` +
      `<p><strong>Request code:</strong> ${escapeHtml(req.code)}</p>` +
      `<p><strong>Action:</strong> ${escapeHtml(req.action)} (${escapeHtml(req.actionLabel)})</p>` +
      `<p><strong>Send PIN to:</strong> ${escapeHtml(req.contact)}</p>` +
      `<p><strong>Reason:</strong><br>${escapeHtml(req.reason).replace(/\n/g, '<br>')}</p>` +
      `<p><em>Note: the request code expires 2 hours after creation in the app. ` +
      `Review in the offline admin panel and send the single-use 6-digit PIN to the contact above.</em></p>`;
    const payload: Record<string, unknown> = {
      from: 'Swipehalt Unlock <onboarding@resend.dev>',
      to: ['hello@shazid.me'],
      subject,
      html,
      text: lines.join('\n')
    };
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(req.contact)) {
      payload.reply_to = req.contact;
    }
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });
    if (!response.ok) return false;
    const data = (await response.json()) as { id?: string };
    return Boolean(data.id);
  } catch {
    return false;
  }
}

async function forwardTelegram(
  env: Env,
  waitUntil: ((promise: Promise<unknown>) => void) | undefined,
  req: UnlockRequest
): Promise<boolean> {
  try {
    const token = env.TELEGRAM_BOT_TOKEN;
    const chatId = env.TELEGRAM_CHAT_ID;
    if (!token || !chatId) return false;
    const safeReason = req.reason.length > 3000 ? req.reason.slice(0, 3000) + '…' : req.reason;
    const text =
      '🔓 Swipehalt unlock request\n' +
      `Code: ${req.code}\n` +
      `Install ID: ${req.installId}\n` +
      `Action: ${req.action} (${req.actionLabel})\n` +
      `Send PIN to: ${req.contact}\n\n` +
      `Reason: ${safeReason}\n\n` +
      'Code expires 2 hours after creation in the app.';
    const send = fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text })
    })
      .then(async (res) => {
        if (!res.ok) throw new Error('telegram send failed');
        const data = (await res.json()) as { ok?: boolean };
        if (!data.ok) throw new Error('telegram send not ok');
      })
      .catch(() => {
        throw new Error('telegram send failed');
      });
    if (waitUntil) {
      // Still surface success/failure to the caller: await the send, but
      // register it with waitUntil so it is not cut off after the response.
      waitUntil(send.catch(() => {}));
    }
    await send;
    return true;
  } catch {
    return false;
  }
}

export const onRequestOptions = async (): Promise<Response> => {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
};

export const onRequestPost = async (context: {
  request: Request;
  env: Env;
  waitUntil?: (promise: Promise<unknown>) => void;
}): Promise<Response> => {
  const { request, env, waitUntil } = context;

  // 1. Rate limiting per client IP
  const clientIp =
    request.headers.get('CF-Connecting-IP') ||
    request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
    'unknown-ip';

  const rateStatus = rateLimiter.check(clientIp);
  if (!rateStatus.allowed) {
    return jsonResponse(
      {
        ok: false,
        code: 'RATE_LIMITED',
        error: `Too many requests sent recently. Please wait ${rateStatus.retryAfterSeconds} seconds before trying again.`
      },
      429
    );
  }

  // 2. Parse & validate JSON body
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return jsonResponse(
      { ok: false, code: 'INVALID_JSON', error: 'Invalid JSON request payload.' },
      400
    );
  }

  const body = (rawBody ?? {}) as Record<string, unknown>;
  const installId = typeof body.installId === 'string' ? body.installId.trim().toLowerCase() : '';
  const code = typeof body.code === 'string' ? body.code.trim().toUpperCase() : '';
  const action = typeof body.action === 'string' ? body.action.trim().toUpperCase() : '';
  const contact = typeof body.contact === 'string' ? body.contact.trim() : '';
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';

  const fieldErrors: Record<string, string> = {};
  if (!INSTALL_ID_RE.test(installId)) {
    fieldErrors.installId = 'Enter your 16-character Install ID (letters a-f and numbers).';
  }
  if (!REQUEST_CODE_RE.test(code)) {
    fieldErrors.code = 'Enter a valid request code, like SH-4928-KY.';
  }
  if (!ACTIONS[action]) {
    fieldErrors.action = 'Please choose an unlock action.';
  }
  if (contact.length < 3 || contact.length > 200) {
    fieldErrors.contact = 'Please tell us where to send your PIN.';
  }
  if (reason.length < 15 || reason.length > 2000) {
    fieldErrors.reason = 'Please write at least 15 characters.';
  }

  if (Object.keys(fieldErrors).length > 0) {
    return jsonResponse(
      {
        ok: false,
        code: 'VALIDATION_ERROR',
        error: 'Please check the form fields and try again.',
        fieldErrors
      },
      422
    );
  }

  const unlockRequest: UnlockRequest = {
    installId,
    code,
    action,
    actionLabel: ACTIONS[action],
    contact,
    reason
  };

  // 3. Deliver via Resend email + Telegram copy (existing free setup).
  const [resendOk, telegramOk] = await Promise.all([
    sendViaResend(env, unlockRequest),
    forwardTelegram(env, waitUntil, unlockRequest)
  ]);

  if (resendOk || telegramOk) {
    return jsonResponse({
      ok: true,
      provider: resendOk ? 'resend' : 'telegram',
      telegram: telegramOk,
      message: 'Your unlock request has been delivered to Ogro Labs.'
    });
  }

  return jsonResponse(
    {
      ok: false,
      code: 'DELIVERY_NOT_CONFIGURED',
      error:
        'We could not deliver your request right now. Please email support@shazid.me with your request code and try again.'
    },
    503
  );
};

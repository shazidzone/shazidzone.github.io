/**
 * Swipehalt Hard Lock — shared server-side logic for the Web Unlock workflow.
 *
 * Used by:
 *   - functions/api/swipehalt-unlock.ts   (public request intake)
 *   - functions/api/swipehalt-telegram.ts (Telegram Approve/Reject webhook)
 *   - functions/api/swipehalt-admin.ts    (protected web admin API)
 *
 * SECURITY:
 * - The app secret (SWIPEHALT_APP_SECRET env var, or saved via the admin
 *   panel into KV) exists ONLY on the server. It is never sent to any
 *   client, never logged, and never stored alongside a request.
 * - PINs are computed on demand at approval time and are NEVER persisted.
 * - Requests live in the existing VISITS KV namespace under `swipehalt:`
 *   keys, separate from visit-tracking data.
 */

export interface KVNamespaceLike {
  get: (key: string) => Promise<string | null>;
  put: (key: string, value: string) => Promise<void>;
  list: (options: { prefix: string; limit?: number }) => Promise<{
    keys: Array<{ name: string }>;
  }>;
}

export interface SwipehaltEnv {
  VISITS?: KVNamespaceLike;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  RESEND_API_KEY?: string;
  SWIPEHALT_APP_SECRET?: string;
  ADMIN_PASSWORD?: string;
}

export const ACTIONS: Record<string, string> = {
  UNLOCK_RELIEF_30M: '30-minute emergency relief',
  UNLOCK_END_LOCK: 'End Hard Lock'
};

export const INSTALL_ID_RE = /^[0-9a-f]{16}$/i;
export const REQUEST_CODE_RE = /^SH-(\d{4})-([0-9A-HJKMNP-TV-Z]{2})$/i;
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const SETTINGS_KEY = 'swipehalt:settings';
const REQUEST_PREFIX = 'swipehalt:req:';

export interface SwipehaltSettings {
  botToken?: string;
  chatId?: string;
  appSecret?: string;
  strictCheckChars?: boolean;
  webhookSecret?: string;
  webhookRegisteredAt?: number;
}

export interface ResolvedSettings {
  botToken: string;
  chatId: string;
  appSecret: string;
  strictCheckChars: boolean;
  webhookSecret: string;
  webhookRegisteredAt: number | null;
  secretSource: 'env' | 'kv' | 'none';
}

export type RequestStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

export interface UnlockRequest {
  requestId: string;
  installId: string;
  code: string;
  action: string;
  userEmail: string;
  reason: string;
  status: RequestStatus;
  createdAt: number;
  decidedAt?: number;
  decidedVia?: 'telegram' | 'admin';
  emailSent?: boolean;
  emailError?: string;
  checkChars: 'valid' | 'invalid' | 'unchecked';
  telegramMessageId?: number;
  telegramChatId?: string;
}

// ---------------------------------------------------------------------------
// Settings (KV overrides, env fallbacks)
// ---------------------------------------------------------------------------

export async function loadStoredSettings(env: SwipehaltEnv): Promise<SwipehaltSettings> {
  if (!env.VISITS) return {};
  try {
    const raw = await env.VISITS.get(SETTINGS_KEY);
    if (!raw) return {};
    return JSON.parse(raw) as SwipehaltSettings;
  } catch {
    return {};
  }
}

export async function saveStoredSettings(
  env: SwipehaltEnv,
  settings: SwipehaltSettings
): Promise<void> {
  if (!env.VISITS) throw new Error('KV_NOT_BOUND');
  await env.VISITS.put(SETTINGS_KEY, JSON.stringify(settings));
}

export async function resolveSettings(env: SwipehaltEnv): Promise<ResolvedSettings> {
  const stored = await loadStoredSettings(env);
  const envSecret = (env.SWIPEHALT_APP_SECRET || '').trim();
  const kvSecret = (stored.appSecret || '').trim();
  return {
    botToken: (stored.botToken || env.TELEGRAM_BOT_TOKEN || '').trim(),
    chatId: String(stored.chatId || env.TELEGRAM_CHAT_ID || '').trim(),
    appSecret: envSecret || kvSecret,
    strictCheckChars: stored.strictCheckChars === true,
    webhookSecret: (stored.webhookSecret || '').trim(),
    webhookRegisteredAt: stored.webhookRegisteredAt ?? null,
    secretSource: envSecret ? 'env' : kvSecret ? 'kv' : 'none'
  };
}

// ---------------------------------------------------------------------------
// Request storage
// ---------------------------------------------------------------------------

export function newRequestId(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function saveRequest(env: SwipehaltEnv, req: UnlockRequest): Promise<void> {
  if (!env.VISITS) throw new Error('KV_NOT_BOUND');
  await env.VISITS.put(REQUEST_PREFIX + req.requestId, JSON.stringify(req));
}

export async function getRequest(
  env: SwipehaltEnv,
  requestId: string
): Promise<UnlockRequest | null> {
  if (!env.VISITS) return null;
  try {
    const raw = await env.VISITS.get(REQUEST_PREFIX + requestId);
    if (!raw) return null;
    return JSON.parse(raw) as UnlockRequest;
  } catch {
    return null;
  }
}

export async function listRequests(env: SwipehaltEnv, limit = 50): Promise<UnlockRequest[]> {
  if (!env.VISITS) return [];
  const listed = await env.VISITS.list({ prefix: REQUEST_PREFIX, limit: 200 });
  const requests: UnlockRequest[] = [];
  for (const key of listed.keys) {
    try {
      const raw = await env.VISITS.get(key.name);
      if (raw) requests.push(JSON.parse(raw) as UnlockRequest);
    } catch {
      // skip unreadable entries
    }
  }
  requests.sort((a, b) => b.createdAt - a.createdAt);
  return requests.slice(0, limit);
}

// ---------------------------------------------------------------------------
// Cryptographic PIN engine (RFC 4226 truncated HMAC-SHA256, mirrors WebPin.kt)
// ---------------------------------------------------------------------------

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().toLowerCase().replace(/^0x/, '');
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export function isValidSecretHex(secret: string): boolean {
  const clean = secret.trim().replace(/^0x/i, '');
  return clean.length >= 64 && clean.length % 2 === 0 && /^[0-9a-f]+$/i.test(clean);
}

async function hmacSha256(secretHex: string, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    hexToBytes(secretHex),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return new Uint8Array(sig);
}

/** Expected 2 check chars for the 4-digit part of a request code. */
export async function expectedCheckChars(secretHex: string, nnnn: string): Promise<string> {
  const mac = await hmacSha256(secretHex, `CHK|${nnnn}`);
  const v = (mac[0] << 2) | (mac[1] >> 6); // first 10 bits
  return CROCKFORD[(v >> 5) & 31] + CROCKFORD[v & 31];
}

export async function checkCharsValid(secretHex: string, code: string): Promise<boolean> {
  const match = code.trim().toUpperCase().match(REQUEST_CODE_RE);
  if (!match) return false;
  const expected = await expectedCheckChars(secretHex, match[1]);
  return expected === match[2].toUpperCase();
}

/** The single-use 6-digit offline PIN for an approved request. */
export async function computePin(
  secretHex: string,
  installId: string,
  code: string,
  action: string
): Promise<string> {
  const msg = `SH1|${installId.trim().toLowerCase()}|${code.trim().toUpperCase()}|${action.trim().toUpperCase()}`;
  const mac = await hmacSha256(secretHex, msg);
  const off = mac[31] & 0x0f;
  const bin =
    ((mac[off] & 0x7f) << 24) | (mac[off + 1] << 16) | (mac[off + 2] << 8) | mac[off + 3];
  return String((bin >>> 0) % 1000000).padStart(6, '0');
}

// ---------------------------------------------------------------------------
// Telegram
// ---------------------------------------------------------------------------

async function telegramApi(
  botToken: string,
  method: string,
  payload: Record<string, unknown>
): Promise<{ ok: boolean; result?: any; description?: string }> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = (await res.json().catch(() => ({}))) as any;
    return { ok: Boolean(data && data.ok), result: data?.result, description: data?.description };
  } catch {
    return { ok: false };
  }
}

export function requestMessageText(req: UnlockRequest): string {
  const lines = [
    '🔓 Swipehalt unlock request',
    `Code: ${req.code}`,
    `Action: ${req.action} (${ACTIONS[req.action] || req.action})`,
    `Install ID: ${req.installId}`,
    `User Email: ${req.userEmail}`,
    '',
    `Reason: ${req.reason}`,
    '',
    'Code expires 2 hours after creation in the app.'
  ];
  if (req.checkChars === 'invalid') {
    lines.push('⚠️ Check chars do NOT match — possible forged code. Verify before approving.');
  } else if (req.checkChars === 'unchecked') {
    lines.push('⚠️ App secret not configured yet — code could not be verified.');
  }
  return lines.join('\n');
}

export async function sendTelegramRequest(
  settings: ResolvedSettings,
  req: UnlockRequest
): Promise<{ ok: boolean; messageId?: number }> {
  if (!settings.botToken || !settings.chatId) return { ok: false };
  const res = await telegramApi(settings.botToken, 'sendMessage', {
    chat_id: settings.chatId,
    text: requestMessageText(req),
    reply_markup: {
      inline_keyboard: [
        [
          { text: '✅ Approve & Email PIN', callback_data: `approve:${req.requestId}` },
          { text: '❌ Reject', callback_data: `reject:${req.requestId}` }
        ]
      ]
    }
  });
  return { ok: res.ok, messageId: res.result?.message_id };
}

export async function editTelegramDecision(
  settings: ResolvedSettings,
  req: UnlockRequest,
  note: string
): Promise<void> {
  if (!settings.botToken || !req.telegramMessageId) return;
  const chatId = req.telegramChatId || settings.chatId;
  if (!chatId) return;
  await telegramApi(settings.botToken, 'editMessageText', {
    chat_id: chatId,
    message_id: req.telegramMessageId,
    text: `${requestMessageText(req)}\n\n${note}`,
    reply_markup: { inline_keyboard: [] }
  });
}

export async function answerCallback(
  settings: ResolvedSettings,
  callbackQueryId: string,
  text: string
): Promise<void> {
  if (!settings.botToken) return;
  await telegramApi(settings.botToken, 'answerCallbackQuery', {
    callback_query_id: callbackQueryId,
    text,
    show_alert: false
  });
}

export async function registerTelegramWebhook(
  settings: ResolvedSettings,
  webhookSecret: string
): Promise<{ ok: boolean; description?: string }> {
  const res = await telegramApi(settings.botToken, 'setWebhook', {
    url: 'https://shazid.me/api/swipehalt-telegram',
    secret_token: webhookSecret,
    allowed_updates: ['callback_query']
  });
  return { ok: res.ok, description: res.description };
}

export async function sendTelegramTest(settings: ResolvedSettings): Promise<boolean> {
  if (!settings.botToken || !settings.chatId) return false;
  const res = await telegramApi(settings.botToken, 'sendMessage', {
    chat_id: settings.chatId,
    text: '✅ Swipehalt admin: Telegram webhook registered. Unlock requests will arrive here with Approve / Reject buttons.'
  });
  return res.ok;
}

// ---------------------------------------------------------------------------
// Resend email
// ---------------------------------------------------------------------------

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function resendSend(
  env: SwipehaltEnv,
  payload: Record<string, unknown>
): Promise<{ ok: boolean; error?: string }> {
  const apiKey = env.RESEND_API_KEY;
  if (!apiKey) return { ok: false, error: 'RESEND_API_KEY not configured' };
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });
    const data = (await res.json().catch(() => ({}))) as any;
    if (!res.ok || !data.id) {
      return { ok: false, error: data?.message || `Resend HTTP ${res.status}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

/** Branded Obsidian PIN email to the user, from support@shazid.me. */
export async function sendPinEmail(
  env: SwipehaltEnv,
  req: UnlockRequest,
  pin: string
): Promise<{ ok: boolean; error?: string }> {
  const actionLabel = ACTIONS[req.action] || req.action;
  const html = `<!DOCTYPE html>
<html><body style="margin:0;padding:24px 12px;background:#0A0B10;font-family:Inter,system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;">
  <div style="max-width:520px;margin:0 auto;background:#171B24;border:1px solid #262B38;border-radius:20px;padding:32px 28px;color:#F2F4F8;">
    <div style="font-size:13px;letter-spacing:2px;text-transform:uppercase;color:#4FD1C5;font-weight:700;">Swipehalt · Ogro Labs</div>
    <h1 style="font-size:24px;margin:14px 0 8px;color:#F2F4F8;">Your unlock PIN</h1>
    <p style="color:#9AA3B5;line-height:1.6;margin:0 0 20px;">Your Hard Lock unlock request (<strong style="color:#F2F4F8;">${escapeHtml(req.code)}</strong> — ${escapeHtml(actionLabel)}) has been approved. Enter this single-use PIN in the app:</p>
    <div style="background:#10131B;border:1px solid #262B38;border-radius:16px;padding:22px;text-align:center;margin:0 0 20px;">
      <div style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:40px;font-weight:800;letter-spacing:10px;color:#4FD1C5;">${escapeHtml(pin)}</div>
    </div>
    <p style="color:#D7DCE6;line-height:1.7;margin:0 0 12px;">Open <strong>Swipehalt → Apps → Hard Lock → Request Web Unlock</strong> and enter the PIN before your code expires — <strong>2 hours after creation in the app</strong>.</p>
    <p style="color:#9AA3B5;line-height:1.6;margin:0;font-size:14px;">Didn't request this? You can ignore this email — nothing changes on your device without the PIN being entered in the app.</p>
    <hr style="border:0;border-top:1px solid #262B38;margin:24px 0 16px;">
    <p style="color:#9AA3B5;font-size:13px;margin:0;">Swipehalt by Ogro Labs · <a href="mailto:support@shazid.me" style="color:#4FD1C5;text-decoration:none;">support@shazid.me</a></p>
  </div>
</body></html>`;
  const text = [
    'Swipehalt — your unlock PIN',
    '',
    `Request ${req.code} (${actionLabel}) has been approved.`,
    '',
    `PIN: ${pin}`,
    '',
    'Enter it in Swipehalt -> Apps -> Hard Lock -> Request Web Unlock before your code expires (2 hours after creation in the app).',
    '',
    "Didn't request this? Ignore this email — nothing changes on your device without the PIN being entered in the app.",
    '',
    'Swipehalt by Ogro Labs · support@shazid.me'
  ].join('\n');
  return resendSend(env, {
    from: 'Swipehalt <support@shazid.me>',
    to: [req.userEmail],
    subject: `Your Swipehalt unlock PIN — ${req.code}`,
    html,
    text
  });
}

/** Admin record copy to hello@shazid.me (works before domain verification). */
export async function sendAdminCopyEmail(
  env: SwipehaltEnv,
  subject: string,
  lines: string[]
): Promise<{ ok: boolean; error?: string }> {
  return resendSend(env, {
    from: 'Swipehalt Unlock <onboarding@resend.dev>',
    to: ['hello@shazid.me'],
    subject,
    text: lines.join('\n'),
    html: lines.map((l) => `<p>${escapeHtml(l)}</p>`).join('')
  });
}

// ---------------------------------------------------------------------------
// Approve / Reject core (shared by Telegram webhook and web admin)
// ---------------------------------------------------------------------------

export interface DecisionResult {
  ok: boolean;
  status: RequestStatus | 'NOT_FOUND';
  alreadyDecided: boolean;
  emailSent: boolean;
  emailError?: string;
  pin?: string; // returned only to the authenticated admin / Telegram admin chat
  error?: string;
}

export async function decideRequest(
  env: SwipehaltEnv,
  requestId: string,
  decision: 'APPROVED' | 'REJECTED',
  via: 'telegram' | 'admin'
): Promise<DecisionResult> {
  const req = await getRequest(env, requestId);
  if (!req) {
    return { ok: false, status: 'NOT_FOUND', alreadyDecided: false, emailSent: false, error: 'Request not found.' };
  }
  if (req.status !== 'PENDING') {
    return { ok: true, status: req.status, alreadyDecided: true, emailSent: Boolean(req.emailSent) };
  }

  const settings = await resolveSettings(env);
  req.status = decision;
  req.decidedAt = Date.now();
  req.decidedVia = via;

  if (decision === 'REJECTED') {
    await saveRequest(env, req);
    await editTelegramDecision(settings, req, '❌ Rejected');
    return { ok: true, status: 'REJECTED', alreadyDecided: false, emailSent: false };
  }

  // APPROVED: compute PIN (never persisted), email it to the user.
  if (!settings.appSecret) {
    // Roll back: cannot approve without the secret.
    req.status = 'PENDING';
    req.decidedAt = undefined;
    req.decidedVia = undefined;
    return {
      ok: false,
      status: 'PENDING',
      alreadyDecided: false,
      emailSent: false,
      error: 'App secret not configured. Save SWIPEHALT_APP_SECRET in the admin panel settings first.'
    };
  }

  const pin = await computePin(settings.appSecret, req.installId, req.code, req.action);
  const email = await sendPinEmail(env, req, pin);
  req.emailSent = email.ok;
  req.emailError = email.ok ? undefined : email.error;
  await saveRequest(env, req);

  if (email.ok) {
    await editTelegramDecision(settings, req, `✅ Approved & Emailed to ${req.userEmail}`);
  } else {
    // Fallback: PIN to the admin (Telegram + hello@ copy) for manual forwarding.
    await editTelegramDecision(
      settings,
      req,
      `✅ Approved — PIN email failed (${email.error || 'unknown error'}).\nPIN: ${pin}\nForward it manually to ${req.userEmail}.`
    );
    await sendAdminCopyEmail(env, `Swipehalt PIN (manual forward) — ${req.code}`, [
      `Approved request ${req.code} (${ACTIONS[req.action] || req.action})`,
      `User email: ${req.userEmail}`,
      `PIN: ${pin}`,
      `Email to user failed: ${email.error || 'unknown error'}`,
      'Forward the PIN manually. Code expires 2 hours after creation in the app.'
    ]);
  }

  return {
    ok: true,
    status: 'APPROVED',
    alreadyDecided: false,
    emailSent: email.ok,
    emailError: email.error,
    pin
  };
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

export const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': 'https://ogrolabs.dev',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Max-Age': '86400',
  Vary: 'Origin'
};

export function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS_HEADERS
    }
  });
}

export function corsPreflight(): Response {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

import { SlidingWindowRateLimiter } from '../../src/utils/contactValidation';
import {
  ACTIONS,
  EMAIL_RE,
  INSTALL_ID_RE,
  REQUEST_CODE_RE,
  SwipehaltEnv,
  UnlockRequest,
  checkCharsValid,
  corsPreflight,
  jsonResponse,
  newRequestId,
  resolveSettings,
  saveRequest,
  sendAdminCopyEmail,
  sendTelegramRequest
} from '../../src/utils/swipehalt';

/**
 * Swipehalt Hard Lock — Web Unlock Request intake.
 *
 * Public page: https://ogrolabs.dev/swipehalt/unlock
 * Stores the request in KV (PENDING), then notifies the admin on Telegram
 * with 1-tap Approve / Reject inline buttons, plus an email record copy.
 *
 * SECURITY: No app secret and no PIN/HMAC generation for delivery happens
 * here beyond check-char verification of the submitted code. The secret
 * lives only in server env / KV settings and is never exposed to clients.
 */

const rateLimiter = new SlidingWindowRateLimiter(5, 15 * 60 * 1000);

export const onRequestOptions = async (): Promise<Response> => corsPreflight();

export const onRequestPost = async (context: {
  request: Request;
  env: SwipehaltEnv;
  waitUntil?: (promise: Promise<unknown>) => void;
}): Promise<Response> => {
  const { request, env } = context;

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
  const userEmail =
    typeof body.userEmail === 'string'
      ? body.userEmail.trim()
      : typeof body.contact === 'string'
        ? body.contact.trim()
        : '';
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
  if (!EMAIL_RE.test(userEmail) || userEmail.length > 200) {
    fieldErrors.userEmail = 'Enter a valid email address for your PIN.';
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

  if (!env.VISITS) {
    return jsonResponse(
      {
        ok: false,
        code: 'STORAGE_NOT_CONFIGURED',
        error: 'Request storage is not configured. Please email support@shazid.me with your request code.'
      },
      503
    );
  }

  const settings = await resolveSettings(env);

  // Check-char verification (forged-code protection).
  let checkChars: UnlockRequest['checkChars'] = 'unchecked';
  if (settings.appSecret) {
    const valid = await checkCharsValid(settings.appSecret, code);
    checkChars = valid ? 'valid' : 'invalid';
    if (!valid && settings.strictCheckChars) {
      return jsonResponse(
        {
          ok: false,
          code: 'INVALID_CODE',
          error: 'This request code is invalid. Please generate a fresh code in the Swipehalt app and try again.'
        },
        422
      );
    }
  }

  const unlockRequest: UnlockRequest = {
    requestId: newRequestId(),
    installId,
    code,
    action,
    userEmail,
    reason,
    status: 'PENDING',
    createdAt: Date.now(),
    checkChars
  };

  await saveRequest(env, unlockRequest);

  // Notify admin on Telegram with Approve / Reject buttons.
  const telegram = await sendTelegramRequest(settings, unlockRequest);
  if (telegram.ok && telegram.messageId) {
    unlockRequest.telegramMessageId = telegram.messageId;
    unlockRequest.telegramChatId = settings.chatId;
    await saveRequest(env, unlockRequest);
  }

  // Email record copy to hello@shazid.me (existing free delivery route).
  const emailCopy = await sendAdminCopyEmail(
    env,
    `Swipehalt unlock request ${code} — ${ACTIONS[action]}`,
    [
      `Install ID: ${installId}`,
      `Request code: ${code}`,
      `Action: ${action} (${ACTIONS[action]})`,
      `User email: ${userEmail}`,
      '',
      'Reason:',
      reason,
      '',
      'Approve or reject from Telegram, or in the web admin panel:',
      'https://ogrolabs.dev/swipehalt/admin',
      'Code expires 2 hours after creation in the app.'
    ]
  );

  if (!telegram.ok && !emailCopy.ok) {
    return jsonResponse(
      {
        ok: false,
        code: 'DELIVERY_FAILED',
        error:
          'Your request was saved but we could not notify the admin right now. Please also email support@shazid.me with your request code.'
      },
      502
    );
  }

  return jsonResponse({
    ok: true,
    requestId: unlockRequest.requestId,
    message: 'Your unlock request has been received.'
  });
};

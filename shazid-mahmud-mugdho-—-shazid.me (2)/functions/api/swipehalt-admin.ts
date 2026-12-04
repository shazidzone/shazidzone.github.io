import { SlidingWindowRateLimiter } from '../../src/utils/contactValidation';
import {
  ACTIONS,
  INSTALL_ID_RE,
  REQUEST_CODE_RE,
  SwipehaltEnv,
  checkCharsValid,
  computePin,
  corsPreflight,
  decideRequest,
  isValidSecretHex,
  jsonResponse,
  listRequests,
  loadStoredSettings,
  registerTelegramWebhook,
  resolveSettings,
  saveStoredSettings,
  sendTelegramTest
} from '../../src/utils/swipehalt';

/**
 * Swipehalt — protected web admin API.
 *
 * Admin page: https://ogrolabs.dev/swipehalt/admin
 * Auth: Authorization: Bearer <password>. Two passwords are accepted:
 *   1. The existing shazid.me ADMIN_PASSWORD server secret.
 *   2. A Swipehalt-only admin password (only its SHA-256 hash is in code;
 *      rotate by replacing the hash). Added 2026-12-04 after the owner
 *      could not recall the shared admin password.
 * Secret values are never returned to the client — settings responses only
 * report whether each value is configured.
 */

const SWIPEHALT_ADMIN_PASSWORD_SHA256 =
  'be93c9774d76ed4df506c0a1201572c35988fc9260cb118f3aba4da63742420d';

const authFailLimiter = new SlidingWindowRateLimiter(10, 15 * 60 * 1000);

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function isAuthorized(request: Request, env: SwipehaltEnv): Promise<boolean> {
  const header = request.headers.get('Authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) return false;
  if (env.ADMIN_PASSWORD && timingSafeEqual(token, env.ADMIN_PASSWORD)) return true;
  const hash = await sha256Hex(token);
  return timingSafeEqual(hash, SWIPEHALT_ADMIN_PASSWORD_SHA256);
}

export const onRequestOptions = async (): Promise<Response> => corsPreflight();

export const onRequestPost = async (context: {
  request: Request;
  env: SwipehaltEnv;
}): Promise<Response> => {
  const { request, env } = context;

  if (!(await isAuthorized(request, env))) {
    const clientIp =
      request.headers.get('CF-Connecting-IP') ||
      request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
      'unknown-ip';
    const rateStatus = authFailLimiter.check(clientIp);
    if (!rateStatus.allowed) {
      return jsonResponse(
        {
          ok: false,
          code: 'RATE_LIMITED',
          error: `Too many failed login attempts. Please wait ${rateStatus.retryAfterSeconds} seconds.`
        },
        429
      );
    }
    return jsonResponse({ ok: false, code: 'UNAUTHORIZED', error: 'Invalid admin password.' }, 401);
  }
  if (!env.VISITS) {
    return jsonResponse(
      { ok: false, code: 'KV_NOT_BOUND', error: 'KV storage is not bound on the server.' },
      503
    );
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse({ ok: false, code: 'INVALID_JSON', error: 'Invalid JSON payload.' }, 400);
  }

  const action = typeof body.action === 'string' ? body.action : '';

  // --- List requests + settings status (no secret values) ------------------
  if (action === 'list') {
    const [requests, settings] = await Promise.all([listRequests(env, 50), resolveSettings(env)]);
    return jsonResponse({
      ok: true,
      requests,
      settings: {
        hasBotToken: Boolean(settings.botToken),
        chatId: settings.chatId,
        hasAppSecret: Boolean(settings.appSecret),
        secretSource: settings.secretSource,
        strictCheckChars: settings.strictCheckChars,
        webhookRegisteredAt: settings.webhookRegisteredAt
      }
    });
  }

  // --- Approve / Reject ------------------------------------------------------
  if (action === 'approve' || action === 'reject') {
    const requestId = typeof body.requestId === 'string' ? body.requestId : '';
    if (!/^[0-9a-f]{12}$/.test(requestId)) {
      return jsonResponse({ ok: false, code: 'VALIDATION_ERROR', error: 'Invalid requestId.' }, 422);
    }
    const result = await decideRequest(
      env,
      requestId,
      action === 'approve' ? 'APPROVED' : 'REJECTED',
      'admin'
    );
    return jsonResponse({ ...result }, result.ok ? 200 : 422);
  }

  // --- Save settings (empty string = keep existing, null = clear override) --
  if (action === 'saveSettings') {
    const stored = await loadStoredSettings(env);

    if (typeof body.botToken === 'string' && body.botToken.trim()) {
      stored.botToken = body.botToken.trim();
    } else if (body.botToken === null) {
      delete stored.botToken;
    }

    if (typeof body.chatId === 'string' && body.chatId.trim()) {
      stored.chatId = body.chatId.trim();
    } else if (body.chatId === null) {
      delete stored.chatId;
    }

    if (typeof body.appSecret === 'string' && body.appSecret.trim()) {
      const secret = body.appSecret.trim();
      if (!isValidSecretHex(secret)) {
        return jsonResponse(
          {
            ok: false,
            code: 'VALIDATION_ERROR',
            error: 'App secret must be 64+ hex characters (matching hardLockSecretHex in the app).'
          },
          422
        );
      }
      stored.appSecret = secret.toLowerCase().replace(/^0x/, '');
    } else if (body.appSecret === null) {
      delete stored.appSecret;
    }

    if (typeof body.strictCheckChars === 'boolean') {
      stored.strictCheckChars = body.strictCheckChars;
    }

    await saveStoredSettings(env, stored);
    const settings = await resolveSettings(env);
    return jsonResponse({
      ok: true,
      settings: {
        hasBotToken: Boolean(settings.botToken),
        chatId: settings.chatId,
        hasAppSecret: Boolean(settings.appSecret),
        secretSource: settings.secretSource,
        strictCheckChars: settings.strictCheckChars,
        webhookRegisteredAt: settings.webhookRegisteredAt
      }
    });
  }

  // --- Register Telegram webhook + send test message -------------------------
  if (action === 'registerWebhook') {
    const stored = await loadStoredSettings(env);
    if (!stored.webhookSecret) {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      stored.webhookSecret = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
    const settings = await resolveSettings(env);
    if (!settings.botToken || !settings.chatId) {
      return jsonResponse(
        {
          ok: false,
          code: 'TELEGRAM_NOT_CONFIGURED',
          error: 'Telegram bot token / admin chat ID not configured yet. Save them in settings first.'
        },
        422
      );
    }
    const registered = await registerTelegramWebhook(settings, stored.webhookSecret);
    if (!registered.ok) {
      return jsonResponse(
        {
          ok: false,
          code: 'WEBHOOK_FAILED',
          error: `Telegram setWebhook failed${registered.description ? `: ${registered.description}` : '.'}`
        },
        502
      );
    }
    stored.webhookRegisteredAt = Date.now();
    await saveStoredSettings(env, stored);
    const testSent = await sendTelegramTest(settings);
    return jsonResponse({ ok: true, webhookRegisteredAt: stored.webhookRegisteredAt, testSent });
  }

  // --- Manual PIN fallback generator -----------------------------------------
  if (action === 'manualPin') {
    const installId = typeof body.installId === 'string' ? body.installId.trim().toLowerCase() : '';
    const code = typeof body.code === 'string' ? body.code.trim().toUpperCase() : '';
    const pinAction = typeof body.pinAction === 'string' ? body.pinAction.trim().toUpperCase() : '';

    if (!INSTALL_ID_RE.test(installId) || !REQUEST_CODE_RE.test(code) || !ACTIONS[pinAction]) {
      return jsonResponse(
        {
          ok: false,
          code: 'VALIDATION_ERROR',
          error: 'Enter a valid Install ID, request code (SH-NNNN-CC), and action.'
        },
        422
      );
    }

    const settings = await resolveSettings(env);
    if (!settings.appSecret) {
      return jsonResponse(
        {
          ok: false,
          code: 'SECRET_NOT_CONFIGURED',
          error: 'App secret not configured. Save it in settings first.'
        },
        422
      );
    }

    const [pin, valid] = await Promise.all([
      computePin(settings.appSecret, installId, code, pinAction),
      checkCharsValid(settings.appSecret, code)
    ]);
    return jsonResponse({ ok: true, pin, checkCharsValid: valid });
  }

  return jsonResponse({ ok: false, code: 'UNKNOWN_ACTION', error: 'Unknown admin action.' }, 400);
};

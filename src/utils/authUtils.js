/**
 * Returns a safe in-app path to go back to after login.
 * Only internal paths are allowed and the auth screen itself is never a return target.
 */
export function getSafeReturnPath(from, fallback = '/home') {
  if (typeof from !== 'string') return fallback;
  if (!from.startsWith('/') || from.startsWith('//')) return fallback;
  if (from === '/auth' || from === '/') return fallback;
  return from;
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_REGEX = /^\d{10}$/;

/** Normalizes a phone number (+91 / spaces stripped to 10 digits) or email (lowercased). */
export function normalizeIdentifier(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (trimmed.includes('@')) {
    return trimmed.toLowerCase();
  }
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) {
    return digits.slice(2);
  }
  return digits;
}

/** Validates a login/reset identifier as either a 10-digit phone number or an email address. */
export function validateIdentifier(raw) {
  const normalized = normalizeIdentifier(raw);
  if (!normalized) {
    return { valid: false, kind: null, normalized: '', error: 'auth_identifier_required' };
  }
  if (EMAIL_REGEX.test(normalized)) {
    return { valid: true, kind: 'email', normalized, error: null };
  }
  if (PHONE_REGEX.test(normalized)) {
    return { valid: true, kind: 'phone', normalized, error: null };
  }
  return { valid: false, kind: null, normalized, error: 'auth_identifier_invalid' };
}

/** Validates a password (minimum 6 characters). */
export function validatePassword(password) {
  const value = String(password || '');
  if (value.length < 6) {
    return { valid: false, error: 'auth_password_min' };
  }
  return { valid: true, error: null };
}

/**
 * In-memory OTP send rate limiter (per normalized phone number).
 * Prevents accidental or abusive OTP resend loops from running up SMS costs:
 *  - Minimum 60s cooldown between sends to the same number
 *  - Maximum 5 sends within any rolling 15-minute window
 */
export function createOtpRateLimiter({
  nowFn = () => Date.now(),
  cooldownMs = 60_000,
  windowMs = 15 * 60_000,
  maxAttempts = 5,
} = {}) {
  const historyByPhone = new Map();

  return {
    checkAndRecord(rawPhone) {
      const phone = normalizeIdentifier(rawPhone);
      if (!phone) {
        return { allowed: false, waitSeconds: 0, error: 'auth_valid_phone_error' };
      }
      const now = nowFn();
      const recent = (historyByPhone.get(phone) || []).filter((ts) => now - ts < windowMs);

      if (recent.length > 0) {
        const elapsedSinceLast = now - recent[recent.length - 1];
        if (elapsedSinceLast < cooldownMs) {
          const waitSeconds = Math.max(1, Math.ceil((cooldownMs - elapsedSinceLast) / 1000));
          return { allowed: false, waitSeconds, error: 'auth_otp_rate_limited' };
        }
      }

      if (recent.length >= maxAttempts) {
        const oldestInWindow = recent[0];
        const waitSeconds = Math.max(1, Math.ceil((windowMs - (now - oldestInWindow)) / 1000));
        return { allowed: false, waitSeconds, error: 'auth_otp_rate_limited' };
      }

      recent.push(now);
      historyByPhone.set(phone, recent);
      return { allowed: true, waitSeconds: 0, error: null };
    },

    reset() {
      historyByPhone.clear();
    },
  };
}

/**
 * True ONLY in a local/dev build (`env.DEV === true` and `env.PROD !== true`) when `VITE_DATA_MODE=real`.
 * Guarantees the temporary development-only email login can never appear or run in production builds.
 */
export function isDevEmailLoginAllowed(env = {}) {
  const isDev = Boolean(env?.DEV) && env?.PROD !== true;
  const isReal = String(env?.VITE_DATA_MODE ?? '').trim().toLowerCase() === 'real';
  return isDev && isReal;
}

/**
 * Maps a `public.profiles` row (and optional Supabase auth user) to the app's user object shape.
 */
export function mapDbProfileToUser(profile, authUser = null) {
  if (!profile && !authUser) return null;
  const rawProvider = authUser?.app_metadata?.provider || profile?.provider || 'supabase';
  return {
    id: profile?.id || authUser?.id || null,
    name: profile?.full_name ?? authUser?.user_metadata?.full_name ?? '',
    phone: profile?.phone || normalizeIdentifier(authUser?.phone) || '',
    email: profile?.email || authUser?.email || '',
    locality: profile?.locality ?? authUser?.user_metadata?.locality ?? '',
    avatarUrl: profile?.avatar_url || authUser?.user_metadata?.avatar_url || null,
    language: profile?.language || 'en',
    notificationPrefs: profile?.notification_prefs || {
      pickup_updates: true,
      report_status: true,
      ngo_news: true,
    },
    role: profile?.role || 'citizen',
    businessProfileId: profile?.business_profile_id || null,
    accountType: profile?.business_profile_id ? 'business' : 'individual',
    provider: rawProvider,
  };
}


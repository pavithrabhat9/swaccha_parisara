import { storageAdapter, STORAGE_KEYS } from './storageAdapter';
import { isRealMode, getSupabaseClient } from './supabaseClient';
import { profileApi } from './profileApi';
import {
  normalizeIdentifier,
  createOtpRateLimiter,
  isDevEmailLoginAllowed,
  mapDbProfileToUser,
} from '../utils/authUtils';

/**
 * Identifier an account is stored under in mock mode.
 */
export const accountKeyFor = (user) => {
  if (user?.provider === 'google') return 'google:mock';
  return user?.phone || user?.email?.toLowerCase() || null;
};

const readEnv = () => {
  try {
    return import.meta.env || {};
  } catch {
    return {};
  }
};

const readAccounts = () => {
  const accounts = storageAdapter.get(STORAGE_KEYS.ACCOUNTS, {});
  return accounts && typeof accounts === 'object' ? accounts : {};
};

const stripSecret = (account) => {
  if (!account) return null;
  const safeUser = { ...account };
  delete safeUser.password;
  return safeUser;
};

const findEntryByIdentifier = (accounts, rawIdentifier) => {
  const normalized = normalizeIdentifier(rawIdentifier);
  if (!normalized) return null;
  if (accounts[normalized]) {
    return { key: normalized, account: accounts[normalized] };
  }
  for (const [key, account] of Object.entries(accounts)) {
    if (!account) continue;
    if (account.phone && normalizeIdentifier(account.phone) === normalized) {
      return { key, account };
    }
    if (account.email && account.email.toLowerCase() === normalized) {
      return { key, account };
    }
  }
  return null;
};

const otpLimiter = createOtpRateLimiter();

const toE164India = (rawPhone) => {
  const digits = normalizeIdentifier(rawPhone);
  if (!/^\d{10}$/.test(digits)) return null;
  return `+91${digits}`;
};

export const authApi = {
  /** True when the app is configured to use Supabase (`VITE_DATA_MODE=real`). */
  isRealMode: () => isRealMode(),

  /** Current session user (null when logged out). Works in both mock and real mode. */
  getUser: async () => {
    if (!isRealMode()) {
      return storageAdapter.get(STORAGE_KEYS.AUTH_SESSION, null);
    }
    try {
      const supabase = await getSupabaseClient();
      const { data: sessionData, error } = await supabase.auth.getSession();
      if (error || !sessionData?.session?.user) {
        storageAdapter.remove(STORAGE_KEYS.AUTH_SESSION);
        return null;
      }
      const profile = await profileApi.getCurrentProfile();
      return profile || mapDbProfileToUser(null, sessionData.session.user);
    } catch {
      return null;
    }
  },

  /** Whether the user previously skipped login to continue as a guest (always local-only). */
  getGuestMode: async () => {
    return storageAdapter.getRaw(STORAGE_KEYS.AUTH_GUEST_MODE) === '1';
  },

  /** Remembers or clears the user's guest-mode skip choice (local-only, no server session). */
  setGuestMode: async (enabled) => {
    if (enabled) {
      storageAdapter.setRaw(STORAGE_KEYS.AUTH_GUEST_MODE, '1');
    } else {
      storageAdapter.remove(STORAGE_KEYS.AUTH_GUEST_MODE);
    }
  },

  /**
   * Saves the session user.
   * - Mock mode: persists in localStorage and remembers in local `ACCOUNTS`.
   * - Real mode: updates the user's `public.profiles` row via `profileApi`.
   */
  saveUser: async (user) => {
    if (isRealMode()) {
      storageAdapter.remove(STORAGE_KEYS.AUTH_GUEST_MODE);
      const res = await profileApi.updateMyProfile({
        name: user?.name,
        locality: user?.locality,
        avatarUrl: user?.avatarUrl,
        language: user?.language,
        notificationPrefs: user?.notificationPrefs,
      });
      return res.user || user;
    }

    const safeUser = stripSecret(user);
    storageAdapter.remove(STORAGE_KEYS.AUTH_GUEST_MODE);
    storageAdapter.set(STORAGE_KEYS.AUTH_SESSION, safeUser);
    const key = accountKeyFor(safeUser);
    if (key && safeUser?.name) {
      const accounts = readAccounts();
      const existing = accounts[key];
      accounts[key] = { ...(existing || {}), ...safeUser };
      storageAdapter.set(STORAGE_KEYS.ACCOUNTS, accounts);
    }
    return safeUser;
  },

  /** Looks up a previously created account (mock mode only). */
  findAccount: async (key) => {
    if (isRealMode()) return null;
    if (!key) return null;
    const accounts = readAccounts();
    if (accounts[key]) return stripSecret(accounts[key]);
    const matched = findEntryByIdentifier(accounts, key);
    return matched ? stripSecret(matched.account) : null;
  },

  /**
   * Mock-only local account registration.
   * Explicitly unreachable in real mode so mock plain-text passwords can never be used when connected to Supabase.
   */
  registerAccount: async ({ name, phone, email, locality, password, accountType = 'individual' }) => {
    if (isRealMode()) {
      return { success: false, error: 'auth_mock_unreachable_in_real_mode' };
    }
    const accounts = readAccounts();
    const cleanPhone = normalizeIdentifier(phone);
    const cleanEmail = email ? String(email).trim().toLowerCase() : '';

    if (cleanPhone && findEntryByIdentifier(accounts, cleanPhone)) {
      return { success: false, error: 'auth_account_exists' };
    }
    if (cleanEmail && findEntryByIdentifier(accounts, cleanEmail)) {
      return { success: false, error: 'auth_account_exists' };
    }

    const account = {
      name: String(name || '').trim(),
      phone: cleanPhone,
      ...(cleanEmail ? { email: cleanEmail } : {}),
      locality,
      accountType,
      provider: 'password',
      password,
    };

    const key = accountKeyFor(account);
    if (!key) {
      return { success: false, error: 'auth_identifier_required' };
    }

    accounts[key] = account;
    storageAdapter.set(STORAGE_KEYS.ACCOUNTS, accounts);

    const safeUser = stripSecret(account);
    storageAdapter.remove(STORAGE_KEYS.AUTH_GUEST_MODE);
    storageAdapter.set(STORAGE_KEYS.AUTH_SESSION, safeUser);
    return { success: true, user: safeUser };
  },

  /**
   * Mock-only credential check.
   * Explicitly unreachable in real mode.
   */
  authenticateAccount: async (identifier, password) => {
    if (isRealMode()) {
      return { success: false, error: 'auth_mock_unreachable_in_real_mode' };
    }
    const accounts = readAccounts();
    const matched = findEntryByIdentifier(accounts, identifier);
    if (!matched) {
      return { success: false, error: 'auth_invalid_credentials' };
    }
    if (matched.account.password && matched.account.password !== password) {
      return { success: false, error: 'auth_invalid_credentials' };
    }
    const safeUser = stripSecret(matched.account);
    storageAdapter.remove(STORAGE_KEYS.AUTH_GUEST_MODE);
    storageAdapter.set(STORAGE_KEYS.AUTH_SESSION, safeUser);
    return { success: true, user: safeUser };
  },

  /**
   * Mock-only password reset.
   * Explicitly unreachable in real mode.
   */
  resetPassword: async (identifier, newPassword) => {
    if (isRealMode()) {
      return { success: false, error: 'auth_mock_unreachable_in_real_mode' };
    }
    const accounts = readAccounts();
    const matched = findEntryByIdentifier(accounts, identifier);
    if (!matched) {
      return { success: false, error: 'auth_account_not_found' };
    }
    accounts[matched.key] = { ...matched.account, password: newPassword };
    storageAdapter.set(STORAGE_KEYS.ACCOUNTS, accounts);
    return { success: true };
  },

  /**
   * Real-mode Phone OTP send with rate limiting (60s cooldown, max 5 per 15m).
   * Never logs phone numbers or tokens.
   */
  sendPhoneOtp: async (rawPhone) => {
    const e164 = toE164India(rawPhone);
    if (!e164) {
      return { success: false, error: 'auth_valid_phone_error' };
    }
    const limit = otpLimiter.checkAndRecord(rawPhone);
    if (!limit.allowed) {
      return { success: false, error: limit.error, waitSeconds: limit.waitSeconds };
    }
    if (!isRealMode()) {
      return { success: true, waitSeconds: 60 };
    }
    const supabase = await getSupabaseClient();
    const { error } = await supabase.auth.signInWithOtp({ phone: e164 });
    if (error) {
      return { success: false, error: 'auth_authentication_error' };
    }
    return { success: true, waitSeconds: 60 };
  },

  /**
   * Real-mode 6-digit Phone OTP verification.
   */
  verifyPhoneOtp: async (rawPhone, code) => {
    const e164 = toE164India(rawPhone);
    if (!e164) {
      return { success: false, error: 'auth_valid_phone_error' };
    }
    const cleanCode = String(code || '').trim();
    if (!/^\d{6}$/.test(cleanCode)) {
      return { success: false, error: 'auth_otp_6digit_invalid' };
    }
    const supabase = await getSupabaseClient();
    const { data, error } = await supabase.auth.verifyOtp({
      phone: e164,
      token: cleanCode,
      type: 'sms',
    });
    if (error || !data?.user) {
      return { success: false, error: 'auth_otp_6digit_invalid' };
    }
    storageAdapter.remove(STORAGE_KEYS.AUTH_GUEST_MODE);
    const profile = await profileApi.getCurrentProfile();
    const needsSetup = !profile?.name || !profile?.locality;
    return {
      success: true,
      user: profile || mapDbProfileToUser(null, data.user),
      isReturning: !needsSetup,
    };
  },

  /**
   * Real-mode Google OAuth sign-in.
   */
  signInWithGoogleOAuth: async () => {
    const supabase = await getSupabaseClient();
    const redirectTo =
      typeof window !== 'undefined' ? `${window.location.origin}/home` : undefined;
    const { error } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: redirectTo ? { redirectTo } : undefined,
    });
    if (error) {
      return { success: false, error: 'auth_authentication_error' };
    }
    return { success: true, redirecting: true };
  },

  /**
   * Linking: a logged-in Google/email user adds and verifies a phone number with OTP
   * on the same `auth.users` row so they keep ONE `public.profiles` row, not two.
   */
  startLinkPhoneWithOtp: async (rawPhone) => {
    const e164 = toE164India(rawPhone);
    if (!e164) {
      return { success: false, error: 'auth_valid_phone_error' };
    }
    const limit = otpLimiter.checkAndRecord(rawPhone);
    if (!limit.allowed) {
      return { success: false, error: limit.error, waitSeconds: limit.waitSeconds };
    }
    const supabase = await getSupabaseClient();
    const { error } = await supabase.auth.updateUser({ phone: e164 });
    if (error) {
      return { success: false, error: 'auth_authentication_error' };
    }
    return { success: true, waitSeconds: 60 };
  },

  verifyLinkPhoneOtp: async (rawPhone, code) => {
    const e164 = toE164India(rawPhone);
    if (!e164) {
      return { success: false, error: 'auth_valid_phone_error' };
    }
    const cleanCode = String(code || '').trim();
    if (!/^\d{6}$/.test(cleanCode)) {
      return { success: false, error: 'auth_otp_6digit_invalid' };
    }
    const supabase = await getSupabaseClient();
    const { error } = await supabase.auth.verifyOtp({
      phone: e164,
      token: cleanCode,
      type: 'phone_change',
    });
    if (error) {
      return { success: false, error: 'auth_otp_6digit_invalid' };
    }
    const profile = await profileApi.getCurrentProfile();
    return { success: true, user: profile };
  },

  /**
   * Linking (reverse): a logged-in phone user links their Google identity to the same `auth.users` row.
   */
  linkGoogleIdentity: async () => {
    const supabase = await getSupabaseClient();
    const redirectTo =
      typeof window !== 'undefined' ? `${window.location.origin}/profile` : undefined;
    const { error } = await supabase.auth.linkIdentity({
      provider: 'google',
      options: redirectTo ? { redirectTo } : undefined,
    });
    if (error) {
      return { success: false, error: 'auth_authentication_error' };
    }
    return { success: true, redirecting: true };
  },

  /**
   * Temporary DEVELOPMENT-ONLY email login/signup against Supabase Auth.
   * Strictly gated by `isDevEmailLoginAllowed(import.meta.env)` so it cannot run in production builds.
   */
  devEmailAuth: async ({ email, password, isSignUp = false, name = '', locality = '' }) => {
    if (!isDevEmailLoginAllowed(readEnv())) {
      return { success: false, error: 'auth_authentication_error' };
    }
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      return { success: false, error: 'auth_email_invalid' };
    }
    if (!password || String(password).length < 6) {
      return { success: false, error: 'auth_password_min' };
    }
    const supabase = await getSupabaseClient();
    if (isSignUp) {
      const { data, error } = await supabase.auth.signUp({
        email: cleanEmail,
        password,
        options: {
          data: {
            full_name: String(name || '').trim(),
            locality: locality || 'Kadri',
          },
        },
      });
      if (error || !data?.user || !data?.session) {
        return { success: false, error: 'auth_invalid_credentials' };
      }
    } else {
      const { data, error } = await supabase.auth.signInWithPassword({
        email: cleanEmail,
        password,
      });
      if (error || !data?.user || !data?.session) {
        return { success: false, error: 'auth_invalid_credentials' };
      }
    }
    storageAdapter.remove(STORAGE_KEYS.AUTH_GUEST_MODE);
    const profile = await profileApi.getCurrentProfile();
    return { success: true, user: profile };
  },

  /**
   * Subscribes to Supabase session changes in real mode so reloads, token refreshes,
   * and expired sessions update app state reactively.
   */
  subscribeAuthChanges: (onEvent) => {
    if (!isRealMode()) return () => {};
    let subscription = null;
    let active = true;
    getSupabaseClient()
      .then((supabase) => {
        if (!active) return;
        const { data } = supabase.auth.onAuthStateChange((event, session) => {
          onEvent(event, session);
        });
        subscription = data?.subscription;
      })
      .catch(() => {});
    return () => {
      active = false;
      subscription?.unsubscribe?.();
    };
  },

  /** Ends the session and clears guest mode so sign-out returns to the login screen. */
  removeUser: async () => {
    storageAdapter.remove(STORAGE_KEYS.AUTH_SESSION);
    storageAdapter.remove(STORAGE_KEYS.AUTH_GUEST_MODE);
    if (isRealMode()) {
      try {
        const supabase = await getSupabaseClient();
        await supabase.auth.signOut();
      } catch {
        // Ignore network errors during local sign-out cleanup
      }
    }
  },
};

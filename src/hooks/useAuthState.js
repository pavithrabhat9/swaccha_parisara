import { useState, useCallback, useEffect, useRef } from 'react';
import { authApi } from '../services/authApi';
import {
  validateIdentifier,
  validatePassword,
  isDevEmailLoginAllowed,
} from '../utils/authUtils';

// STUB: simulated Google account (used ONLY in mock mode).
const GOOGLE_STUB_USER = {
  name: 'Google User (sample)',
  email: 'citizen.sample@example.com',
  provider: 'google',
};
const GOOGLE_STUB_KEY = 'google:mock';

const readEnv = () => {
  try {
    return import.meta.env || {};
  } catch {
    return {};
  }
};

/**
 * Shared auth logic (consumed through AuthProvider / useAuth so every screen sees one session).
 *
 * Supports two modes (controlled by `VITE_DATA_MODE`, default `mock`):
 *  - Mock mode: local-only session, 4-digit simulated OTP, simulated Google, local accounts.
 *  - Real mode: Supabase Auth (Phone OTP with 6-digit code & resend rate limit, Google OAuth,
 *    identity linking to a single `public.profiles` row, session persistence & expiry handling,
 *    plus a clearly marked dev-only email login blocked in production builds).
 *  - Guests & Skip remain local-only in both modes.
 */
export function useAuthState() {
  const [user, setUser] = useState(null);
  const [isLoggedIn, setIsLoggedIn] = useState(false);
  const [isGuest, setIsGuest] = useState(false);
  const [authLoading, setAuthLoading] = useState(true);
  const [authStep, setAuthStep] = useState('phone'); // 'phone' | 'otp' | 'setup' | 'done'
  const [sessionExpired, setSessionExpired] = useState(false);
  const manualLogoutRef = useRef(false);
  const hadActiveSessionRef = useRef(false);

  const realMode = authApi.isRealMode();
  const devEmailAllowed = isDevEmailLoginAllowed(readEnv());

  // Restore the persisted session or guest-mode choice on first load
  useEffect(() => {
    let mounted = true;
    const init = async () => {
      const [stored, guestMode] = await Promise.all([
        authApi.getUser(),
        authApi.getGuestMode(),
      ]);
      if (!mounted) return;
      if (stored && (stored.id || (stored.name && stored.locality))) {
        setUser(stored);
        if (stored.name && stored.locality) {
          setIsLoggedIn(true);
          setIsGuest(false);
          setAuthStep('done');
          hadActiveSessionRef.current = true;
        } else {
          setAuthStep('setup');
        }
      } else if (guestMode) {
        setIsGuest(true);
      }
      setAuthLoading(false);
    };
    init();

    const unsubscribe = authApi.subscribeAuthChanges(async (event, session) => {
      if (!mounted) return;
      if (event === 'SIGNED_OUT') {
        const wasUnexpected = hadActiveSessionRef.current && !manualLogoutRef.current;
        manualLogoutRef.current = false;
        hadActiveSessionRef.current = false;
        setUser(null);
        setIsLoggedIn(false);
        setAuthStep('phone');
        if (wasUnexpected) {
          setIsGuest(false);
          setSessionExpired(true);
        }
        return;
      }
      if (
        (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED' || event === 'USER_UPDATED') &&
        session?.user
      ) {
        const profile = await authApi.getUser();
        if (!mounted || !profile) return;
        setUser(profile);
        setSessionExpired(false);
        if (profile.name && profile.locality) {
          setIsLoggedIn(true);
          setIsGuest(false);
          setAuthStep('done');
          hadActiveSessionRef.current = true;
        } else {
          setAuthStep('setup');
        }
      }
    });

    return () => {
      mounted = false;
      unsubscribe?.();
    };
  }, []);

  const clearSessionExpired = useCallback(() => {
    setSessionExpired(false);
  }, []);

  const startSession = useCallback(async (account) => {
    const saved = await authApi.saveUser(account);
    setUser(saved || account);
    setIsLoggedIn(true);
    setIsGuest(false);
    setSessionExpired(false);
    setAuthStep('done');
    hadActiveSessionRef.current = true;
  }, []);

  const skipAuth = useCallback(async () => {
    setUser(null);
    setIsLoggedIn(false);
    setIsGuest(true);
    setSessionExpired(false);
    setAuthStep('phone');
    await authApi.setGuestMode(true);
  }, []);

  // Phone OTP send (mock mode synchronous/instant; real mode sends via Supabase with 60s rate limit)
  const sendOtp = useCallback(async (phone) => {
    const cleaned = String(phone || '').replace(/\D/g, '').slice(-10);
    if (!cleaned || cleaned.length < 10) {
      return { success: false, error: 'auth_valid_phone_error' };
    }
    if (realMode) {
      const res = await authApi.sendPhoneOtp(cleaned);
      if (!res.success) return res;
      setUser({ phone: cleaned });
      setSessionExpired(false);
      setAuthStep('otp');
      return res;
    }
    setUser({ phone: cleaned });
    setSessionExpired(false);
    setAuthStep('otp');
    return { success: true };
  }, [realMode]);

  // Phone OTP verify (6 digits in real mode; 4 digits in mock mode)
  const verifyOtp = useCallback(async (code) => {
    if (realMode) {
      const res = await authApi.verifyPhoneOtp(user?.phone, code);
      if (!res.success) return res;
      setUser(res.user);
      setSessionExpired(false);
      if (res.isReturning) {
        setIsLoggedIn(true);
        setIsGuest(false);
        setAuthStep('done');
        hadActiveSessionRef.current = true;
      } else {
        setAuthStep('setup');
      }
      return { success: true, isReturning: res.isReturning };
    }

    if (!code || !/^\d{4}$/.test(code)) {
      return { success: false, error: 'auth_otp_invalid' };
    }
    const existing = await authApi.findAccount(user?.phone);
    if (existing) {
      await startSession(existing);
      return { success: true, isReturning: true };
    }
    setAuthStep('setup');
    return { success: true, isReturning: false };
  }, [realMode, user?.phone, startSession]);

  // Google Sign-In (real mode OAuth; mock mode sample identity)
  const signInWithGoogle = useCallback(async () => {
    setSessionExpired(false);
    if (realMode) {
      return authApi.signInWithGoogleOAuth();
    }
    const existing = await authApi.findAccount(GOOGLE_STUB_KEY);
    if (existing) {
      await startSession(existing);
      return { success: true, isReturning: true };
    }
    setUser({ ...GOOGLE_STUB_USER });
    setAuthStep('setup');
    return { success: true, isReturning: false };
  }, [realMode, startSession]);

  // Development-only Email Login/Signup (real mode + import.meta.env.DEV only)
  const devEmailLogin = useCallback(async (params) => {
    setSessionExpired(false);
    const res = await authApi.devEmailAuth(params);
    if (!res.success) return res;
    setUser(res.user);
    if (res.user?.name && res.user?.locality) {
      setIsLoggedIn(true);
      setIsGuest(false);
      setAuthStep('done');
      hadActiveSessionRef.current = true;
    } else {
      setAuthStep('setup');
    }
    return res;
  }, []);

  // Identity linking: add & verify a phone on the current logged-in account (keeps ONE profile)
  const startLinkPhone = useCallback(async (phone) => {
    return authApi.startLinkPhoneWithOtp(phone);
  }, []);

  const verifyLinkPhone = useCallback(async (phone, code) => {
    const res = await authApi.verifyLinkPhoneOtp(phone, code);
    if (res.success && res.user) {
      setUser(res.user);
    }
    return res;
  }, []);

  // Identity linking: link Google to the current logged-in phone account (keeps ONE profile)
  const linkGoogle = useCallback(async () => {
    return authApi.linkGoogleIdentity();
  }, []);

  // Mock-only credential login (unreachable in real mode)
  const loginWithCredentials = useCallback(async (identifier, password) => {
    if (realMode) {
      return { success: false, error: 'auth_mock_unreachable_in_real_mode' };
    }
    const idCheck = validateIdentifier(identifier);
    if (!idCheck.valid) {
      return { success: false, error: idCheck.error };
    }
    const pwCheck = validatePassword(password);
    if (!pwCheck.valid) {
      return { success: false, error: pwCheck.error };
    }
    const result = await authApi.authenticateAccount(idCheck.normalized, password);
    if (!result.success) {
      return result;
    }
    setUser(result.user);
    setIsLoggedIn(true);
    setIsGuest(false);
    setSessionExpired(false);
    setAuthStep('done');
    return { success: true, user: result.user };
  }, [realMode]);

  // Mock-only credential sign-up (unreachable in real mode)
  const signUpWithCredentials = useCallback(async ({ name, phone, email, locality, password }) => {
    if (realMode) {
      return { success: false, error: 'auth_mock_unreachable_in_real_mode' };
    }
    if (!name?.trim()) {
      return { success: false, error: 'auth_name_required' };
    }
    const phoneCheck = validateIdentifier(phone);
    if (!phoneCheck.valid || phoneCheck.kind !== 'phone') {
      return { success: false, error: 'auth_valid_phone_error' };
    }
    if (email && email.trim()) {
      const emailCheck = validateIdentifier(email);
      if (!emailCheck.valid || emailCheck.kind !== 'email') {
        return { success: false, error: 'auth_email_invalid' };
      }
    }
    if (!locality) {
      return { success: false, error: 'auth_locality_required' };
    }
    const pwCheck = validatePassword(password);
    if (!pwCheck.valid) {
      return { success: false, error: pwCheck.error };
    }
    const result = await authApi.registerAccount({
      name: name.trim(),
      phone: phoneCheck.normalized,
      email: email?.trim() || '',
      locality,
      password,
    });
    if (!result.success) {
      return result;
    }
    setUser(result.user);
    setIsLoggedIn(true);
    setIsGuest(false);
    setSessionExpired(false);
    setAuthStep('done');
    return { success: true, user: result.user };
  }, [realMode]);

  // Mock-only forgot password step 1 (unreachable in real mode)
  const checkAccountExists = useCallback(async (identifier) => {
    if (realMode) {
      return { success: false, error: 'auth_mock_unreachable_in_real_mode' };
    }
    const idCheck = validateIdentifier(identifier);
    if (!idCheck.valid) {
      return { success: false, error: idCheck.error };
    }
    const account = await authApi.findAccount(idCheck.normalized);
    if (!account) {
      return { success: false, error: 'auth_account_not_found' };
    }
    return { success: true, identifier: idCheck.normalized };
  }, [realMode]);

  // Mock-only forgot password step 2 (unreachable in real mode)
  const resetPassword = useCallback(async (identifier, newPassword) => {
    if (realMode) {
      return { success: false, error: 'auth_mock_unreachable_in_real_mode' };
    }
    const pwCheck = validatePassword(newPassword);
    if (!pwCheck.valid) {
      return { success: false, error: pwCheck.error };
    }
    return authApi.resetPassword(identifier, newPassword);
  }, [realMode]);

  // Complete first-time sign-up (Google / OTP setup step)
  const completeSetup = useCallback(async (name, locality, accountType = 'individual') => {
    if (!name?.trim()) {
      return { success: false, error: 'auth_name_required' };
    }
    if (!locality) {
      return { success: false, error: 'auth_locality_required' };
    }
    const fullUser = { ...user, name: name.trim(), locality, accountType };
    await startSession(fullUser);
    return { success: true };
  }, [user, startSession]);

  // Update an existing profile (used by the Profile page)
  const updateProfile = useCallback(async (updates) => {
    const trimmedName = updates?.name?.trim();
    const cleanedPhone = String(updates?.phone ?? user?.phone ?? '').replace(/\D/g, '').slice(0, 10);
    const nextLocality = updates?.locality || user?.locality;

    if (!trimmedName) {
      return { success: false, error: 'auth_name_required' };
    }
    if (!realMode && ((cleanedPhone && cleanedPhone.length < 10) || (!cleanedPhone && user?.provider !== 'google'))) {
      return { success: false, error: 'auth_valid_phone_error' };
    }
    if (!nextLocality) {
      return { success: false, error: 'auth_locality_required' };
    }

    const updatedUser = {
      ...user,
      name: trimmedName,
      ...(!realMode ? { phone: cleanedPhone } : {}),
      locality: nextLocality,
      ...(updates?.avatarUrl !== undefined ? { avatarUrl: updates.avatarUrl } : {}),
    };
    const saved = await authApi.saveUser(updatedUser);
    setUser(saved || updatedUser);
    return { success: true, user: saved || updatedUser };
  }, [user, realMode]);

  const logout = useCallback(() => {
    manualLogoutRef.current = true;
    hadActiveSessionRef.current = false;
    setUser(null);
    setIsLoggedIn(false);
    setIsGuest(false);
    setSessionExpired(false);
    setAuthStep('phone');
    authApi.removeUser();
  }, []);

  const accountType = user?.accountType || 'individual';

  return {
    user,
    isLoggedIn,
    isGuest,
    authLoading,
    authStep,
    setAuthStep,
    sessionExpired,
    clearSessionExpired,
    isRealAuthMode: realMode,
    isDevEmailAllowed: devEmailAllowed,
    accountType,
    isBusinessAccount: accountType === 'business',
    sendOtp,
    verifyOtp,
    signInWithGoogle,
    devEmailLogin,
    startLinkPhone,
    verifyLinkPhone,
    linkGoogle,
    loginWithCredentials,
    signUpWithCredentials,
    checkAccountExists,
    resetPassword,
    completeSetup,
    skipAuth,
    updateProfile,
    logout,
  };
}

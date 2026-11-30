import { isRealMode, getSupabaseClient } from './supabaseClient';
import { storageAdapter, STORAGE_KEYS } from './storageAdapter';
import { mapDbProfileToUser } from '../utils/authUtils';

/**
 * Profile Service (`profileApi`) — Dual-mode (mock / real) profile reader & updater.
 *
 * - Mock mode (default): reads and writes the local session profile via `storageAdapter`.
 * - Real mode (`VITE_DATA_MODE=real`): queries and updates `public.profiles` under RLS.
 *   Note: `phone`, `email`, and `role` are never sent in client updates (enforced by both
 *   this service and database column-level grants + triggers).
 */
export const profileApi = {
  async getCurrentProfile() {
    if (!isRealMode()) {
      return storageAdapter.get(STORAGE_KEYS.AUTH_SESSION, null);
    }

    const supabase = await getSupabaseClient();
    const { data: authData, error: authErr } = await supabase.auth.getUser();
    if (authErr || !authData?.user) return null;

    const { data: row, error: profErr } = await supabase
      .from('profiles')
      .select(
        'id, full_name, phone, email, locality, avatar_url, language, notification_prefs, role, business_profile_id, created_at, updated_at, deleted_at'
      )
      .eq('id', authData.user.id)
      .maybeSingle();

    if (profErr) return null;
    const mapped = mapDbProfileToUser(row, authData.user);
    if (mapped) {
      storageAdapter.set(STORAGE_KEYS.AUTH_SESSION, mapped);
    }
    return mapped;
  },

  async updateMyProfile(updates = {}) {
    if (!isRealMode()) {
      const current = storageAdapter.get(STORAGE_KEYS.AUTH_SESSION, null) || {};
      const next = {
        ...current,
        ...(updates.name !== undefined ? { name: String(updates.name).trim() } : {}),
        ...(updates.locality !== undefined ? { locality: updates.locality } : {}),
        ...(updates.avatarUrl !== undefined ? { avatarUrl: updates.avatarUrl } : {}),
        ...(updates.language !== undefined ? { language: updates.language } : {}),
        ...(updates.notificationPrefs !== undefined ? { notificationPrefs: updates.notificationPrefs } : {}),
      };
      storageAdapter.set(STORAGE_KEYS.AUTH_SESSION, next);
      return { success: true, user: next };
    }

    const supabase = await getSupabaseClient();
    const { data: authData, error: authErr } = await supabase.auth.getUser();
    if (authErr || !authData?.user) {
      return { success: false, error: 'auth_session_expired_notice' };
    }

    // Only client-editable columns are sent (never phone, email, or role)
    const patch = {};
    if (updates.name !== undefined) patch.full_name = String(updates.name).trim();
    if (updates.locality !== undefined) patch.locality = updates.locality;
    if (updates.avatarUrl !== undefined) patch.avatar_url = updates.avatarUrl;
    if (updates.language !== undefined) patch.language = updates.language;
    if (updates.notificationPrefs !== undefined) patch.notification_prefs = updates.notificationPrefs;

    const { data: row, error } = await supabase
      .from('profiles')
      .update(patch)
      .eq('id', authData.user.id)
      .select(
        'id, full_name, phone, email, locality, avatar_url, language, notification_prefs, role, business_profile_id'
      )
      .single();

    if (error) {
      return { success: false, error: 'auth_authentication_error' };
    }

    const mapped = mapDbProfileToUser(row, authData.user);
    storageAdapter.set(STORAGE_KEYS.AUTH_SESSION, mapped);
    return { success: true, user: mapped };
  },
};

import { readSupabaseConfig } from '../utils/supabaseConfig';

/**
 * The ONLY module that creates the Supabase client.
 * Components and hooks never import this (or @supabase/supabase-js); only the services layer does.
 *
 * - Mock mode (default): the client is never created and the Supabase library is never loaded,
 *   so the demo and tests behave exactly as before.
 * - Real mode: only the URL and the publishable key are used. The service-role key never
 *   belongs here (see utils/supabaseConfig.js, which refuses VITE_ secret variables).
 */

const readEnv = () => {
  try {
    return import.meta.env || {};
  } catch {
    return {};
  }
};

let configCache = null;
let clientPromise = null;

/** Current mode and settings (validated, never contains secrets). */
export function getDataConfig() {
  if (!configCache) configCache = readSupabaseConfig(readEnv());
  return configCache;
}

/** True when the app is set to use the real backend. */
export function isRealMode() {
  return getDataConfig().isReal;
}

/**
 * Returns the shared Supabase client (created once, loaded on first use).
 * Throws if called in mock mode or when real-mode settings are invalid.
 */
export function getSupabaseClient() {
  const config = getDataConfig();
  if (!config.isReal) {
    return Promise.reject(new Error('Supabase client requested while VITE_DATA_MODE is not "real".'));
  }
  if (!config.configured) {
    return Promise.reject(new Error(`Supabase is not configured: ${config.problems.join('; ')}`));
  }
  if (!clientPromise) {
    clientPromise = import('@supabase/supabase-js').then(({ createClient }) =>
      createClient(config.url, config.publishableKey, {
        auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
      })
    );
  }
  return clientPromise;
}

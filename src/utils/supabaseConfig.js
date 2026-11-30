/**
 * Pure helpers for the mock/real data switch and Supabase settings.
 * No browser or Supabase imports here, so they are fully testable in Node.
 *
 * Rules (docs/decisions.md):
 *  - Mock is the default. Real mode must be asked for explicitly (VITE_DATA_MODE=real).
 *  - Only the publishable key may ever reach the browser.
 *  - Problem messages never contain key values.
 */

const SECRET_KEY_PREFIX = 'sb_secret_';
const FORBIDDEN_CLIENT_ENV_PATTERN = /^VITE_.*(SERVICE_ROLE|SECRET)/i;

/** Returns 'real' only for an explicit "real" (any case, trimmed); everything else is 'mock'. */
export function resolveDataMode(raw) {
  return String(raw ?? '').trim().toLowerCase() === 'real' ? 'real' : 'mock';
}

/** Lists VITE_ variables whose names suggest a secret / service-role key (these would ship to the browser). */
export function findForbiddenClientEnvKeys(env = {}) {
  return Object.keys(env || {}).filter((key) => FORBIDDEN_CLIENT_ENV_PATTERN.test(key));
}

function isAllowedUrl(value) {
  try {
    const parsed = new URL(value);
    if (parsed.protocol === 'https:') return true;
    return parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Reads and validates settings from a Vite-style env object.
 * In mock mode nothing is required and the Supabase values are not exposed.
 */
export function readSupabaseConfig(env = {}) {
  const mode = resolveDataMode(env?.VITE_DATA_MODE);
  if (mode === 'mock') {
    return { mode, isReal: false, configured: false, url: '', publishableKey: '', problems: [] };
  }

  const url = String(env?.VITE_SUPABASE_URL ?? '').trim();
  const key = String(env?.VITE_SUPABASE_PUBLISHABLE_KEY ?? '').trim();
  const problems = [];

  if (!url) problems.push('VITE_SUPABASE_URL is missing');
  else if (!isAllowedUrl(url)) problems.push('VITE_SUPABASE_URL must be https (or localhost)');

  if (!key) problems.push('VITE_SUPABASE_PUBLISHABLE_KEY is missing');
  else if (key.startsWith(SECRET_KEY_PREFIX)) {
    problems.push('VITE_SUPABASE_PUBLISHABLE_KEY must be a publishable key, not a secret key');
  }

  for (const forbidden of findForbiddenClientEnvKeys(env)) {
    problems.push(`${forbidden} must not exist: secret keys never go in VITE_ variables`);
  }

  const configured = problems.length === 0;
  return {
    mode,
    isReal: true,
    configured,
    url: configured ? url : '',
    publishableKey: configured ? key : '',
    problems,
  };
}

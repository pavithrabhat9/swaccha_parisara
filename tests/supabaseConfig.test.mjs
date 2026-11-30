import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveDataMode,
  readSupabaseConfig,
  findForbiddenClientEnvKeys,
} from '../src/utils/supabaseConfig.js';

const FAKE_URL = 'https://example-project.supabase.co';
const FAKE_PUBLISHABLE = 'sb_publishable_test_value_only';

test('resolveDataMode defaults to mock and only switches on an explicit "real"', () => {
  assert.equal(resolveDataMode(undefined), 'mock');
  assert.equal(resolveDataMode(null), 'mock');
  assert.equal(resolveDataMode(''), 'mock');
  assert.equal(resolveDataMode('mock'), 'mock');
  assert.equal(resolveDataMode('MOCK'), 'mock');
  assert.equal(resolveDataMode('true'), 'mock');
  assert.equal(resolveDataMode('realish'), 'mock');
  assert.equal(resolveDataMode('real'), 'real');
  assert.equal(resolveDataMode('  REAL '), 'real');
});

test('readSupabaseConfig in mock mode never requires or exposes Supabase settings', () => {
  const config = readSupabaseConfig({});
  assert.equal(config.mode, 'mock');
  assert.equal(config.isReal, false);
  assert.equal(config.configured, false);
  assert.deepEqual(config.problems, []);

  const withKeys = readSupabaseConfig({
    VITE_SUPABASE_URL: FAKE_URL,
    VITE_SUPABASE_PUBLISHABLE_KEY: FAKE_PUBLISHABLE,
  });
  assert.equal(withKeys.mode, 'mock');
  assert.equal(withKeys.isReal, false);
});

test('readSupabaseConfig in real mode needs a valid URL and a publishable key', () => {
  const ok = readSupabaseConfig({
    VITE_DATA_MODE: 'real',
    VITE_SUPABASE_URL: FAKE_URL,
    VITE_SUPABASE_PUBLISHABLE_KEY: FAKE_PUBLISHABLE,
  });
  assert.equal(ok.isReal, true);
  assert.equal(ok.configured, true);
  assert.equal(ok.url, FAKE_URL);
  assert.equal(ok.publishableKey, FAKE_PUBLISHABLE);
  assert.deepEqual(ok.problems, []);

  const missingKey = readSupabaseConfig({ VITE_DATA_MODE: 'real', VITE_SUPABASE_URL: FAKE_URL });
  assert.equal(missingKey.configured, false);
  assert.ok(missingKey.problems.includes('VITE_SUPABASE_PUBLISHABLE_KEY is missing'));

  const missingUrl = readSupabaseConfig({
    VITE_DATA_MODE: 'real',
    VITE_SUPABASE_PUBLISHABLE_KEY: FAKE_PUBLISHABLE,
  });
  assert.equal(missingUrl.configured, false);
  assert.ok(missingUrl.problems.includes('VITE_SUPABASE_URL is missing'));

  const badUrl = readSupabaseConfig({
    VITE_DATA_MODE: 'real',
    VITE_SUPABASE_URL: 'http://not-secure.example.com',
    VITE_SUPABASE_PUBLISHABLE_KEY: FAKE_PUBLISHABLE,
  });
  assert.equal(badUrl.configured, false);
  assert.ok(badUrl.problems.includes('VITE_SUPABASE_URL must be https (or localhost)'));
});

test('readSupabaseConfig rejects secret keys and never echoes key values in problems', () => {
  const secretKey = 'sb_secret_should_never_reach_the_browser';
  const config = readSupabaseConfig({
    VITE_DATA_MODE: 'real',
    VITE_SUPABASE_URL: FAKE_URL,
    VITE_SUPABASE_PUBLISHABLE_KEY: secretKey,
  });
  assert.equal(config.configured, false);
  assert.equal(config.publishableKey, '');
  assert.ok(config.problems.includes('VITE_SUPABASE_PUBLISHABLE_KEY must be a publishable key, not a secret key'));
  assert.ok(!JSON.stringify(config).includes(secretKey));
});

test('findForbiddenClientEnvKeys flags service-role or secret values exposed through VITE_ variables', () => {
  assert.deepEqual(
    findForbiddenClientEnvKeys({
      VITE_SUPABASE_URL: FAKE_URL,
      VITE_SUPABASE_PUBLISHABLE_KEY: FAKE_PUBLISHABLE,
      SUPABASE_SERVICE_ROLE_KEY: 'server-only-not-vite-so-ignored',
    }),
    []
  );
  assert.deepEqual(
    findForbiddenClientEnvKeys({
      VITE_SUPABASE_SERVICE_ROLE_KEY: 'x',
      VITE_SUPABASE_SECRET_KEY: 'y',
      VITE_OTHER: 'ok',
    }).sort(),
    ['VITE_SUPABASE_SECRET_KEY', 'VITE_SUPABASE_SERVICE_ROLE_KEY']
  );

  const config = readSupabaseConfig({
    VITE_DATA_MODE: 'real',
    VITE_SUPABASE_URL: FAKE_URL,
    VITE_SUPABASE_PUBLISHABLE_KEY: FAKE_PUBLISHABLE,
    VITE_SUPABASE_SERVICE_ROLE_KEY: 'oops',
  });
  assert.equal(config.configured, false);
  assert.ok(config.problems.includes('VITE_SUPABASE_SERVICE_ROLE_KEY must not exist: secret keys never go in VITE_ variables'));
});

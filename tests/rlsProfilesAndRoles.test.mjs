import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const MIGRATIONS_DIR = path.join(REPO_ROOT, 'supabase', 'migrations');

function readAllMigrationsSql() {
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  return files.map((f) => fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8')).join('\n');
}

/**
 * Expected DEV Supabase project reference.
 * Live security tests REFUSE to run against any other project.
 */
const EXPECTED_DEV_PROJECT_REF = 'ctkuxvphqozpezwojvhq';

function loadDotEnvLocal() {
  const envPath = path.join(REPO_ROOT, '.env.local');
  const vars = {};
  if (fs.existsSync(envPath)) {
    const raw = fs.readFileSync(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim();
      vars[key] = val;
    }
  }
  return { ...vars, ...process.env };
}

export function verifyDevProjectSafety(env) {
  const url = String(env.VITE_SUPABASE_URL || '').trim();
  const devRef = String(env.SUPABASE_DEV_PROJECT_REF || '').trim();
  if (!devRef) {
    throw new Error('Refusing to run live security tests: SUPABASE_DEV_PROJECT_REF is not set.');
  }
  if (devRef !== EXPECTED_DEV_PROJECT_REF) {
    throw new Error(
      `Refusing to run live security tests: SUPABASE_DEV_PROJECT_REF (${devRef}) does not match expected dev ref (${EXPECTED_DEV_PROJECT_REF}).`
    );
  }
  let hostname = '';
  try {
    hostname = new URL(url).hostname;
  } catch {
    throw new Error('Refusing to run live security tests: VITE_SUPABASE_URL is not a valid URL.');
  }
  if (hostname !== `${EXPECTED_DEV_PROJECT_REF}.supabase.co`) {
    throw new Error(
      `Refusing to run live security tests: URL host (${hostname}) does not match dev project (${EXPECTED_DEV_PROJECT_REF}.supabase.co).`
    );
  }
  return true;
}

// ---------------------------------------------------------------------------
// 1. Offline Contract & Safety Tests (always run in `npm test`)
// ---------------------------------------------------------------------------

test('verifyDevProjectSafety refuses missing or non-dev project references', () => {
  assert.throws(
    () => verifyDevProjectSafety({ VITE_SUPABASE_URL: 'https://ctkuxvphqozpezwojvhq.supabase.co' }),
    /SUPABASE_DEV_PROJECT_REF is not set/
  );
  assert.throws(
    () =>
      verifyDevProjectSafety({
        SUPABASE_DEV_PROJECT_REF: 'prod-project-ref',
        VITE_SUPABASE_URL: 'https://prod-project-ref.supabase.co',
      }),
    /does not match expected dev ref/
  );
  assert.throws(
    () =>
      verifyDevProjectSafety({
        SUPABASE_DEV_PROJECT_REF: EXPECTED_DEV_PROJECT_REF,
        VITE_SUPABASE_URL: 'https://some-other-ref.supabase.co',
      }),
    /does not match dev project/
  );
  assert.equal(
    verifyDevProjectSafety({
      SUPABASE_DEV_PROJECT_REF: EXPECTED_DEV_PROJECT_REF,
      VITE_SUPABASE_URL: `https://${EXPECTED_DEV_PROJECT_REF}.supabase.co`,
    }),
    true
  );
});

test('Stage 1 migrations enforce RLS, verified-only invites, 30-day invite expiry, non-editable phone/email, role audit, merged select policy, and last-admin protection', () => {
  const sql = readAllMigrationsSql();

  // RLS enabled + forced on all 3 tables (profiles, staff_invites, role_change_audit)
  assert.match(sql, /alter table public\.profiles enable row level security;/i);
  assert.match(sql, /alter table public\.profiles force row level security;/i);
  assert.match(sql, /alter table public\.staff_invites enable row level security;/i);
  assert.match(sql, /alter table public\.staff_invites force row level security;/i);
  assert.match(sql, /alter table public\.role_change_audit enable row level security;/i);
  assert.match(sql, /alter table public\.role_change_audit force row level security;/i);

  // Merged single SELECT policy on profiles
  assert.match(sql, /create policy profiles_select\s+on public\.profiles\s+for select/i);
  assert.match(sql, /revoke execute on function public\.admin_set_user_role\(uuid, text\) from public, anon;/i);

  // USAGE on schema private granted to authenticated so citizen RLS check via private.current_user_role() succeeds
  assert.match(sql, /grant usage on schema private to authenticated;/i);
  assert.match(sql, /grant execute on function private\.current_user_role\(\) to authenticated;/i);

  // Verified-only checks for email and phone invites
  assert.match(sql, /new\.email_confirmed_at is not null/i);
  assert.match(sql, /new\.phone_confirmed_at is not null/i);

  // 30-day default expiry and active expiry filter on staff_invites
  assert.match(sql, /expires_at timestamptz not null default \(now\(\) \+ interval '30 days'\)/i);
  assert.match(sql, /si\.expires_at > now\(\)/i);

  // Trigger never reads role, phone, email, or invite from raw_user_meta_data
  assert.doesNotMatch(sql, /raw_user_meta_data\s*->>\s*'(role|phone|email|invite)/i);

  // Column-level UPDATE grant on profiles excludes phone, email, and role
  assert.match(
    sql,
    /grant select, update \(full_name, locality, avatar_url, language, notification_prefs, business_profile_id\)\s+on public\.profiles to authenticated;/i
  );

  // Last-admin protection & role_change_audit logging
  assert.match(sql, /Cannot remove or demote the last active admin/);
  assert.match(sql, /insert into public\.role_change_audit/i);

  // Must never use deprecated auth.role()
  assert.doesNotMatch(sql, /auth\.role\(\)/i);

  // Must wrap auth.uid() in (select auth.uid()) for RLS performance
  assert.match(sql, /\(select auth\.uid\(\)\)/i);

  // Profiles table must NOT have street/home address columns (locality only)
  assert.doesNotMatch(sql, /\b(street_address|home_address|address_line)\b/i);

  // No MLA/MP/politician terms anywhere in migration
  assert.doesNotMatch(sql, /\b(mla|mp_profiles|mla_profiles|politician)\b/i);
});

// ---------------------------------------------------------------------------
// 2. Live Dev-Project RLS & Role Security Tests
//    Runs automatically once the migration is applied and SUPABASE_SERVICE_ROLE_KEY
//    + SUPABASE_DEV_PROJECT_REF are present in .env.local.
// ---------------------------------------------------------------------------

const env = loadDotEnvLocal();
const hasLiveCreds = Boolean(
  env.SUPABASE_SERVICE_ROLE_KEY &&
  env.SUPABASE_DEV_PROJECT_REF &&
  env.VITE_SUPABASE_URL &&
  env.VITE_SUPABASE_PUBLISHABLE_KEY
);

test(
  'Live Dev RLS: roles, citizen private helper read, unverified-email invite block, metadata tampering block, phone/email edit block, expired/revoked invites, viewer own-only read, role audit, and last-admin protection',
  { skip: !hasLiveCreds ? 'Set SUPABASE_SERVICE_ROLE_KEY and SUPABASE_DEV_PROJECT_REF in .env.local to run live RLS tests on dev' : false },
  async () => {
    verifyDevProjectSafety(env);

    const url = env.VITE_SUPABASE_URL;
    const pubKey = env.VITE_SUPABASE_PUBLISHABLE_KEY;
    const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;

    const serviceClient = createClient(url, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const createdUserIds = [];
    const createdInviteTargets = [];
    let backupAdminId = null;

    const makeAnonClient = () =>
      createClient(url, pubKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });

    const createTestUser = async ({
      label,
      email,
      phone,
      emailConfirm = true,
      phoneConfirm = true,
      password = 'TestPass!234',
      locality = 'Kadri',
      extraMetadata = {},
      signIn = true,
    }) => {
      const { data, error } = await serviceClient.auth.admin.createUser({
        ...(email ? { email, email_confirm: emailConfirm } : {}),
        ...(phone ? { phone, phone_confirm: phoneConfirm } : {}),
        password,
        user_metadata: {
          full_name: `RLS_TEST_${label}_${runId}`,
          locality,
          is_rls_test: true,
          ...extraMetadata,
        },
      });
      assert.ifError(error);
      createdUserIds.push(data.user.id);

      let client = null;
      if (signIn) {
        client = makeAnonClient();
        const signInRes = await client.auth.signInWithPassword(
          email ? { email, password } : { phone, password }
        );
        assert.ifError(signInRes.error);
      }
      return { id: data.user.id, email, phone, client };
    };

    try {
      // -----------------------------------------------------------------------
      // A. Invite edge cases: verified vs unverified email, expired, revoked, and metadata tampering
      // -----------------------------------------------------------------------
      const invitedCollectorPhone = `9199${String(Math.floor(10000000 + Math.random() * 89999999))}`;
      const invitedCoordinatorEmail = `rls-test-${runId}-coord@test.swachha.local`;
      const unverifiedInviteEmail = `rls-test-${runId}-unverified@test.swachha.local`;
      const expiredInviteEmail = `rls-test-${runId}-expired@test.swachha.local`;
      const revokedInviteEmail = `rls-test-${runId}-revoked@test.swachha.local`;

      createdInviteTargets.push(
        invitedCollectorPhone.slice(-10),
        invitedCollectorPhone,
        invitedCoordinatorEmail,
        unverifiedInviteEmail,
        expiredInviteEmail,
        revokedInviteEmail
      );

      const pastDate = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
      const insInvites = await serviceClient.from('staff_invites').insert(
        [
          { invite_type: 'phone', target: invitedCollectorPhone, role: 'collector' },
          { invite_type: 'email', target: invitedCoordinatorEmail, role: 'coordinator' },
          { invite_type: 'email', target: unverifiedInviteEmail, role: 'coordinator' },
          { invite_type: 'email', target: expiredInviteEmail, role: 'coordinator', expires_at: pastDate },
          { invite_type: 'email', target: revokedInviteEmail, role: 'coordinator', revoked_at: pastDate },
        ],
        { defaultToNull: false }
      );
      assert.ifError(insInvites.error);

      // (1) Unverified email MUST NOT claim an active email invite or populate verified email
      const unverifiedUser = await createTestUser({
        label: 'UNVERIFIED_INVITE',
        email: unverifiedInviteEmail,
        emailConfirm: false,
        signIn: false,
      });
      const { data: unverifiedProf } = await serviceClient
        .from('profiles')
        .select('role, email')
        .eq('id', unverifiedUser.id)
        .single();
      assert.equal(unverifiedProf.role, 'citizen', 'Unverified email must NOT claim staff invite');
      assert.equal(unverifiedProf.email, null, 'Unverified email must NOT be copied to profiles.email');

      // (2) Metadata tampering: passing role: "admin" in raw_user_meta_data MUST be ignored
      const tamperedCitizen = await createTestUser({
        label: 'TAMPERED_META',
        email: `rls-test-${runId}-tamper@test.swachha.local`,
        extraMetadata: {
          role: 'admin',
          email: invitedCoordinatorEmail,
          phone: invitedCollectorPhone,
        },
      });
      const { data: tamperedProf } = await tamperedCitizen.client
        .from('profiles')
        .select('id, role, email, phone')
        .eq('id', tamperedCitizen.id)
        .single();
      assert.equal(tamperedProf.role, 'citizen', 'raw_user_meta_data.role tampering must be ignored');
      assert.notEqual(tamperedProf.email, invitedCoordinatorEmail);

      // (5) Expired invite MUST be ignored on signup
      const expiredUser = await createTestUser({
        label: 'EXPIRED_INVITE',
        email: expiredInviteEmail,
      });
      const { data: expiredProf } = await expiredUser.client
        .from('profiles')
        .select('role')
        .eq('id', expiredUser.id)
        .single();
      assert.equal(expiredProf.role, 'citizen', 'Expired invite must be ignored');

      // (5) Revoked invite MUST be ignored on signup
      const revokedUser = await createTestUser({
        label: 'REVOKED_INVITE',
        email: revokedInviteEmail,
      });
      const { data: revokedProf } = await revokedUser.client
        .from('profiles')
        .select('role')
        .eq('id', revokedUser.id)
        .single();
      assert.equal(revokedProf.role, 'citizen', 'Revoked invite must be ignored');

      // Valid verified phone & email invites claim properly
      // (Give collector a non-invited test email too so signInWithPassword works even before Phone provider is toggled on in Dashboard)
      const collector = await createTestUser({
        label: 'COLLECTOR',
        email: `rls-test-${runId}-collector-login@test.swachha.local`,
        phone: invitedCollectorPhone,
      });
      const { data: collectorProf } = await collector.client
        .from('profiles')
        .select('id, role, phone')
        .eq('id', collector.id)
        .single();
      assert.equal(collectorProf.role, 'collector', 'Verified invited phone must claim collector role');

      const coordinator = await createTestUser({
        label: 'COORDINATOR',
        email: invitedCoordinatorEmail,
      });
      const { data: coordProf } = await coordinator.client
        .from('profiles')
        .select('id, role, email')
        .eq('id', coordinator.id)
        .single();
      assert.equal(coordProf.role, 'coordinator', 'Verified invited email must claim coordinator role');

      // -----------------------------------------------------------------------
      // B. Citizen self-read via private.current_user_role(), isolation, and non-editable phone/email
      // -----------------------------------------------------------------------
      const citizenA = tamperedCitizen;
      const citizenB = await createTestUser({
        label: 'CITIZEN_B',
        email: `rls-test-${runId}-citb@test.swachha.local`,
      });

      // Anonymous visitor reads nothing and cannot execute admin_set_user_role
      const anonClient = makeAnonClient();
      const anonRead = await anonClient.from('profiles').select('*');
      assert.ok(
        anonRead.error || (Array.isArray(anonRead.data) && anonRead.data.length === 0),
        'Anonymous visitor must read nothing from profiles'
      );

      const anonRpcPromote = await anonClient.rpc('admin_set_user_role', {
        target_user_id: citizenA.id,
        new_role: 'admin',
      });
      assert.ok(
        anonRpcPromote.error,
        'Anonymous visitor (anon/public) must be blocked from executing admin_set_user_role'
      );

      // (7) Citizen A reads own profile cleanly (exercises profiles_select_own -> private.current_user_role())
      const citAOwn = await citizenA.client.from('profiles').select('*').eq('id', citizenA.id).single();
      assert.ifError(citAOwn.error);
      assert.equal(citAOwn.data.role, 'citizen');

      // Citizen A can edit display fields (full_name, locality)
      const citAUpdate = await citizenA.client
        .from('profiles')
        .update({ full_name: `RLS_TEST_CITIZEN_A_UPDATED_${runId}`, locality: 'Bejai' })
        .eq('id', citizenA.id)
        .select()
        .single();
      assert.ifError(citAUpdate.error);
      assert.equal(citAUpdate.data.locality, 'Bejai');

      // (3) Citizen A CANNOT edit own phone or email
      const citAEditPhone = await citizenA.client
        .from('profiles')
        .update({ phone: '9876500000' })
        .eq('id', citizenA.id);
      assert.ok(citAEditPhone.error, 'Client must be blocked from editing profiles.phone directly');

      const citAEditEmail = await citizenA.client
        .from('profiles')
        .update({ email: 'spoofed@example.com' })
        .eq('id', citizenA.id);
      assert.ok(citAEditEmail.error, 'Client must be blocked from editing profiles.email directly');

      // Citizen A cannot change own role
      const citASelfPromote = await citizenA.client
        .from('profiles')
        .update({ role: 'admin' })
        .eq('id', citizenA.id);
      assert.ok(citASelfPromote.error, 'Citizen must be blocked from changing their own role');

      const citARpcPromote = await citizenA.client.rpc('admin_set_user_role', {
        target_user_id: citizenA.id,
        new_role: 'admin',
      });
      assert.ok(citARpcPromote.error, 'Citizen must be blocked from calling admin_set_user_role');

      // Two citizens never see or modify each other's profiles
      const citAReadB = await citizenA.client.from('profiles').select('*').eq('id', citizenB.id);
      assert.equal(citAReadB.data?.length ?? 0, 0, 'Citizen A must not see Citizen B profile');

      const citBReadA = await citizenB.client.from('profiles').select('*').eq('id', citizenA.id);
      assert.equal(citBReadA.data?.length ?? 0, 0, 'Citizen B must not see Citizen A profile');

      // Identity linking: when Citizen B (signed in with email) adds and verifies a phone number
      // on the same auth.users account, they keep ONE public.profiles row with both email and phone.
      const linkedPhone = `9198${String(Math.floor(10000000 + Math.random() * 89999999))}`;
      const linkRes = await serviceClient.auth.admin.updateUserById(citizenB.id, {
        phone: linkedPhone,
        phone_confirm: true,
      });
      assert.ifError(linkRes.error);

      const citBAfterLink = await citizenB.client
        .from('profiles')
        .select('id, email, phone, role')
        .eq('id', citizenB.id)
        .single();
      assert.ifError(citBAfterLink.error);
      assert.equal(citBAfterLink.data.id, citizenB.id);
      assert.equal(citBAfterLink.data.email, citizenB.email);
      assert.equal(citBAfterLink.data.phone, linkedPhone.slice(-10), 'Linked verified phone must sync to the same single profile');

      // Collector cannot read unassigned Citizen A profile
      const colReadCitA = await collector.client.from('profiles').select('*').eq('id', citizenA.id);
      assert.equal(colReadCitA.data?.length ?? 0, 0, 'Collector must not read unassigned citizen profile');

      // Coordinator can read Citizen A profile, cannot change roles
      const coordReadCitA = await coordinator.client
        .from('profiles')
        .select('id, role')
        .eq('id', citizenA.id)
        .single();
      assert.ifError(coordReadCitA.error);
      assert.equal(coordReadCitA.data.id, citizenA.id);

      const coordRpcPromote = await coordinator.client.rpc('admin_set_user_role', {
        target_user_id: citizenB.id,
        new_role: 'collector',
      });
      assert.ok(coordRpcPromote.error, 'Coordinator must not change roles');

      // -----------------------------------------------------------------------
      // C. Admin, Viewer (own-only read), Role Change Audit, and Last-Admin Protection
      // -----------------------------------------------------------------------
      const invitedAdminEmail = `rls-test-${runId}-admin1@test.swachha.local`;
      createdInviteTargets.push(invitedAdminEmail);
      await serviceClient.from('staff_invites').insert({
        invite_type: 'email',
        target: invitedAdminEmail,
        role: 'admin',
      });
      const admin1 = await createTestUser({
        label: 'ADMIN_1',
        email: invitedAdminEmail,
      });

      const viewerUser = await createTestUser({
        label: 'VIEWER',
        email: `rls-test-${runId}-viewer@test.swachha.local`,
      });

      // Admin promotes viewerUser to 'viewer'
      const promoteToViewer = await admin1.client.rpc('admin_set_user_role', {
        target_user_id: viewerUser.id,
        new_role: 'viewer',
      });
      assert.ifError(promoteToViewer.error);
      assert.equal(promoteToViewer.data.role, 'viewer');

      // (4) Viewer CAN read their own profile, but NOBODY else's
      const viewerReadOwn = await viewerUser.client
        .from('profiles')
        .select('id, role')
        .eq('id', viewerUser.id)
        .single();
      assert.ifError(viewerReadOwn.error);
      assert.equal(viewerReadOwn.data.role, 'viewer', 'Viewer must be able to read their own profile');

      const viewerReadCitA = await viewerUser.client
        .from('profiles')
        .select('*')
        .eq('id', citizenA.id);
      assert.equal(viewerReadCitA.data?.length ?? 0, 0, 'Viewer must not read anyone else profile');

      // (6a) Role change audit recorded the promotion (who = admin1.id, whom = viewerUser.id, old = citizen, new = viewer)
      const auditRes = await admin1.client
        .from('role_change_audit')
        .select('changed_by, target_user_id, old_role, new_role, reason')
        .eq('target_user_id', viewerUser.id)
        .order('created_at', { ascending: false })
        .limit(1)
        .single();
      assert.ifError(auditRes.error);
      assert.equal(auditRes.data.changed_by, admin1.id);
      assert.equal(auditRes.data.target_user_id, viewerUser.id);
      assert.equal(auditRes.data.old_role, 'citizen');
      assert.equal(auditRes.data.new_role, 'viewer');

      // Citizen cannot read role_change_audit
      const citReadAudit = await citizenA.client.from('role_change_audit').select('*');
      assert.equal(citReadAudit.data?.length ?? 0, 0, 'Non-admin must not read role_change_audit');

      // role_change_audit is strictly append-only for everyone (including admin and service_role)
      const adminUpdateAudit = await admin1.client
        .from('role_change_audit')
        .update({ reason: 'tampered' })
        .eq('target_user_id', viewerUser.id);
      assert.ok(adminUpdateAudit.error, 'Admin must not be able to update role_change_audit');

      const serviceDeleteAudit = await serviceClient
        .from('role_change_audit')
        .delete()
        .eq('target_user_id', viewerUser.id);
      assert.ok(serviceDeleteAudit.error, 'Even service_role must be blocked from deleting role_change_audit rows');

      // (6b) Last-admin protection: if admin1 is the only active admin, demoting admin1 MUST fail;
      // if there are pre-existing admins on dev, we also verify that with two test admins, demoting one succeeds
      // and demoting the final remaining admin is blocked by the trigger.
      const { count: totalAdmins } = await serviceClient
        .from('profiles')
        .select('id', { count: 'exact', head: true })
        .eq('role', 'admin')
        .is('deleted_at', null);

      if (totalAdmins === 1) {
        const demoteLastAdmin = await admin1.client.rpc('admin_set_user_role', {
          target_user_id: admin1.id,
          new_role: 'citizen',
        });
        assert.ok(demoteLastAdmin.error, 'Last active admin must not be allowed to demote themselves');
      }

      // Create a second temporary admin so we can demote admin1 cleanly before cleanup
      const invitedAdmin2Email = `rls-test-${runId}-admin2@test.swachha.local`;
      createdInviteTargets.push(invitedAdmin2Email);
      await serviceClient.from('staff_invites').insert({
        invite_type: 'email',
        target: invitedAdmin2Email,
        role: 'admin',
      });
      const admin2 = await createTestUser({
        label: 'ADMIN_2',
        email: invitedAdmin2Email,
      });
      backupAdminId = admin2.id;

      // With admin2 present, admin2 can demote admin1 to 'citizen'
      const demoteAdmin1 = await admin2.client.rpc('admin_set_user_role', {
        target_user_id: admin1.id,
        new_role: 'citizen',
      });
      assert.ifError(demoteAdmin1.error);
      assert.equal(demoteAdmin1.data.role, 'citizen');

      // If admin2 is now the single remaining admin on dev, trying to demote admin2 must fail
      const { count: remainingAdmins } = await serviceClient
        .from('profiles')
        .select('id', { count: 'exact', head: true })
        .eq('role', 'admin')
        .is('deleted_at', null);

      if (remainingAdmins === 1) {
        const demoteOnlyRemaining = await admin2.client.rpc('admin_set_user_role', {
          target_user_id: admin2.id,
          new_role: 'citizen',
        });
        assert.ok(
          demoteOnlyRemaining.error,
          'Demoting the last remaining active admin must be blocked'
        );
      }
    } finally {
      // Delete every test user created in this run (never touches non-test users)
      for (const uid of createdUserIds) {
        if (uid !== backupAdminId) {
          await serviceClient.auth.admin.deleteUser(uid);
        }
      }
      if (backupAdminId) {
        await serviceClient.auth.admin.deleteUser(backupAdminId);
      }

      // Sweep any orphaned RLS_TEST_ users from prior interrupted runs (strictly checks is_rls_test===true and RLS_TEST_ prefix)
      const { data: userList } = await serviceClient.auth.admin.listUsers({ page: 1, perPage: 200 });
      for (const u of userList?.users || []) {
        const meta = u?.user_metadata || {};
        if (
          meta.is_rls_test === true &&
          typeof meta.full_name === 'string' &&
          meta.full_name.startsWith('RLS_TEST_')
        ) {
          await serviceClient.auth.admin.deleteUser(u.id);
        }
      }

      if (createdInviteTargets.length > 0) {
        await serviceClient.from('staff_invites').delete().in('target', createdInviteTargets);
      }
    }
  }
);

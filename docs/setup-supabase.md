# Supabase setup (dev)

The app runs in **mock mode by default** (all data on the device). Real mode talks to Supabase.
Use the **dev project only**. Never point these steps at production.

## 1. Keys and settings

1. Copy `.env.example` to `.env.local` (git ignores it).
2. Browser-safe values (these have the `VITE_` prefix):
   - `VITE_SUPABASE_URL`: the dev project URL.
   - `VITE_SUPABASE_PUBLISHABLE_KEY`: the publishable key (`sb_publishable_...`).
   - `VITE_DATA_MODE`: leave empty or `mock` for the demo. Set `real` to use Supabase.
3. Server-only values (**no `VITE_` prefix**, used only by local scripts):
   - `SUPABASE_SERVICE_ROLE_KEY`: the secret key from the dashboard (API Keys). Never commit it, never paste it in chat.
   - `SUPABASE_DEV_PROJECT_REF`: the dev project reference (the part of the URL before `.supabase.co`). Scripts refuse to run on any other project.
   - `SUPABASE_DB_PASSWORD`, `SUPABASE_ACCESS_TOKEN`: used by the CLI to push migrations. Prefer a scoped access token.
4. The app refuses to start real mode if a `VITE_` variable looks like a secret (`SERVICE_ROLE`, `SECRET`) or if the "publishable" key is really a secret key.

## 2. Run the app

```bash
npm install
npm run dev          # mock mode unless VITE_DATA_MODE=real
```

## 3. Migrations (CLI v3)

The CLI is a pinned dev dependency (`supabase@3.4.0`). Run it as `npx supabase ...`.
CLI v3 targets the **local** stack by default and asks before changing a hosted project.
Docker is not installed on this machine, so the local stack is not used here: migrations go to the dev project with `--remote`.

- Create a migration file: `npx supabase migration new <name>` (files live in `supabase/migrations/`).
- Every migration is shown for review **before** it is applied. Schema changes are never made by clicking in the dashboard.
- Apply to dev after approval: `npx supabase db push --remote=<dev-project-ref>` (it asks for confirmation; the answer defaults to No). Always name the dev ref explicitly so a command can never reach another project.
- Check the security advisors afterwards: `npx supabase db advisors --remote=<dev-project-ref>`.
- `supabase/seed.sql` is for local resets only.

## 4. First admin (manual, no email is hardcoded in the repo)

1. Sign up in the dev app with the account that should be the admin (this creates a normal citizen profile).
2. In the dashboard SQL editor of the **dev** project, run (replace the placeholder with that account's email):

   ```sql
   update public.profiles set role = 'admin' where email = '<ADMIN_EMAIL>';
   ```

   The exact statement is finalised with the Stage 1 migrations. Users can never do this for themselves; only an admin can change roles afterwards.

## 5. Manual steps pending for you

- **Email provider (dev):** enable it in Authentication > Sign In / Providers. Needed for the development-only email login.
- **Google login:** create an OAuth client in Google Cloud, then add the client ID and secret under Authentication > Sign In / Providers > Google. Add the redirect URL shown there.
- **Phone login and test numbers:**
  1. Authentication > Sign In / Providers > **Phone**: turn it on.
  2. Supabase requires an SMS provider to be selected even for test numbers (Twilio, MessageBird, Vonage or TextLocal). For test numbers only, try placeholder credentials; if the dashboard rejects them, phone testing waits until a real provider is set up.
  3. In **Test Phone Numbers and OTPs**, add `<number>=<code>` pairs, number with country code and no `+` or spaces (for example `91XXXXXXXXXX=123456`), and set **Test OTPs Valid Until**.
  4. Real OTP codes are 6 digits by default. The current mock screen accepts 4 digits; this is handled when real login is built.
- **Real SMS** (for real users) needs a paid SMS provider and, in India, DLT registration. Not needed for development.
- **Auth rate limits & SMS cost cap:**
  - Set real auth rate limits in the Supabase dashboard under **Authentication > Rate Limits** (OTP requests, token refreshes, sign-in attempts).
  - When an SMS provider is added, configure an **SMS spending cap / budget alert** inside the SMS provider account so unexpected traffic can never run up costs.
- **Vercel deployment mode:**
  - Do **not** set `VITE_DATA_MODE=real` on Vercel yet. Leave `VITE_DATA_MODE` unset (or `mock`) on Vercel so the public demo continues to run in mock mode until the remaining stages and production setup are complete.

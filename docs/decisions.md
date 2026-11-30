# Swachha Parisara — Product, Data & Technical Decisions

## Weight & Points
- Collector's weight is the source of truth for points.
- AI is only used to suggest the plastic type when scanning; everything else is decided after collection.
- Collector enters weight per plastic type (quick entry). If there is only one type, it defaults to that.
- Points start at 10 per kg, stored as a setting per plastic type (not hardcoded), and can be changed later by an admin.
- Points round down to a whole number.
- Each points ledger entry stores the rate used. The ledger only adds entries; the user's balance is the sum.
- Points are credited only on the server after the collector's weigh-in, never from the app.

## Home & Business Pickups
- Home pickup is on request, from the next day onward.
- Minimum weight for home pickup is 1 kg. If the collector finds under 1 kg, they still collect it and flag it.
- Cancel is not possible within 3 hours before the pickup window starts.
- Business or organization pickups can be on chosen days or recurring. Skip or cancel cut-off is 24 hours. (Assumed defaults, to be confirmed with the partner.)

## Plastic Waste Reports
- Reports are anonymous, require a photo and a live location inside Dakshina Kannada, and appear on the public map only after admin review.
- The reporter keeps a reference ID and sees "Under review".
- Rate limits: 5 per hour and 15 per day per device; the network address is only a warning signal; the same photo twice is rejected; admin can block a device.
- Same-spot radius is 30 m (an admin setting).
- Poor GPS accuracy (worse than about 50 m) asks the user to adjust the pin.
- A new report at a spot already cleared is flagged as a repeat spot.

## Roles, Auth & Privacy
- Roles: citizen (a business is a citizen account with a business profile), collector, coordinator, admin, and an optional read-only viewer.
- Collectors log in with phone OTP and are invited by admin.
- Staff log in with Google from invited emails only.
- The first admin is created manually.
- Admin and collectors can see user details; collectors can see details only for pickups assigned to them.
- Delete account removes personal data. Anonymous reports, and weights and points entries without any name, stay for NGO records.
- Guests can use all tabs except Profile; signup is asked at the final Confirm step of a pickup.

## Content
- Learn content stays in files for now.

## Technical Rules for Database Work
- Mock and real data are switchable by a setting, so the demo and tests keep working.
- Every table has row-level security from the start, and the rules are tested.
- Schema changes live in the repo as versioned migration files, not dashboard clicks. Add a seed script.
- Store time in UTC, show India time.
- Use unique keys on submits so retries never create duplicates.
- The service-role key is never in the frontend, and no secrets are committed.
- Supabase region: Mumbai. Environments: dev first, then production.

## Conflicts (Current Repo vs. Decisions Above)
- **Fixed bag-tier points instead of 10 pts/kg per-plastic-type ledger:** `src/data/mockPickups.js` (`QUANTITY_TIERS` and `buildSeedPickups`) and `src/services/pickupApi.js` use fixed bag-tier points (`50`, `120`, `250`) and arbitrary seed point totals instead of an append-only ledger at `10 points per kg` per plastic type storing the rate used.
- **Client-side points credit:** `src/services/pickupApi.js` (`advancePickupStatus`) calculates and saves `pointsEarned` on the client in browser storage, whereas points must be credited only on the server after collector weigh-in.
- **Same-day pickup date on request:** `src/hooks/usePickups.js` (`requestPickup`) stamps new requests with today's IST date (`getTodayIst()`) instead of allowing requests from the next day onward.
- **No 3-hour home pickup cancel cut-off:** `src/services/pickupApi.js` (`cancelPickup`) cancels immediately without checking whether the pickup window starts within 3 hours.
- **No 24-hour business pickup skip/cancel cut-off:** `src/hooks/useBusinessSubscription.js` and `src/services/businessApi.js` allow skipping or pausing immediately without a 24-hour cut-off check.
- **Guest pickup confirm step does not prompt for signup:** `src/pages/PickupPage.jsx` currently allows a guest to submit the pickup request form without asking for signup at the final Confirm step.
- **Reports appear on the map immediately without admin review or guards:** `src/hooks/useReports.js` (`addReport`) and `src/pages/ReportPage.jsx` publish new reports straight to the map with status `'Reported'` instead of holding them as `"Under review"` with a reference ID until admin approval, and do not enforce the Dakshina Kannada boundary check, 5/hour and 15/day device limits, duplicate-photo rejection, 30 m same-spot radius / repeat-spot flag, or the ~50 m GPS accuracy pin-adjustment prompt.
- **Delete account wipes local records instead of anonymizing ledger/reports:** `src/pages/ProfilePage.jsx` (`DeleteAccountView`) clears all local user data (`storageAdapter.clearCurrentUserData()`) rather than removing personal data while retaining anonymous reports and de-identified weight/points entries for NGO records.
- **Citizen phone login changed from OTP to password in mock UI:** `src/components/auth/LoginFlow.jsx` currently uses phone/email + password and Google sign-in for citizens, and does not yet include the collector phone-OTP or invited-staff Google flows.

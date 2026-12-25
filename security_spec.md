# Firestore Security Specification — AMAN LIVE YOUTUBE

## 1. Data Invariants
1. Only verified Google accounts with email `kangbas9411@gmail.com` or `tomyabdy@gmail.com` (`request.auth.token.email_verified == true`) hold admin privileges (`isAdmin()`).
2. Regular users (`users/{userId}`) can only create their own document with `subscriptionStatus == 'trial'`, `trialSecondsUsed == 0`, `trialExhausted == false`, and `subscriptionExpiresAt == 0`.
3. Non-admin users can NEVER decrease `trialSecondsUsed`, NEVER revert `trialExhausted` from `true` back to `false`, NEVER set `subscriptionStatus` to `'active'`, and NEVER modify `subscriptionExpiresAt`.
4. Only admins can modify `/appConfig/settings`, list all `/users`, approve/reject `/paymentRequests`, or grant `subscriptionStatus == 'active'` and extend `subscriptionExpiresAt`.
5. Payment requests (`paymentRequests/{requestId}`) must match the caller's `request.auth.uid`, start with `status == 'pending'`, and cannot be self-approved by the requester.
6. Active live session metadata (`liveSessions/{userId}`) NEVER contains `streamKey` (Stream Keys are stored only in AES-256-GCM encrypted backend storage), is strictly owner-only (`get`, `create`, `update`, `delete` allowed ONLY for `isVerifiedEmail() && isOwner(userId)`), `allow list: if false`, and deleted immediately when STOP is pressed.

## 2. Adversarial Payloads ("Dirty Dozen")
1. Non-admin creates `/users/{uid}` with `subscriptionStatus: "active"` -> DENIED.
2. Non-admin updates `/users/{uid}` to reset `trialSecondsUsed: 0` or `trialExhausted: false` -> DENIED.
3. Non-admin updates `/users/{uid}` to set `subscriptionExpiresAt: 9999999999999` -> DENIED.
4. Non-admin updates `/users/{uid}` with shadow field `isAdmin: true` -> DENIED (`hasOnly` check).
5. Unverified email matching admin address (`email_verified: false`) tries admin write -> DENIED.
6. Non-admin attempts `list` on `/users` to scrape customer emails -> DENIED.
7. Non-admin attempts `get` on another user's `/users/{otherUid}` -> DENIED.
8. Non-admin tries to update `/appConfig/settings` to lower `monthlyPriceIdr` to `1` -> DENIED.
9. User creates `paymentRequests/{id}` with `status: "approved"` -> DENIED.
10. User updates own `paymentRequests/{id}` to `status: "approved"` -> DENIED.
11. User reads another user's `paymentRequests/{id}` -> DENIED.
12. Attacker or admin attempts `get`/`list` on `/liveSessions/{otherUid}` or attempts to write a shadow `streamKey` field into `/liveSessions/{uid}` -> DENIED.

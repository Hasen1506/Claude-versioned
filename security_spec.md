# SAPINAXIS 67 — Firestore Security Specification (Phase 0 TDD)

## 1. Data Invariants
1. **Default Deny:** Every path not explicitly matched is denied for all reads and writes.
2. **PII Isolation:** `/users/{userId}` holds user email and displayName; `get` is strictly restricted to `request.auth.uid == userId`, and `list` is permanently denied (`if false`).
3. **Verified Identity:** Every write operation requires `request.auth != null && request.auth.token.get('email_verified', false) == true`. The one exception is `/server/*`, open to the server's own user alone: a user made in the Firebase console is never marked verified and this address has no mailbox to prove, so the rule asks for its exact address and password sign-in. Make that user before publishing the rules (`docs/AI_STUDIO.md`, step 1); an address can be held once, so nobody can sign up as it afterwards.
4. **Master Gate & Ownership:** Every `/users/{userId}/companies/{companyId}` document MUST have `ownerId == request.auth.uid && ownerId == userId` and its parent user profile document MUST exist on create.
5. **Path Variable Hardening:** All single-document operations (`get`, `create`, `update`, `delete`) validate `isValidId(userId)` and `isValidId(companyId)` (`<= 128` chars, `^[a-zA-Z0-9_-]+$`).
6. **Anti-Update-Gap & Immutability:** `isValidUserProfile` and `isValidCloudCompany` run on both `create` and `update`; `uid`, `ownerId`, `id`, and `createdAt` are immutable after creation; `createdAt` and `updatedAt` MUST equal `request.time`; `dataset` allows only known top-level `Dataset` keys with bounded `settings`/`locations`/`products` matching `locationsCount` and `productsCount`; `delete` on companies requires `resource != null`.
7. **Secure List Queries:** `allow list` on `/users/{userId}/companies/{companyId}` explicitly enforces `isValidId(userId) && isOwner(userId) && resource.data.ownerId == request.auth.uid && request.query.limit is int && request.query.limit >= 1 && request.query.limit <= 501`.
8. **The server's own data:** `/server/*` (accounts, shared companies) is open only to the server's own e-mail and password user (see `docs/AI_STUDIO.md`).

These are checked by `tests/store/rules.test.ts` against the Firestore emulator (`npm run test:store`).

## 2. The "Dirty Dozen" Adversarial Payloads (All MUST fail with PERMISSION_DENIED)
1. **Unauthenticated read of user profile:** `GET /users/uid_alice` with `auth = null`.
2. **Cross-user PII read:** `GET /users/uid_alice` signed in as `uid_bob`.
3. **Collection scraping on users:** `LIST /users` signed in as `uid_alice`.
4. **Unverified email write:** `CREATE /users/uid_alice` with `auth.token.email_verified = false`.
5. **Identity spoofing on create:** `CREATE /users/uid_alice` with `uid: "uid_bob"`.
6. **Shadow field injection on user create:** `CREATE /users/uid_alice` with extra ghost field `isAdmin: true`.
7. **Invalid theme enum / value poisoning:** `UPDATE /users/uid_alice` with `theme: "hacked_theme"`.
8. **Client-forged timestamp:** `CREATE /users/uid_alice/companies/co_1` with client-supplied `createdAt != request.time`.
9. **ID poisoning (path traversal / huge ID):** `CREATE /users/uid_alice/companies/bad$id!!` failing `isValidId`.
10. **Cross-tenant company write:** `CREATE /users/uid_alice/companies/co_1` signed in as `uid_bob` with `ownerId: "uid_bob"`.
11. **Immutable ownerId hijack on update:** `UPDATE /users/uid_alice/companies/co_1` changing `ownerId` or `createdAt`.
12. **Shadow field on company update:** `UPDATE /users/uid_alice/companies/co_1` adding `role: "superadmin"` outside `affectedKeys().hasOnly(...)`.

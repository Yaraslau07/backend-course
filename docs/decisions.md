# Decisions

Short records of *why*. Add new entries at the bottom; don't rewrite old ones, add a superseding entry instead.

## D1: Stay on Fastify (2026-11-12)
The course boilerplate is Fastify and its README asks to keep it. Express-only packages from `touch-grass-back` are replaced: `helmet` becomes `@fastify/helmet`, `cookie-parser` becomes `@fastify/cookie`, and multer will become `@fastify/multipart`. Swagger UI on Fastify needs `@fastify/static`.

## D2: npm, Node 22 (2026-11-12)
The boilerplate ships `package-lock.json`, so CI, the Dockerfile and the hooks are npm-based. Node 22 LTS is pinned in `.nvmrc`, the Dockerfile and CI. `engines` says `>=22` so newer local Nodes still work.

## D3: TypeORM 0.3 with explicit transactions; `typeorm-transactional` removed (2026-11-12)
The spec depends on strict lock order (policy state → user → challenge → job), `SELECT … FOR UPDATE` and savepoints (email-change conflict). An ambient `@Transactional()` hides where a transaction starts and which locks it holds, so every transaction is written as `dataSource.transaction(async (manager) => …)`. That's easy to review and to explain.

## D4: One `validate()` for config, all keys defined up front (2026-11-12)
`validate()` (Joi schema plus cross-field rules) is the only way config enters the app. `main.ts` also calls it, because the Fastify adapter needs `TRUST_PROXY` before Nest exists. Every secret the spec mentions is required from Phase 0, so later phases never touch config plumbing, `.env.example` or CI env.
- Keys are base64url and must decode to ≥ 32 bytes. Length is measured on bytes, not characters.
- All keys must be different (compared by decoded bytes). Errors name the variables, never the values.
- The app never generates keys itself (the spec forbids per-launch random keys). `npm run keys:generate` prints a block to paste.

## D5: `COOKIE_SECURE=false` only outside production (2026-11-12)
Some HTTP clients don't send `Secure` cookies back over `http://localhost`. Validation rejects `COOKIE_SECURE=false` when `NODE_ENV=production`, which keeps the spec's "no exception for production" rule.

## D6: Liveness public, readiness internal by IP (2026-11-12)
`/health/live` touches no dependency, so a DB outage never restarts the container, and it's what the Docker HEALTHCHECK uses. `/health/ready` aggregates registered checks (`ReadinessRegistry`). It answers only to `READINESS_ALLOWED_IPS` (default loopback) and gives `404` to everyone else, so it looks like it doesn't exist. A separate internal port would be stronger but needs a second HTTP server; revisit if the app sits behind a real load balancer.

## D7: No response compression (2026-11-12)
`@fastify/compress` was removed. Responses are small JSON, and compressing responses that mix secrets with attacker-influenced content invites BREACH-style attacks.

## D8: nestjs-pino with path-only request logging (2026-11-12)
JSON logs carry a request id from Fastify's `genReqId`. An incoming `X-Request-Id` is reused only if it's a UUID; the id is echoed back in the response. Requests log only `method` and `path` (the query string is dropped: it can hold `q` and cursors). Cookie, authorization and set-cookie headers are redacted as a safety net.

## D9: Mail via SMTP (nodemailer) with Mailpit locally (2026-11-12)
The spec says SMTP. Mailpit in docker-compose catches all mail and exposes an API that e2e tests can read OTPs from. SMTP env vars exist from Phase 0; the MailService lands in Phase 1.

## D10: E2E against docker-compose Postgres, `.env.test` committed (2026-11-12)
A separate `app_test` database is created by `docker/postgres/init.sql`. `.env.test` holds **test-only** keys and is committed so `npm run test:e2e` works after cloning. CI overrides only the DB host and port.

## D11: Throttler wiring deferred (2026-11-12)
The boilerplate's single global limit (10 requests per 10 s) doesn't match the spec, which needs per-route, per-IP, per-email+IP and per-user limits. `@nestjs/throttler` stays installed, and the limits arrive with the routes that need them (Phase 1).

## D12: Timestamps are `timestamptz(3)`, written by the database (2026-11-16)
Postgres keeps microseconds, a JS `Date` keeps milliseconds. With the default precision, a `created_at` read into the app and sent back in a keyset cursor (specs 1.7, 2.3) would no longer equal the stored value, and rows could be skipped or repeated at a page boundary. Storing milliseconds makes the round trip exact. Every timestamp defaults to `now()`, so the clock is always the database's (spec 1.7). `updated_at` is set explicitly in each write instead of through `@UpdateDateColumn` or a trigger, because a no-op PATCH must not change it (spec 1.5).

## D13: Four challenge tables, one shared column set (2026-11-16)
Registration, login, email change and deletion each get their own table, built from one abstract `ChallengeBase`. The specs name them separately, each has its own HMAC key, and "one outstanding challenge per user" is per scenario, which a partial unique index on `(user_id) WHERE consumed_at IS NULL` gives directly. A single table with a `scenario` column would need that column in every index and query, and the email-change target address would be a nullable column used by one scenario.

## D14: The database enforces the rules a race could break (2026-11-16)
Service code checks first, but two concurrent requests can both pass a check. So the rules the specs call out are also constraints: unique email, the deleted-state CHECK, one outstanding challenge, one deletion job per user, unique tombstone, one grant per role and permission. `grant_actions` repeats `permission_id` so two composite foreign keys can guarantee that a listed action belongs to the grant's own permission, and that an action some grant lists can't be removed (the `409` in spec 1.1). Every constraint has an explicit name, so the error filter can turn a violation into the right status without parsing messages.

## D15: Ids are random UUIDs from `gen_random_uuid()`; a deletion job's id is the client's key (2026-11-16)
`gen_random_uuid()` is built into Postgres 13+, so no extension is needed (`uuidExtension: 'pgcrypto'`, `installExtensions: false`). Random (v4) rather than time-ordered ids, because ids appear in URLs and shouldn't reveal creation order or be guessable. `deletion_jobs.id` is `text` holding the 32 lowercase hex characters of `Idempotency-Key` exactly as sent (spec 1.6): the key is the receipt, and storing it as `uuid` would hand it back with dashes.

## D16: Entity files are excluded from unit coverage (2026-11-16)
An entity is a declaration, and its decorators' arrow functions (`() => 'now()'`) count as uncovered functions unless a unit test imports the file, which would test nothing. Unit tests have no database in CI. The schema is tested where it can fail: `test/schema.e2e-spec.ts` runs every constraint against real Postgres, and `npm run migration:check` fails CI when entities and migrations drift apart.

## D17: `npm run test:e2e` migrates the test database itself (2026-11-16)
Jest's `globalSetup` applies pending migrations to `app_test` before any suite, so e2e works on a fresh clone and after pulling a new migration. CI still runs `migration:run` explicitly first, because it also needs the drift check and the revert/re-apply check to run against a migrated database.

## D18: One error filter, fixed messages, codes that fix the status (2026-11-16)
Every error leaves through `AllExceptionsFilter` as `{ statusCode, code, message, requestId }`. The message is the catalogue text for the code, never the exception's own: Nest's not-found message repeats the path and query, class-validator messages can include the submitted value, and Postgres quotes the offending input. Application code throws `AppException(code, extras)`, and the code decides the status, so `permission_denied` can never come back as a 400. Extras are a closed type (`ErrorExtras`), so nothing unplanned reaches a body. Validation errors list field paths and rule names (`{ field: 'email', rules: ['isEmail'] }`): enough to fix the request, nothing echoed.

## D19: Errors are logged by type, code and stack frames, never by message (2026-11-16)
The filter logs 5xx at `error` and an unhandled unique violation at `warn` (4xx are already in pino-http's request line). A log entry carries `requestId`, `statusCode`, `errorCode`, `errorType`, the SQLSTATE (`dbCode`), the constraint name, and the stack with its first line (the message) removed. Error messages and TypeORM's `parameters` are never logged, since both can hold user input. The field is `errorCode`, not `code`, because the logger redacts `*.code` (an OTP elsewhere). Debugging an unexpected error means reproducing it, which is the price of never logging a value.

## D20: Database trouble is a 503, a unique violation a 409 (2026-11-16)
Specs 1.2–1.7 all say "database unavailable → 503", and spec 1.7 says a statement over its 2 s timeout is a 503 too. `classifyDbError()` maps connection errors (SQLSTATE class 08, socket errors, pg-pool's connect timeout), resource and shutdown states (53, 57P0x), statement timeouts (57014) and serialization failures or deadlocks (40001, 40P01) to `503 service_unavailable`; in each case the transaction was rolled back and a retry may succeed. A unique violation that no feature caught becomes `409 conflict`, so a race never turns into a 500. Features still catch it themselves when the spec names a specific outcome.

## D21: Our own JSON body parser (2026-11-16)
Nest wraps any Fastify error that has a `statusCode` into an anonymous `HttpException`, so a malformed JSON body would arrive at the filter as a bare 400 with Fastify's message. `configureApp()` registers Fastify's own JSON parser (prototype-poisoning protection on) through `app.useBodyParser()`, but fails with `AppException('invalid_json')`. Registering it there also keeps Nest from installing its default parser at `init()`. The body limit stays 1 MiB.

## D22: E2E tests capture logs and check them for leaks (2026-11-16)
`LogCapture` (`test/utils/log-capture.ts`) replaces the log destination through the `LOG_SINK` provider and records every line at `debug`. `expectNoLeaks(config, values)` fails if any config secret, or any value the test sent (email, password, code, body), appears anywhere in the logs, and its failure message doesn't print the secret. nestjs-pino keeps one root logger per process, so a file creates its capturing app once, in `beforeAll`. Test-only routes live in `test/utils/*-probe.module.ts` and are passed to `createTestApp({ imports })`, so production code has no test hooks.

## D23: Four kinds of route declaration, resolved once per handler (2026-11-16)
Spec 1.3 names three: public, one `permission@action` pair, and a receipt (optionally with one pair). Readiness is a fourth case the spec describes separately ("only internal infrastructure"), so it gets `@Internal()`: the guard lets it through and the handler applies its IP gate. Treating it as `@Public()` would be wrong on paper, and leaving it undeclared would fail the scan. Decorators append to a list instead of overwriting, so `@Public()` plus `@RequirePermission()` is visible as a conflict rather than one silently winning. Names are normalized and checked with the RBAC pattern, so a typo in a permission name fails at startup, not at the first request.

## D24: Misdeclared routes fail twice: readiness and the request (2026-11-16)
The startup scan (`RouteDeclarationScanner`) logs every invalid route and keeps the `route_declarations` readiness check down, so an orchestrator never sends traffic to such a build. The guard independently answers `503 authorization_unavailable` without running the handler, for the case where traffic arrives anyway (spec 1.3: "if the request does reach the process"). The scan is static: declarations can't change at runtime, so it runs once.

## D25: Protected routes fail closed until the chain exists (2026-11-16)
Until C11 wires access → active user → CSRF → RBAC, the guard answers every protected route (and a receipt route called without its header) with `503 authorization_unavailable` and logs `category: authorization_chain`. A feature built before C11 can't accidentally be reachable without a permission check. The alternative, letting them through with a TODO, is exactly the bug the spec's "fails closed" rule exists to prevent.

## D26: A receipt-only route without its header is a 401 (2026-11-16)
The spec defines a receipt route without the header only when it also has a pair ("the request follows the usual chain"). With no pair there is no other way to identify the caller, which is what `401 invalid_session` means. The one receipt route in the specs (`GET /users/{id}/deletion-status`) has a pair, so this only decides what a future misuse looks like.

## D27: CSRF by Origin and a custom header, with no token (2026-11-16)
Specs 1.2 and 1.3 define the check: a write from another origin needs that exact origin in `CORS_ORIGINS` and `X-CSRF-Protection: 1`, even when the origins are same-site. The header works because a browser can't add a custom header to a cross-origin request without a CORS preflight, which only listed origins pass. With `SameSite=Strict` cookies on top, no CSRF token is needed. How the edge cases are decided:
- **Same-origin:** an `Origin` equal to the API's own (from `PUBLIC_API_BASE_URL`) passes without the header, which is the default deployment in the spec.
- **No `Origin`:** the request comes from an HTTP client or curl, so it passes. Browsers send `Origin` on every cross-origin write. The exception is a browser that marks the request `Sec-Fetch-Site: cross-site` or `same-site` without an origin; it is refused.
- **Exact match only:** `null`, a value with a path, a trailing dot or a second `Origin` header is refused. Matching is on the exact canonical origin a browser sends, never on a parsed or relaxed form.
- **Logs:** a rejection logs `reason` and the handler, never the origin, because the origin is attacker-chosen text.

## D28: Where CSRF runs in the chain (2026-11-16)
Public and internal writes (login, registration, refresh, logout) are checked in the route guard, since they have no session step. A receipt route with its header is checked there too. Protected routes are checked **after** the session and active-user steps, which spec 1.3 orders as access → user → CSRF → RBAC: an unauthenticated cross-origin write is a `401`, not a `403`. That position is wired in C11, so today a protected write is still the fail-closed `503`.

## D29: Rate limits are our own sliding windows in Postgres; `@nestjs/throttler` removed (2026-11-16, supersedes D11)
The specs state limits as "no more than N per window" (30 logins per IP per minute, 5 failed checks per email and IP in 15 minutes, …). They also assume several instances (RBAC version checks on every request, DB-leased jobs, local file storage only for a single dev instance) and name no shared store other than Postgres. So the counters live in Postgres (table `rate_limits`), shared by all instances and kept across restarts.
- **Exact sliding window.** Each row holds the timestamps of the allowed hits still inside the window. A fixed window would let 2N requests through around a boundary, which breaks "no more than N per minute".
- **One statement per check.** Pruning, the limit check and the append happen in one `INSERT … ON CONFLICT DO UPDATE`, so the row lock serializes concurrent requests and exactly N get through (tested with 50 at once).
- **Refused requests aren't counted**, so a client that backs off gets its budget back on schedule.
- **Why not `@nestjs/throttler`:** its named throttlers apply to every route unless skipped, and its guard runs outside our route guard. It also can't express "count only failures" or "count emails sent". The parts we would keep (a storage interface) are less code to write than to adapt.

## D30: Registration resend shares the registration threshold (2026-11-16)
Spec 1.0 asks for a rate limit on "registration and resending" but gives one configured number (`REGISTRATION_RATE_LIMIT_PER_HOUR`). Both use it, in separate buckets (`registration_ip`, `registration_resend_ip`), so resending doesn't eat the registration budget. The per-challenge 60 s cooldown still applies on top.

## D31: Counter keys are HMACs, under their own key (2026-11-16)
A key like `email + IP` would put PII in a table, and a plain SHA-256 of an IPv4 address can be reversed by trying all 2³² of them. So the stored key is `HMAC-SHA256(RATE_LIMIT_KEY_HMAC_KEY, policy + parts)`. The key is new and separate: `LOG_PSEUDONYM_HMAC_KEY` is documented as used for nothing else, and the specs require every key to be distinct.

## D32: How the different kinds of limit are applied (2026-11-16)
All policies are in one table (`RATE_LIMIT_POLICIES`, each citing its spec section), so no feature invents a number.
- **IP-keyed policies** are declared on routes (`@RateLimit('login_ip')`) and checked by the route guard after CSRF. A refused cross-origin write therefore doesn't use up the real client's budget. The IP is `request.ip`, which follows `TRUST_PROXY`.
- **User-keyed policies** need a signed-in user, so they are only valid on `@RequirePermission` routes. Elsewhere the route is invalid (`user_limit_without_session`). The guard applies them in the protected chain from C11.
- **Custom policies** are applied in code where only the handler knows the key or the moment:
  - login failures per email and IP: `peek()` before the password check, `record()` on failure;
  - emails sent per user: `consume()` before sending;
  - own vs. someone else's profile: decided after comparing ids.

  `peek()`/`record()` can let a few extra failures through when several arrive at the same instant. That is accepted, because the alternative (reserving a slot before checking the password) would count successes too.

## D33: Mail is sent inside the request, with a hard 2 s limit (2026-11-16)
Every challenge flow commits first, then sends, and must answer `503` with the challenge kept when SMTP fails (specs 1.0, 1.2, 1.5, 1.6). So the send happens inside the request, and it has to fail fast. `MailService` bounds the whole send to `MAIL_TIMEOUT_MS` (2 s): nodemailer's own connection, greeting and socket timeouts, plus an outer timer for anything they don't cover. A failure throws `MailUnavailableError`, an `AppException('service_unavailable')`, so an uncaught one is already a correct 503. Flows catch it to add `confirmationRequired`, `method`, the challenge id and `retryAfterSeconds`. If the outer timer fires while the server is still accepting, the mail may arrive after we answered 503. That is harmless: the challenge was kept, and resend replaces the secret.

## D34: What mail code may log, and how the transport is locked down (2026-11-16)
A mail log line carries the template name (`login_otp`, …), the outcome, a failure category (our `timeout`, or the transport's code such as `ECONNECTION` or `EAUTH`) and the duration. Never the recipient, subject, body or transport message: SMTP errors quote addresses and server responses (`550 <user@…> unknown`). nodemailer's own logger is off, and file and URL access are disabled, since messages only come from our templates. In production STARTTLS is required unless `SMTP_SECURE` is on, so a code never crosses the network in clear text. Readiness has an `smtp` check (`verify()`), so a misconfigured server is visible before the first registration fails.

## D35: Magic links point at frontend pages, with the token in the fragment (2026-11-16)
A link is `FRONTEND_URL + <path> + #token=<token>`, with one path per scenario (`/auth/register/confirm`, `/auth/login/confirm`, `/account/email/confirm`, `/account/deletion/confirm`). The fragment is never sent to any server, so the token can't land in access logs, proxies or a `Referer` header. Opening the page changes nothing; it POSTs the token to the API (specs 1.0, 1.2). There is no frontend in this project, so the paths are the contract a frontend would implement. In an HTTP client you copy the token from the mail in Mailpit.

## D36: nodemailer 10.3.1, pinned (2026-11-16)
The latest release (10.6.0) was a day old when this was written. 10.3.1 is the newest one that had been out for two weeks, a buffer against a compromised or broken release. It ships its own types, so there is no `@types/nodemailer`. Upgrade deliberately, not through a caret range.

## D37: Phase 1b review fixes (2026-11-16, amends D18, D21, D24, D32, D34)
From the `/code-review` of C2–C6:
- **Failure-only limits reserve, then release** (amends D32). `peek()` then `record()` let 50 concurrent wrong passwords all reach the password check. Now `consume()` takes a slot atomically *before* the check, and `release()` gives it back on success. At most 5 checks per email and IP can be in flight or failed within 15 minutes; `record()` is gone.
- **SMTP is a non-critical readiness check** (amends D34). An SMTP outage marked every instance not ready, which would take logins, profiles and lists down with mail. Readiness checks can now be registered with `critical: false`: they are reported but don't change `status`. Only the challenge flows need SMTP, and they answer 503 themselves. The check result is also cached for 30 s, so probes don't open an SMTP connection each time.
- **A code always means one status** (amends D18). An HttpException with an unmapped 4xx used to keep its status but be called `bad_request`. Now 405, 408 and 422 have their own codes, and any other 4xx becomes a plain `400 bad_request`.
- **Form-encoded bodies are refused** (amends D21). Registering our JSON parser also stops Nest from installing its `application/x-www-form-urlencoded` parser, so such bodies get `415`. That is intended: this is a JSON API, and HTML forms are the classic CSRF vector.
- **The route scan follows inheritance** (amends D24). A handler inherited from a base controller is now scanned too, so it can't take traffic undeclared.
- **Counter rows:** `expires_at` is now always the newest stored hit plus the window (a refusal no longer pushes it), and `consume()` evaluates the live hits once.
- **Still open, by design:** IP- and user-keyed limits on protected routes are enforced only once the chain exists (C11); until then those routes refuse every request.

## D38: One challenge engine; refusals are returned, not thrown (2026-11-16)
`ChallengeEngine` (`src/modules/challenges/`) implements issue, resend, confirm and claim once, for all four scenarios. A scenario is only configuration: table, HMAC key, the response's id name (`attemptId` or `challengeId`), and whether the magic-link token carries the id.
- **Refusals are returned.** State-changing calls return an `Outcome` (`{ ok: true, value }` or `{ ok: false, error }`) instead of throwing. A wrong OTP must commit its counted attempt, and the 5th wrong one must commit the exhaustion, *and* answer 400. A thrown error would roll both back. The flow commits, then throws `outcome.error`, an `AppException` carrying the spec's code and a `reason` for logs and flow-specific answers.
- **The flow owns the transaction and the user lock.** `findUserId()` reads a challenge's owner without a lock. The flow then locks the user, and the engine locks the challenge (`FOR UPDATE`), giving the documented order user → challenge. Without the user lock, the partial unique index still refuses a second outstanding challenge (tested).
- **Confirm checks in the spec's order:** found and owned, then not consumed, then the right method, then not expired (no attempt counted), then the user still eligible, then the HMAC in constant time. On success nothing is consumed: the flow acts, then calls `claim()` with its own reason (`confirmed`, `email_conflict`, `job_exists`). `claim()` is the conditional `UPDATE … WHERE consumed_at IS NULL` (claim-then-act), so a challenge can be used once even if a lock were missed.
- **Time is the database's.** TTL and cooldown use `now() - last_sent_at` in SQL, so instances with skewed clocks agree.
- **Secrets:** OTPs come from `randomInt` (uniform 000000–999999); magic secrets are 32 random bytes. Both are stored only as `HMAC-SHA256(scenario key, "email-challenge:v1" ‖ scenario ‖ secret)`. Registration finds its challenge by that HMAC, the others by the id in `id.secret`.
- **Codes:** `invalid_challenge` (400) for not found, expired, wrong, replaced, confirmed or `user_inactive`; `attempts_exhausted` (429); `resend_cooldown` (429, with `retryAfterSeconds`); `challenge_conflict` (409) for `admin_override`, `email_conflict` and `job_exists`. A confirm by a user who is no longer eligible defaults to `401 invalid_session`; login turns it into `invalid_credentials` (C9).
- **Delivery:** `deliver()` sends after commit. A mail failure becomes the 503 the specs describe (`confirmationRequired`, `method`, the id, `retryAfterSeconds: 60`) and the challenge stays.

## D39: C7 review fixes (2026-11-16, amends D38)
- **Real time, not transaction time.** TTL, cooldown, `last_sent_at` and `consumed_at` use `clock_timestamp()`. `now()` is frozen at the transaction's start, so a request that waited for the user or challenge lock could accept a challenge that had expired in the meantime, or store a send time in the past.
- **Exactly 10 minutes is expired** (`age >= 600`): valid until `last_sent_at + 10 minutes`, not through it.
- **An ineligible user's confirm is `400 invalid_challenge`**, the same as resend and as spec 1.0 lists for registration. Flows with a session or a login answer remap `reason: 'user_inactive'`: login to `401 invalid_credentials` (spec 1.2), email change to `401 invalid_session` (spec 1.5), deletion to `401` (spec 1.6).
- **Exhaustion is logged as its own event** (`exhausted`); the client still gets the 400 the spec gives the 5th wrong code.
- **`newEmail` is checked:** required for an email change and refused elsewhere. Getting it wrong is a programming error, so it throws plainly.
- **Not changed:** without the user lock, two concurrent `issue()` calls for a user with no outstanding challenge both insert, and the partial unique index refuses the second. That error reaches the filter as `409 conflict` (D20), not a 500. Flows always take the user lock first, so they never see it.

## D40: Passwords: argon2id via `@node-rs/argon2`, an explicit maximum (2026-11-16)
- **Library:** `@node-rs/argon2` 2.2.2, pinned. It ships a prebuilt binary per platform as an optional dependency, including `linux-x64-musl` for the Alpine image, and has no install script, so `npm ci --ignore-scripts` in the Dockerfile still works. The `argon2` package needs a `node-gyp` install script.
- **Parameters:** argon2id, 19 MiB, 2 passes, 1 lane (the OWASP minimum), about 25 ms per hash here. The salt and parameters are in the stored string, so they can be raised later without a migration: old hashes still verify.
- **Policy (spec 1.0):** 8 to 128 characters, counted as code points so an emoji is one character, never trimmed or normalized. At least one letter of any alphabet (`\p{L}`) and one digit (`\p{Nd}`). Argon2 itself has no 72-byte cut like bcrypt, but unbounded input is unbounded work, so anything over 128 characters is rejected, never cut.
- **Hashing happens before the transaction,** so no row lock is held while it computes.

## D41: Registration flow choices (2026-11-16)
- **Explicit `409 email_taken`,** the spec's default, rather than its optional neutral answer. The unique index decides, so two concurrent registrations give one 201 and one 409.
- **Confirm is claim-then-act:** the challenge is claimed before the user becomes `active`, so a challenge used twice at once activates once. Only a `pending` user is eligible; anything else is a dead challenge (`400 invalid_challenge`).
- **Resend is by email (spec 1.0)**:
  - The outstanding challenge is resent under the same `attemptId`.
  - If the last challenge is used up (exhausted, replaced), a new one is issued instead, because registration has no other way to get a new mail. Its 60 s cooldown still counts from the last mail (the engine's `cooldownFromLatest`), so exhausting the attempts doesn't skip the wait.
  - The method is the one recorded with the registration, even if the setting has changed since.
  - An unknown email and a non-pending user both answer `400 invalid_challenge`.
- **Rate limits:** `registration_ip` on register and `registration_resend_ip` on resend (D30). Confirm has none: an OTP allows 5 tries per mail, and a magic token is 32 random bytes.
- **No role yet.** Spec 1.0: while RBAC isn't there, activation assigns no role; the RBAC bootstrap (C10) gives existing active users `user`, and from then on activation assigns it in the same transaction.

## D42: Tokens and cookies: HS256 on `node:crypto`, an explicit cross-site flag (2026-11-17)
- **No JWT library.** HS256 is one HMAC-SHA256 over `header.payload`, so `src/modules/auth/tokens/jwt.ts` does it with `node:crypto` in about 100 lines:
  - It signs and accepts exactly one header, `{"alg":"HS256","typ":"JWT"}`. Anything else (`none`, other algorithms, `kid`, `crit`) is `malformed`, so there is no algorithm negotiation to attack.
  - It compares the signature text in constant time, before the payload is parsed. Comparing text rather than decoded bytes also refuses non-canonical encodings.
  - Claims are checked exactly: `sub` must be a uuid, `iss` and `aud` must equal the configured values (no audience arrays), `iat` and `exp` must be integers with `exp > iat`, and `iat` may be at most 30 s in the future. A token counts as expired 30 s after `exp`.
  - The failure categories are the spec's own (`missing`, `malformed`, `signature`, `expired`, `claims`, `token_use`). With a library they would be mapped from its error types.
  - Why not a library: `jose` 6 is ESM-only, which Jest's CommonJS setup can't load (the same trap as `@fastify/static`, see `configure-app.ts`), and `jsonwebtoken` pulls in `jws` and several `lodash.*` packages to do the same HMAC. The code is covered by `jwt.spec.ts`, including tokens built independently of it, so it interoperates.
- **Access and refresh keep separate keys** (spec), so a refresh token sent as an access token fails on its signature before `token_use` is read. `token_use` is still checked.
- **`COOKIE_SAME_SITE=strict|none`** (default `strict`). Spec 1.2 wants `SameSite=None; Secure` when the frontend is on another site. "Another site" needs the registrable domain, which needs a public-suffix list (`github.io` is a suffix, for example). The operator knows this, so it is a flag. `none` is refused at boot unless `COOKIE_SECURE=true`, because browsers drop a `SameSite=None` cookie that isn't `Secure`. Chosen by the author on 2026-11-17.
- **Logout** sends both cookies empty, with `Max-Age=0`, `Expires` set to 1970, and the same `Path`, `HttpOnly`, `Secure` and `SameSite` they were set with, so the browser matches and drops exactly those cookies.
- **The refresh cookie is read from `Cookie` only.** A body, query or `Authorization` header is ignored (spec 1.2 §1.3.4); the route reads no body at all.

## D43: Login flow choices (2026-11-17, amends D25)
- **The failure limit (`login_failures`, 5 per email and IP per 15 min) counts every 401:** unknown email, wrong password and non-active status. Counting only known users would let the 429 reveal which emails exist. A slot is consumed before the argon2 check and released on success (D32), so a correct password doesn't use up the budget. When the limit is reached, even the right password gets `429` (the spec checks the limit before the expensive hash).
- **One verify per attempt:** an unknown email, and a `deleted` user (no hash), are checked against a dummy hash made at startup with the real parameters, so timing doesn't tell them apart.
- **The email step locks the user again** and re-checks `active` before issuing. The engine's `issue()` applies the 60 s cooldown to the outstanding challenge under that lock and replaces it after the cooldown. Only an outstanding challenge counts (no `cooldownFromLatest`, unlike registration): spec 1.2 says "previous incomplete challenge".
- **Confirm signs both tokens inside the transaction, before the claim.** If signing fails, the transaction rolls back and the same code can be tried again (spec 1.2 §1.3.2).
- **A user who stopped being `active` gets `401 invalid_credentials`** on confirm (spec 1.2 §1.3.2 step 4) and, by the same rule, on resend, where the spec is silent. Either way the challenge is consumed as `user_inactive`, so a later try gets `400`. Chosen by the author on 2026-11-17.
- **Confirm and resend have no IP rate limit** of their own, as in registration (D41): an OTP allows 5 tries per mail, and the mails themselves are limited by the 60 s cooldown and by the login limits.
- **The access check runs now (amends D25).** On a protected route the guard authenticates first: no cookie or a bad one gives `401 invalid_session`, and a user who can't be read gives `503 authorization_unavailable`. Then it still fails closed with 503 until C11 adds CSRF, user limits and RBAC. The verified id is put on `request.authUserId` for the chain. Chosen by the author on 2026-11-17.
- **pg `connectionTimeoutMillis` is 5 s,** so an unreachable database (dropped packets rather than a refused connection) gives a prompt 503 instead of waiting for the OS timeout. Closes the gap noted in C2.

## D44: C9 review fixes (2026-11-17, amends D43)
`/code-review medium main...HEAD` raised nine findings. `/security-review` found nothing at the reporting bar.

**Fixed:**
- **Only a decided 401 keeps the `login_failures` slot.** Before, the slot was given back only on success. So a database error, a timeout, or a cooldown `429` after a correct password still counted as a failed check, and could lock a real user out for 15 minutes during a database blip. Now any other outcome gives the slot back. A late `401` (the user was blocked between the password check and the lock) keeps it, as D43 says.
- **The access check answers 503 only for an outage.** It uses `classifyDbError(...).kind === 'unavailable'`. Any other error reaches the filter as a `500`, so a bug doesn't look like the database being down.
- **A deleted user (no hash) is logged as `user_inactive`,** not `wrong_password`.
- **A refusal by the failure limit is logged with the email pseudonym,** so attacks on one address can be matched (spec 1.2 §1.5).

**Not changed, and why:**
- **Core's guard imports `AccessAuthenticator` from the auth module.** C11 rebuilds the whole chain (access → CSRF → limits → RBAC) and decides where its pieces live. Moving the authenticator now would move it twice. `route-access.ts` already imports from `modules/rbac`.
- **Refresh and the access check each have their own "token → active user" code.** Spec 1.2 gives them different answers when the database is down (`503 authorization_unavailable` in the chain, a plain `503` on refresh), so a shared helper would need a flag. The shared part is three lines.
- **`LoginConfirmDto` copies `RegistrationConfirmDto`.** The two token formats already differ (registration's token has no id, D41), and email change and deletion will add their own fields. A shared DTO waits until C13 shows what is actually common.
- **`ACCESS_COOKIE` lives in `configure-app.ts`** because Swagger's cookie scheme there needs it. Moving it is cosmetic and can happen in C11 with the chain.

## D45: RBAC snapshot, bootstrap and default role (2026-11-17)
- **What the snapshot holds:** roles, permissions, their actions, and grants, which is everything except who has which role. It is read in one `REPEATABLE READ` transaction, so the version and the tables come from the same moment. It is checked for what the schema can't express (an all-actions grant lists nothing, a limited grant lists at least one action), and swapped in whole.
- **User roles are read per request** (`SELECT role_id FROM user_roles WHERE user_id = $1`, on the primary key). Caching them would make every registration and role change invalidate every instance's cache, and the cache would grow with the user count. The spec's coherence rule is about the cached policy. Admin `PUT …/roles` still bumps the version, as spec 1.1 §1.3.5 says.
- **Activation doesn't bump the version.** Assigning `user` on activation (`assignDefaultRole`, in the activating transaction, `ON CONFLICT DO NOTHING`) changes no cached data. Bumping would put every registration behind the shared `rbac_policy_state` lock, which must also be taken before the user row. Chosen by the author on 2026-11-17.
- **Version check before every access check;** on a mismatch the instance reloads. Concurrent requests share one reload. A request that joins a reload started before its own version read loads again if the result is older, so a request that starts after an admin change's response always sees that change. While a reload fails, there is no snapshot at all: `503 authorization_unavailable`, and the `rbac` readiness check is down, never an old policy (spec 1.1 §1.3.6 step 6).
- **An unknown permission or action is a 403** (no rule means no access), logged with its reason (`unknown_permission`, `unknown_action`, `no_grant`).
- **The bootstrap** runs at startup under the policy lock, so two instances starting together bootstrap once. "Empty" means no roles and no permissions. It needs `RBAC_BOOTSTRAP_ADMIN_USER_ID` to be an existing active user; otherwise it creates nothing, logs a warning, and runs again at the next start. Bootstrapping without an admin would leave a policy nobody can change through the API. Chosen by the author on 2026-11-17.
  - `admin` gets `rbac` with the listed action `manage`, and `users` with all actions, so later `users` actions reach admins automatically.
  - `user` gets `users` `read`, `update` and `delete`.
  - Every active user without a role gets `user`; pending users get it when they confirm.
- **Admin changes** all share one shape:
  1. Lock `rbac_policy_state` (first in the lock order).
  2. Make the change.
  3. Check that an active user can still do `rbac@manage`, on the state about to be committed. An all-actions grant counts only while the permission still has `manage`.
  4. Bump the version.
  
  Any refusal rolls everything back.
- **Error codes** (new): `409 name_taken` (`uq_roles_name`, `uq_permissions_name`), `409 grant_exists` (`uq_grants_role_permission`), `409 resource_in_use` (any foreign-key refusal: a role with grants or users, a granted permission, an action a grant lists explicitly) and `409 last_rbac_manager`. The constraints decide, not pre-checks, so concurrent changes can't slip past them.
- **404 for references in a body** (an unknown `roleId` or `permissionId` in a grant, an unknown role in a user's list), as spec 1.1 §1.4 lists "the role, permission, assignment, or user from the administrative operation". An action that isn't the permission's is `400 validation_failed` (`actionOfPermission`).

## D46: The protected chain runs RBAC now (2026-11-17, amends D25, D28, D43)
The author chose to wire RBAC in C10 so the admin API works over HTTP. A protected route now runs:
1. Access check: `401`, or `503` if the user can't be read.
2. CSRF on writes, after identity (D28).
3. The route's IP limits.
4. RBAC: `403 permission_denied`, or `503` without a current policy.
5. The handler.

What is still for C11: user-keyed rate limits, the resource and ownership step, and the full chain audit. Until then, a protected route that declares a user-keyed limit answers `503`; it doesn't run without its limit. No such route exists yet.

The verified user id goes to handlers through `@CurrentUserId()`, which fails closed (`503`) if the chain didn't set it.

## D47: C10 review fixes (2026-11-17, amends D45)
`/code-review medium main...HEAD` raised eight findings, and `/security-review` found nothing at the reporting bar.

**Fixed:**
- **Readiness loads the policy itself when there is no snapshot.** Before, only a protected request triggered the reload. An instance whose first load failed (the database not up yet) stayed not-ready forever, because a load balancer sends no traffic to a not-ready instance.
- **A failed bootstrap fails the load.** Before, a bootstrap error was only logged, and the empty policy was then loaded as if it were real: everyone got 403 and nobody could repair it. Now every load retries the bootstrap until it completes once.
- **The `user` role can't be renamed or deleted** (`409 resource_in_use`). Activation finds it by name, so a rename would silently give new users no role. Its description and grants can still change.
- **Reloads that finish out of order** no longer replace a newer snapshot with an older one. A failed reload clears the snapshot only if no newer one arrived in the meantime.
- **The user-limit fail-closed check runs before the IP limits,** so a request refused with 503 doesn't use up the client's IP budget.
- **The version check and the user-roles read run in parallel**, which saves one round trip per protected request.
- **The refusal log field is `errorCode`,** not `code`, which the logger redacts.
- **The e2e leak check** matches an all-digit secret (an OTP) only as a whole token. A 6-digit code also turns up by chance inside the UUIDs in the logs, and did once (`challenges.e2e-spec.ts`).

**Not changed:** an activation that commits while the bootstrap transaction is still open can miss both the default-role insert and the bootstrap's backfill. The bootstrap runs once, in `onApplicationBootstrap`, before this instance listens, so only a second instance taking registrations at that exact moment is exposed. Listed in `docs/known-gaps.md`.

## D48: The full authorization chain and the ownership step (2026-11-17, completes D46)
- **The chain**, in the order of spec 1.3 §1.3.1 and §1.6. Each step runs only if the previous one passed, and the handler only after all of them:
  1. Access JWT from the cookie only (`401 invalid_session` with a log category).
  2. The user is `active`, read by `id, status` (`401`, or `503` with category `users` if the read fails).
  3. CSRF on writes (`403 csrf_rejected`).
  4. The route's IP limits, then its user-keyed limits by the verified id (`429`).
  5. RBAC (`403 permission_denied`, or `503` with category `rbac_version` or `rbac_snapshot`).
  
  A request refused at any step uses up no later step's budget: a CSRF refusal counts against no limit, and a missing session counts against no user limit.
- **Limits sit before RBAC,** as D37 and the roadmap have it. A user who is going to be refused still uses up their own budget, which also caps probing for rights. They are counted per user id, so this hurts nobody else.
- **The ownership step is a service the handler calls** (`Ownership`, exported by `AuthorizationModule`). The guard can't run it, because only the handler knows the target.
  - `selfOr(actor, target, permission, anyAction)` runs **before the lookup** (spec 1.4 §1.3.1 steps 4–5). The caller's own id passes. Someone else's id needs the extra action (`users@read_any`, `update_any`, `delete_any`), or gets `403 ownership_denied`. So without the right, the answer is the same whether the target exists or not, and the target id isn't logged.
  - `assertOwner(actor, owner)` runs **after the load**, for resources that carry an owner (Part 2's transformations): `403 ownership_denied`.
  - A `404` is only possible once both checks pass.
- **`ownership_denied` for a missing `_any` action,** not `permission_denied`: the caller has the right to the resource type, just not to someone else's (docs/invariants.md, "allowed type, not your resource").
- **Every RBAC decision is logged** (`event: rbac_decision`) with `actorUserId`, the operation (`Controller.handler`), the pair, the policy version and the result. Allowed decisions are logged at `info` too. Spec 1.3 §1.5 asks for "successful admission to critical operations"; logging every admission avoids having to keep a list of which operations are critical, and the volume is small for this service.
- **The client-side refresh rules (spec 1.3 §1.3.3)** concern a frontend this project doesn't have. The server provides what they rely on: a guard `401 invalid_session` always comes before the handler starts, so a retry after a refresh is safe. A `403` or `503` never means "refresh".

## D49: Request logs name the route pattern, not the path (2026-11-17, amends D8)
D8 logged `method` and `path`, on the view that path segments are ids. Spec 1.3 §1.5 allows a target id in logs only once it may be read, and spec 1.6 forbids user ids in deletion logs. A path like `/users/{id}` is logged before either check, so it breaks both rules. The completion line now has `route`, the pattern Fastify matched (`/users/:userId`), or `null` for a URL that matched no route, since it could be anything. Handlers log the target id themselves once it is allowed.

pino-http binds the request serializer when the request starts, before the route is on the raw request. So the bound `req` carries only `id` and `method`, and `route` is added by `customSuccessObject` / `customErrorObject` when the request completes. The pattern is copied onto the raw request in `configureApp`'s `onRequest` hook.

## D50: C11 and phase 1c review fixes (2026-11-17, amends D48)
`/code-review medium` ran on `main...HEAD` (C11) and on `44ffd0a...HEAD` (all of phase 1c, C7–C11). `/security-review` on the phase range found nothing at the reporting bar.

**Fixed:**
- **Ownership compares ids case-insensitively.** `ParseUUIDPipe` accepts an uppercase uuid while token ids are lowercase, so a user's own id in uppercase came out as `foreign` and got `403 ownership_denied`.
- **One refusal, one category.** `RbacAuthorizer.allows()` (the ownership step's `_any` check) no longer logs. Before, a refused foreign request logged both `permission_denied` and `ownership_denied`.
- **User limits are counted before IP limits** (amends D48). A user past their own limit used to spend the IP budget that everyone behind the same address shares. Now an IP refusal costs only the requesting user's budget.
- **The test helpers bump the policy version only for a real change**, and `rbac.e2e-spec.ts` uses the shared probe setup instead of its own copy.
- The guard's class comment was stale; a redundant type cast and an import order were tidied.
- **One e2e test that couldn't fail was removed.** It claimed that an unauthenticated request doesn't count against a user limit, which holds by construction. The guard unit tests cover the real ordering: CSRF before limits, and limits before RBAC.

**Not changed:**
- **Reusing the guard's snapshot and roles in the ownership step.** It would save two queries on foreign requests, but it would make handlers depend on state the guard leaves on the request. Revisit if profiling shows it matters.
- **`request.routeOptions.url` building an object on each request.** This is a micro-optimisation.
- **Merging `allows()` into `decide()`.** They now differ (logging), so both are kept.

## D51: C12 safe profiles, protected photos and signed user listing (2026-11-17)

- **Two explicit author choices amend the literal ordering/comparison wording in spec 1.4.** The author chose “Keep C11: UUID case does not change ownership” and “Keep the shared guard order”. Authentication and base RBAC run before handler validation, and an uppercase spelling of the caller's UUID still counts as self. The assignment files remain verbatim. IDs accept ASCII letters/digits/underscore/hyphen, 1–128 characters; a valid non-UUID cannot match this schema and is queried as `id = NULL`, yielding 404 only after permission checks. This avoids a 500 from PostgreSQL's UUID cast without narrowing the HTTP ID contract.
- **One fixed projector (`safeProfile`).** Only seven allowed fields are copied, timestamps are UTC ISO strings, and the saved display name/email are returned unchanged. A photo URL names the protected API route; `deleting`/`deleted` and absent keys always produce null. Queries select only the fields needed by the profile/photo operation. The list never reads photo storage.
- **Scoped profile limits.** The handler chooses the existing self/foreign policy by the same UUID comparison as ownership, applies it before the extra `_any` check and resource lookup, and shares that budget between profile and photo reads. Base `users@read` was already checked by the guard. The list uses the guard's existing actor-before-IP policies. An actor with only `users@list` can list without being allowed to read individual profiles.
- **Query validation follows RBAC.** Unknown and repeated query parameters are rejected. Email prefixes are trimmed/lowercased; names are trimmed/NFC and compared using PostgreSQL `lower(normalize(..., NFC))`, with the query lowercased by the same database collation. `%`, `_` and backslash are escaped as literals. SQL identifiers/directions are chosen exclusively from server constants; values are bound parameters.
- **Keyset pagination.** `(created_at, id)` or `(id, created_at)` has one shared direction; a strict `created_at < snapshotAt` excludes boundary/later inserts. The first boundary comes from the database clock, truncated to the schema's millisecond precision. A page fetches `limit + 1` and signs the last returned row only when there is another row. Existing rows can change filter membership; no historical MVCC snapshot is promised. Four range indexes and two prefix indexes are reversible migrations, with TypeORM explicitly leaving the expression/opclass definitions to the migration.
- **Cursor format and rotation.** The JSON fields have a fixed emission order and only immutable ordering data. Signature and query tag use separate `users-list-cursor:` / `users-list-query:` HMAC domains. Decoding bounds size, requires canonical unpadded base64url, verifies signatures/tags in constant time, checks the exact field set, dates, UUID, version, query and fixed 15-minute interval. A continuation retains the first issued/expiry times and signs with the current active key. Retained old keys verify previous pages; operators keep them at least 15m30s. Every client cursor error is `400 invalid_cursor`, without details. HMAC operation failure is 503. Startup and readiness reject invalid/shared keys; readiness also explicitly rejects duplicate kids.
- **Bounded SQL and monitoring.** `SET LOCAL statement_timeout = '2s'` runs on the list transaction's connection and is reset on commit/rollback. SQL cancellation is a 503 with no partial page. A real table lock test verifies timeout and subsequent recovery. List durations at least 500 ms produce a safe warning below the hard timeout. Production plan monitoring is an operational gap, not a per-request EXPLAIN query.
- **Storage boundary now, S3/uploads in C13.** `ObjectStorage` exposes read/delete with explicit results and opaque keys. Development/test local reads stream an opened regular file, reject traversal/symlinks and close on cancellation; deletes are idempotent. Local access is disabled in production; until C13, a stored production photo returns 503. Missing stored objects are consistency errors (503), whereas no photo/deleting/deleted returns 404 without storage access. A backpressured stream wrapper replaces transport errors with a safe application error. An early failure is a 503; after sending bytes it aborts the connection. No key/path/library message is sent or logged.
- **Validation and handoff.** Contract tests/stubs were committed failing before implementation. Added unit tests cover query/cursor parsing, rotation/expiry, safe projection, read ordering, query generation, failures and local storage safety. HTTP tests cover permissions, all statuses, limits, tied keysets/both directions, later inserts, literal prefixes, cursor binding, stream errors and the real timeout. The real-server smoke uses local `.env` settings with an isolated temporary database because the dev database has no existing admin; that database is removed afterward. C12 does not require a separate phase review; the phase 2 review remains at C14.
- **Final self-review:** rejected trailing line terminators explicitly in ID, page-size and local-key validation (JavaScript `$` can match before a final newline); added regression tests. The pagination test also inserts a row exactly at `snapshotAt` in both sort directions. Test search prefixes/names/cursors are included in leak checks, and the suite keeps its entire log capture. Additional tests after the initial failing commit cover real SQL timeout/recovery, early stream errors, storage safety and these review regressions.

## D52: C13 transactional profile and email changes (2026-11-17)

- Reuse C12's safe projector, broad ASCII ID validation, UUID ownership comparison and shared guard order. PATCH validates a nonempty field whitelist, then foreign/direct-field permissions before lookup; email/status require `update_any` even for self. All writes recheck target status under the user lock. Only actual normalized changes alter `updated_at`; unchanged administrative email does not consume a challenge. A direct changed email consumes outstanding email challenges as `admin_override`, and blocking consumes login/email challenges as `user_inactive`.
- Extract the last-manager SQL into `rbac-invariant.ts`, shared with RBAC administration. Status writes acquire `rbac_policy_state` before the user row. An actual block checks the invariant after updating inside the same transaction, so refusal rolls everything back. Status changes bump the policy version under that lock. Name/email-only changes need no policy lock.
- Reuse `ChallengeEngine` for self-only email initiation/resend/confirmation, with the existing OTP/link, TTL, cooldown, fifth-attempt and commit-before-SMTP semantics. Confirm claims and updates email inside a savepoint. A unique-email failure rolls back claim/update to that savepoint, consumes `email_conflict`, commits it, then returns 409. Wrong OTP refusals also commit their attempt count. A user found inactive under the lock consumes the outstanding challenge and gets 401.
- `RateLimiter.consume()` optionally accepts the current manager. Email-change quota is reserved on the same connection/transaction as challenge creation/resend, after the engine accepts. A refused sixth email rolls back the replacement and keeps the prior challenge; SMTP failure occurs after commit, retains its quota and challenge, and returns safe recovery fields. This also avoids exhausting the connection pool by opening a second rate-limit connection while each request holds a user transaction.
- Fastify's validated JSON now gets a linear duplicate-decoded-key check, including escaped aliases and nested objects. This closes PATCH's duplicate-field contract without replacing JSON parsing or weakening prototype-poisoning checks. No unknown/value data is attached to errors.

## D53: C13 private storage and reliable cleanup (2026-11-17)

- The author chose AWS S3 and configured bucket `backend-course-52` in `eu-central-1`. Credentials remain only in local `.env`; they were never printed/committed. A tiny real S3 list/write/stream/read/delete check passed, then the live HTTP smoke verified private object access, normalized photo download, profile edits and email confirmation. Its objects and temporary DB were removed. `docs/storage-setup.md` and the scoped IAM policy explain the setup.
- Extend `ObjectStorage` with write/list. Database keys stay flat random UUIDs (128 random bits) plus `.webp`, with no owner or original filename. S3 adds the private configured prefix and uses conditional writes to avoid overwriting; local storage uses exclusive, no-follow regular-file writes with mode 0600. Local storage is disabled in production. S3 commands use explicit validated credentials, one attempt and bounded I/O. AWS-issued credentials are external credentials, not application-generated signing/HMAC keys; they do not belong in `SECRET_KEY_NAMES` or the key generator. Redaction and test leak checks cover both AWS credential fields.
- Validate exactly one multipart file, no fields, and a 5 MiB read limit. Compare MIME/signature/decoder; reject animation and dimensions outside 64–4096. Apply EXIF orientation, fit within 1024 without enlargement, strip metadata, and encode one WebP capped at 2 MiB. Sharp has a decoded-pixel bound and a ten-second processing timeout. The three new packages are pinned to releases older than two weeks and installed with scripts disabled; native conversion was exercised.
- Normalize before a transaction; inside it acquire the shared adoption advisory lock, write the object, lock/recheck the user, switch the reference and queue old-object cleanup. Starting the transaction for its advisory lock makes no user-row change before successful storage. Concurrent uploads can share that lock. Reconciliation takes it exclusively before checking references/deleting: an upload delayed beyond the one-hour threshold cannot be swept just before adoption.
- Cleanup uses the existing schema: hold a `FOR UPDATE SKIP LOCKED` job row through bounded storage deletion, then commit attempts/result. Missing objects succeed; failed deletes retry after one minute, and the fifth failure becomes terminal. No new lease/status schema is needed for this short I/O operation. Never delete a key still referenced by a user. Logs carry job ids and safe results, not keys.
- Reconciliation runs every five minutes, lists only the dedicated namespace, and removes only old, unreferenced generated keys. Each run bounds pages/deletes and its time budget, retains listing progress, and stops on storage deletion failure. The new photo-reference index supports its checks. An unavailable exclusive adoption lock postpones a sweep safely.
- `STORAGE_WORKERS_ENABLED` defaults true; test apps disable automatic workers and call them explicitly. Live smoke uses a temporary reference DB with automatic workers disabled: sweeping a persistent real bucket using an empty test DB would be incorrect. CI uses local/fake storage plus dummy S3 production-boot settings; no real AWS credentials are needed there. Version purging and workload-role credentials remain explicit gaps.

## D54: C13 review findings and validation (2026-11-17)

- An image decoder may expose only the default frame of APNG. Reject the PNG `acTL` chunk explicitly before normalization; a generated two-frame APNG fixture tests this path alongside animated WebP. Input signature, corruption, dimensions, metadata, non-enlargement and final output-size limits have tests.
- The real retry test caught PostgreSQL inferring one parameter as both enum and text. Explicitly cast the cleanup status parameter. Retry assertions compare `next_attempt_at` with the row's database-written timestamp, not the host clock: local Postgres/host clock skew made a host-time assertion flaky.
- A single unlocked reference read is insufficient after a lost COMMIT acknowledgement. Compensation now takes the target user lock in a fresh transaction, waiting for the original commit/rollback, then checks adoption before deleting. If the database cannot decide, leave the object for reconciliation. Unit tests cover uncertain commit, status-race rollback, referenced-object preservation and deferred cleanup.
- Orphan sweeps stop on delete failure and bound their time while holding the exclusive adoption lock; they do not spend an unbounded outage retrying objects and blocking uploads. Current references, recent objects, old orphans and pending-adoption coordination have tests.
- Tests-first commit: `338fc24` records failing inputs, image and HTTP contracts with compiling stubs. Subsequent tests add storage boundaries, savepoints, transaction failures, real cleanup/reconciliation, SMTP failure, magic links, email quota/races, last-manager safety and shared PATCH/photo limits. The final gate includes coverage, repeated full HTTP suites, fresh migration apply/revert/reapply and drift checks, live AWS HTTP smoke and complete log-leak checks. Individual phase review is scheduled at C14 by the roadmap; C13 received self-review.
- Transactional email quota uses the quota statement's timestamp rather than the transaction's start: earlier user/challenge lock waits must not backdate the hit. Standalone limiter calls retain their prior behavior. A real PostgreSQL test separates transaction start from quota execution and verifies the recorded hit is later.

## D55: Photo keys carry the full required 128 random bits (2026-11-17, amends D53)

Final review caught an entropy mismatch in D53: UUID v4 has 122 random bits after its fixed version/variant bits, rather than the required minimum of 128. Generate photo keys with `randomBytes(16).toString('hex') + '.webp'` instead. Reconciliation recognizes the new 32-hex format and earlier UUID-shaped objects, preserving compatibility with existing fixtures/objects; references always protect live keys. The generated-key assertion and a reconciliation regression cover the new format. No schema change is needed, and keys remain independent of users and filenames.

## D56: Resume C13 on merged C12 and complete the handoff (2026-11-17)

- PR #13 is now confirmed merged (`e284a5d`); PR #14 targets `main` and its diff contains C13 only. The roadmap records C12 complete. The interrupted 128-bit key correction and its reconciliation regression are retained and validated before pushing.
- Two intermittent failures in the interrupted run affected health/OpenAPI and CSRF tests using per-request Supertest sockets. Those suites now use the existing Fastify injection transport and retain their status, CORS, security-header, readiness and handler-execution assertions. This removes per-request server/port churn; live smoke and CI still exercise real sockets. The earlier transient failures are not treated as passing validation; repeat the complete suite for the final head.
- Complete the spec 1.5 request audit for rejected input and failures before service transactions. A controller-scoped interceptor logs verified identity, request id, operation, allowlisted PATCH field names and result/category. It never copies body values, arbitrary keys or exception messages, and includes a target only on success; existing service events retain target details after admission. Syntax/parser failures before authentication remain covered by the safe request-completion log. Unit and HTTP tests check refusal auditing and data omission.

## D57: An idempotent deletion confirm is answered before the session check (2026-11-18)

Spec 1.6 §1.3.2 step 2 checks the `Idempotency-Key` before access, CSRF and RBAC, because after acceptance the account is `deleting` and its cookie no longer authenticates. The author chose the spec-literal option over keeping the route fully protected.

- A `@RequirePermission` route may add one `@Replay(name)`. The route guard asks the named matcher (`IdempotentReplays`, registered by the owning feature) before the chain. `replay` goes to the handler after CSRF and the route's IP limits (the receipt branch's treatment). `conflict` is `409 idempotency_conflict`. `none` runs the full chain. A route whose matcher isn't registered falls back to the full chain, so a wiring mistake never opens a route. `@Replay` without exactly one pair, twice, or next to `@Receipt` is a declaration conflict.
- The deletion matcher only recognises a well-formed key whose job belongs to the path's user (UUID case ignored, as with ownership in D51). The handler repeats the same check, which also covers a job committed between the guard and the handler. The answer carries only `jobId`, `status` and `statusUrl`, the same data the receipt status endpoint returns for that key.
- A malformed key, or a key with no job, runs the full chain first. Validation errors (400) therefore come after the session check, consistent with D51's "shared guard before validation".
- The admin `DELETE` validates the path and the key (400) before the self check and `users@delete_any` (403), in the spec's step order. Neither reads the target.

## D58: Deletion status branches and receipt errors (2026-11-18)

- The author chose to answer a malformed `Deletion-Receipt` with the same `404 not_found` as an unknown or mismatched one, so probing learns nothing from the format check. A malformed `Idempotency-Key` on the writes stays `400`.
- The guard decides the branch: with a non-empty receipt header it takes the receipt branch and never reads the cookie, so the handler sees no verified user and runs the self branch. Otherwise the chain sets the user and the handler runs the admin branch. An admin cookie sent with a receipt is ignored.
- Self branch: the job's `user_id` must equal the path id exactly (no case folding), per "exact match" in §1.3.4. Admin branch: own id is `403 forbidden`, then `users@delete_any`, then path validation and the job lookup (404).
- `finishedAt` is present on every answer and is non-null only for `succeeded`.

## D59: The deletion acceptance transaction (2026-11-18)

- Self: policy lock → user lock → the engine locks and checks the challenge, with `userEligible` = active, so method, consumption and TTL refusals come first and an inactive user consumes it as `user_inactive` (mapped to 401). An existing job under another key consumes the challenge as `job_exists` and is the 202 answer. Otherwise the challenge is claimed `confirmed` before acting (claim-then-act).
- `accept()` inserts the job (`queued`, `attempts = 0`, `next_attempt_at = clock_timestamp()`, a random tombstone), sets `deleting`, deletes the user's roles, then runs the shared `assertRbacManagerRemains()`, bumps the RBAC version and consumes the user's other challenges. Registration, login and email-change challenges are consumed as `user_inactive`; an outstanding deletion challenge (admin path) as `job_exists`. The invariant runs after the status change, so the user no longer counts as an active holder. A refusal throws and rolls back everything, including the claim, so the challenge stays usable (§1.3.2 step 9: "without job and without status transition").
- A concurrent insert of the same key for another user hits `pk_deletion_jobs` and becomes `409 idempotency_conflict`. One job per user can't race, because the user row is locked.
- Admin: an existing job is locked after the user and returned. A `failed` one is requeued (attempts, lease and error reset, same tombstone) and logged as `deletion_admin_retry`. `deleting`/`deleted` without a job logs `deletion_consistency_violation` and answers 503.
- Starting or resending a challenge while a job exists is `409 deletion_exists` (a new code; `challenge_conflict` means a consumed challenge). It is checked after the challenge lock, so the order stays user → challenge → job. An inactive user at challenge time consumes the outstanding challenge and gets 401, like email change (D52). Both reserve a `deletion_challenge_emails` slot (5 per user per hour, resends included) in the same transaction.

## D60: The deletion worker (2026-11-18)

- One `UPDATE … WHERE id = (SELECT … FOR UPDATE SKIP LOCKED) RETURNING` claims a due `queued` job or a `running` one whose lease expired: `running`, `attempts + 1`, `lease_until = now + DELETION_WORKER_LEASE_SECONDS`, no `next_attempt_at`. Several instances can poll safely. Before claiming, a job with 5 starts whose lease expired becomes `failed` (`attempts_exhausted`); the claim filters `attempts < 5` (ck_deletion_jobs_attempts).
- The erasers run outside any transaction. Every later write is fenced by `status = 'running' AND attempts = <claimed>`, so a run whose lease expired and was re-claimed changes nothing (`deletion_job_lease_lost`).
- A failure goes to `queued` with `next_attempt_at = now + 60 s` and the safe code, or to `failed` at the 5th start or on `permanent_failure`. A final transaction that doesn't commit is `retryable_failure` (`finalize_failed`).
- Finalization takes policy → user → job locks. `succeeded` plus `deleted` is an idempotent success. It requires `running` with our attempt and a `deleting` user, and a remaining `photo_key` is retryable (`photo_remaining`). It deletes all four challenge tables' rows, deletes leftover roles (bumping the RBAC version only if rows were removed), writes the tombstone and clears the PII, and marks the job `succeeded` with `finished_at`.
- It polls every 5 s and does not start automatically when `NODE_ENV=test`; tests call `run()`. It touches storage only through the erasers, so it is safe next to an isolated smoke database.

## D61: User-data erasers and their readiness check (2026-11-18)

- `USER_DATA_OWNERS` (`src/modules/erasure/user-data-erasers.ts`) is the reviewed list of modules that store user data, like `RATE_LIMIT_POLICIES` for limits. The `user_data_erasers` readiness check is down while any listed owner has no registered eraser (spec 1.6 §1.6). Part 2 adds `transformations` to the list together with its eraser.
- `eraseAll()` runs the erasers in registration order and stops at the first failure; the job is retried as a whole and every eraser is idempotent. A thrown error becomes `retryable_failure` with `eraser_error`, and a code outside `^[a-z][a-z0-9_]{0,63}$` is replaced by `eraser_failed`, so a library message never reaches `last_error_code`.
- The profile eraser deletes the photo object (a missing one is success), then clears `photo_key` only if it is still that key and the user is `deleting`. It refuses (`permanent_failure`) for a user that isn't being deleted. `deleting` already blocks uploads and photo edits, and an in-flight upload that loses the race compensates its own object (D54).

## D62: Deletion logs carry no ids (2026-11-18)

- Spec 1.6 §1.5 keeps `jobId`, keys, receipts, actor and target ids out of deletion logs. Deletion events log only the operation, mode or branch, and a safe result code. The challenge engine already omitted deletion challenge ids (`logIds: false`).
- The shared authorization steps (access check, RBAC decision, ownership) log the actor id for every other route. `logsIds(operation)` (`src/core/logging/id-redaction.ts`) omits it for operations of `UsersDeletionController` and `UsersDeletion`; the guard now passes its operation name to the authenticator.
- The e2e leak check covers every log line of the deletion suite. Only lines from the requests it makes to other specs' routes (profile read, role assignment, re-registration) are exempt from the id check, matched by request id. Secrets, keys, emails, OTPs and tombstones are checked in every line.

## D63: Role assignment refuses accounts being deleted (2026-11-18)

Spec 1.6 requires role assignment to re-check the target status under the shared lock and reject `deleting` or `deleted`. `PUT /admin/rbac/users/{id}/roles` now does so with `409 conflict` after locking the user, so a deletion's role removal can't be undone while the worker runs.

## D64: C14 and phase 2 review findings (2026-11-18, amends D58)

`/code-review medium 25a9c5b...HEAD` covered the whole of phase 2 (C12–C14). `/security-review` on the branch found no vulnerabilities.

Fixed:
- **Concurrent confirms with one key.** Both requests could read "no job" before either committed. The second then met a `confirmed` challenge or a `deleting` user and got 4xx instead of the receipt. The key is now looked up again inside the transaction, after the policy and user locks, and answers as a replay (or a 409 for another user). An e2e test sends two confirms at once; it fails without the fix.
- **Receipt branch and UUID case (amends D58).** The status receipt branch compared the job's user with the path id case-sensitively, so a client that used an uppercase path everywhere else could never read its status. It now uses the same case-insensitive comparison as ownership (D51). Unknown, malformed and other users' receipts are still the same 404.
- **The replay check during an outage** is `503 authorization_unavailable`, like the other chain steps. The filter already turned it into `503 service_unavailable`; it was never a 500.
- **Shared id rules.** `uuidOrNull` and `sameUserId` live in `src/modules/users/user-ids.ts` and the read, update and deletion services use them. The deletion flow and worker derive their challenge scenarios and tables from `CHALLENGE_SCENARIOS`, so a new scenario is consumed at acceptance and deleted at anonymization without another list to update.
- **Rate limiter clock.** `consume()` no longer rewrites `now()` in its SQL text. The fragments take the clock as a parameter (`now()` standalone, `statement_timestamp()` in a caller's transaction, D54).

Not changed, recorded in `docs/known-gaps.md`:
- The replay lookup runs before CSRF and IP limits on every confirm. It is one primary-key read, the same cost as the access check's user read that every protected request already does. Running CSRF first would turn an unauthenticated cross-origin write into a 403 instead of the 401 that spec 1.3 orders.
- Storage cleanup holds its job row lock, and the orphan sweep its exclusive adoption lock, through bounded storage calls. That was D53's deliberate trade-off: no lease schema for short I/O. Under slow S3 this lengthens transactions and briefly delays uploads.
- The deletion lease isn't renewed while erasers run. Erasers are bounded well under the 300 s lease (the profile eraser makes one 5 s-bounded storage call), and the attempt fence keeps an overlapping run from changing anything. A Part 2 eraser that can approach the lease must renew it or stay bounded.

## D65: History rows start once the pair is known (2026-11-18)

Spec 2.0 says an error writes an `error` row, but steps 4–5 (multipart, size, parameters, format detection) run before any pair exists. The author chose to record only once the request names a registered source → target pair with an input inside its limit. From then on every outcome gets one row: success, a converter refusal (400), a result over the limit (413), a timeout (504) or a converter/worker failure (503). Malformed multipart, an oversized input, unknown fields, an unsupported extension or an unregistered target are refused with no row, because there is nothing to record a format for. Every row therefore has non-null formats and input size, which `ck_transformations_formats` and `ck_transformations_sizes` enforce.

## D66: Modules seed their own permission after the RBAC bootstrap (2026-11-18)

- Spec 2.0 §1.1: on first install the transformations module creates its permission and actions, grants `convert`, `history` and `download` to `user` and everything to `admin` if present, and never restores a removed grant. Modules register a declarative `PermissionSeed` with `RbacPermissionSeeds` in `onModuleInit`. `RbacBootstrap.run()` applies every seed after its own step on every start, whatever the bootstrap decided. So an installation configured before the module existed gets it at the next start, and the test helper `ensureBootstrapped()` gets it too.
- A seed acts only while its permission doesn't exist, under the policy lock, and bumps the RBAC version. Without a `user` role it creates nothing (`no_default_role`): a permission created then would never reach `user`, because the next start would find it present. The module's `transformations` readiness check stays down until both the `user` role and the permission exist ("no role `user` — module readiness does not pass").
- A fresh installation is therefore live but not ready until RBAC is bootstrapped (`RBAC_BOOTSTRAP_ADMIN_USER_ID` naming an active user). The Docker `HEALTHCHECK` uses liveness, so the container stays healthy; only traffic routing waits. CI's Docker smoke now checks that path: not ready on the fresh database, then an admin row, a restart with the bootstrap id, readiness and the seeded permission.
- This is a direct RBAC write like the bootstrap's (spec 1.1 §1.3.6 allows it with the version bump). It doesn't go through `RbacAdminService.change()`, which needs an acting `rbac@manage` user.

## D67: Converters run in a piscina worker pool (2026-11-18)

- piscina 5.3.2 (released 2026-08-28; one optional prebuilt dependency, no install scripts) runs converters off the event loop (spec 2.0 §1.6). `TRANSFORMATION_WORKER_THREADS` (default 2) bounds the threads, the queue is piscina's `auto` (threads²), and a full queue is a `converter_failed` 503. The HTTP request waits for its result; no job queue is used.
- Each direction's `timeoutMs` aborts the task. piscina then terminates that thread, so a CPU-bound library is really stopped (the e2e "hang" converter spins forever) and the pool starts a new one. The timeout includes queue wait, so a saturated pool answers 504 rather than piling up requests.
- A converter is a module exporting `converter` (`src/modules/transformations/converter.ts`) that the worker `require()`s by the absolute path in its registry entry. Only registry paths are ever loaded. Worker-side files use relative imports only, because threads don't resolve `@/`. Under ts-jest the pool starts threads with `-r ts-node/register/transpile-only` and loads `.ts` files; the build loads `.js`. A smoke script ran the compiled pool, including termination.
- The worker writes the result through a byte counter into an exclusively created (`wx`, 0600) file. Passing the direction's output limit fails the stream at once (`result_too_large`). A thrown error or an unknown code becomes `converter_failed`, and the library's message never leaves the worker. A content type or extension that could break a header is refused. Partial output is removed.

## D68: The shared conversion procedure (2026-11-18)

- `TransformationService.handle(userId, request, reply, operation)` is what the text (C16) and image (C17) endpoints call after the guard has checked access, CSRF and their permission. It reads the upload, lets the operation resolve source, target and parameters, converts, and streams the result. Endpoints declare `@HttpCode(200)`, because Nest's POST default is 201.
- The upload intake accepts exactly one non-empty `file` part and only the operation's text fields, each once (1 KiB max). The original name yields only a lowercase extension. The file streams straight into the temp area under the limit for its format (415 for an unsupported one, 413 past the limit, 400 for anything malformed), with the operation's largest limit as the parser's hard cap.
- Converter codes map to fixed HTTP codes: `invalid_input`, `structure_mismatch` and `unsafe_input` → `400 invalid_file` (a new code); `content_mismatch` → 415; `result_too_large` → 413; `timeout` → 504; `converter_failed` → 503. History stores the converter code; the client sees only the mapped one. A failed history write returns no result (503) and removes the output.
- The result is opened, then its name is removed at once. The open descriptor keeps the bytes readable until the response is sent (POSIX semantics, true of the Alpine image and macOS), so a client that disconnects leaves nothing behind. The response has `Content-Disposition: attachment; filename="converted.<ext>"`, `X-Transformation-Id`, `nosniff` and `no-store`.
- The temp area (`TRANSFORMATION_TEMP_DIR`, default `<os tmpdir>/backend-course-transformations`) is one 0700 directory with 128-bit random names. `remove()` refuses anything that isn't one of its own names. Leftovers older than an hour are swept at start. A `transformation_temp` readiness check reports it.
- One `transformation` log event per finished conversion carries `transformationId`, `userId`, type, formats, sizes, result, the safe code and duration (spec 2.0 §1.5); the request log adds `requestId`. Content, names and paths are never logged; the e2e leak check covers them.

## D69: Transformations eraser and history schema (2026-11-18)

- `transformations` joins `USER_DATA_OWNERS`, and `TransformationsEraser` deletes the user's rows in batches of 1000 (spec 2.0 §1.3.4). C19 deletes stored objects before their rows. A database failure is `retryable_failure` (`history_unavailable`).
- The table keeps only safe metadata. Formats are text with the pattern `^[a-z0-9]{1,16}$` (not an enum), so a new pair needs no migration (user story 3). Status and type are enums. A CHECK ties `success` to an output size and no error code, and `error` to a code and no output size. Sizes are `bigint`, and the index `(user_id, created_at, id)` serves spec 2.3's keyset pages. Storage columns arrive with spec 2.4 (C19).

## D70: Text representation rules chosen by the author (2026-11-18)

Spec 2.1 §1.3.2 leaves four rules open. The author chose:
- **XML root:** JSON/YAML → XML needs a top-level object with exactly one key, which becomes the root element. An array, several keys or a scalar is `400` (`structure_mismatch`). XML → JSON/YAML returns the same shape, so XML ↔ JSON/YAML round-trips exactly. `@name` keys are attributes, `#text` the text and arrays repeated elements, as the spec says.
- **XML → CSV:** only `<rows><row><field>…</field></row></rows>`, the shape CSV → XML writes. Each row needs flat text fields with the same names and no attributes or text of its own. Anything else, including an empty `<rows/>` (a CSV needs a header), is `structure_mismatch`.
- **Values stay strings:** CSV and XML have no types, so `"007"`, `"1e3"` and `"true"` stay as written in JSON/YAML; nothing is guessed. JSON ↔ YAML keeps real types. JSON/YAML → CSV/XML writes numbers and booleans as text and `null` as an empty cell or element.
- **MIME types:** each extension accepts its own types plus `application/octet-stream` and `text/plain`, which many clients send for any file. A clearly different type is 415. Content that doesn't parse is a 400, not a 415.

## D71: How each format is read and written safely (2026-11-18)

- **Encoding:** strict UTF-8 (`TextDecoder` with `fatal`); one leading BOM is dropped. Invalid bytes are `invalid_input`.
- **CSV (papaparse 5.7.0):**
  - The delimiter is fixed to `,`, so nothing is guessed, and blank lines are skipped.
  - A header is required, with no empty or duplicate names. Every row must have exactly the header's fields; a quote error or field-count mismatch is `invalid_input`.
  - Output quotes only where needed and doubles embedded quotes, with `\n` line endings and a final newline. Columns follow the first object's key order; every object must have the same key set and only scalar values.
- **JSON:** `JSON.parse`, then `JSON.stringify` with 2-space indentation. Nesting deep enough to exhaust the stack is `invalid_input`, never a 500.
- **YAML (yaml 2.9.1):** the safe loader means the 1.2 core schema, no custom tags and no merge keys. It accepts one document only, refuses duplicate keys, and refuses any warning (an unresolved tag such as `!!python/object` is one). Aliases are expanded at most 100 times. Values JSON can't hold (`.inf`, `.nan`) are `structure_mismatch`. Output disables aliases and line folding.
- **XML (fast-xml-parser 5.12.0):** any `<!DOCTYPE` or `<!ENTITY` is refused before parsing (`unsafe_input`), because the parser expands internal DTD entities when it sees a DOCTYPE. Without a DTD only the five predefined entities exist, and nothing is ever fetched. The document must validate and have exactly one root (the parser alone accepts several). Values and attributes stay strings; comments, processing instructions and the declaration are dropped. Element and attribute names written must match `^[\p{L}_][\p{L}\p{N}_.:-]{0,199}$`, so a CSV header like `first name` can't become an element. Output is indented and escaped, with an XML declaration.

## D72: Text endpoint limits and the save flag (2026-11-18)

- `TEXT_CSV_MAX_BYTES`, `TEXT_JSON_MAX_BYTES`, `TEXT_XML_MAX_BYTES` and `TEXT_YAML_MAX_BYTES` default to 10 MiB (spec 2.1 §1.1). The result limit is a fixed 50 MiB. `TEXT_CONVERSION_TIMEOUT_MS` defaults to 30 s and is configurable, so tests can prove the 504 and operators can tune it.
- `targetFormat` must be one of the four and differ from the source, which comes from the extension (`.yml` is YAML); otherwise 400. `save` must be `true` or `false` (400 otherwise) and is accepted now, but saving itself arrives with spec 2.4 (C19).
- Each converter reads the whole input (at most its limit) and builds the result in memory inside its worker thread, then writes it at once. The worker's byte limit refuses an oversized result (413) without returning anything partial.

## D73: Image rules chosen by the author, and the defaults around them (2026-11-18)

Spec 2.2 leaves three behaviours open. The author chose:
- **Oversize is 413.** A result over 4096 px per side or 16,777,216 px is `413 payload_too_large` with history `result_too_large`. That covers a PNG/JPEG input that big, an SVG's own size, or a size derived from one option. Nothing is resized behind the client's back. An explicit `width`/`height` outside 1–4096 is still a 400 option error. A raster's size is read from its header and checked before decoding.
- **Both SVG dimensions mean exactly that size.** The drawing is stretched to `width × height`. One dimension keeps the aspect ratio (spec), and none uses the intrinsic size.
- **Animated PNGs are refused** (`unsafe_input`, 400), like profile photos (D54): the `acTL` chunk before `IDAT` marks an APNG, whose frames libvips can't all read.

Other choices:
- The EXIF orientation is applied (`rotate()`) and then every bit of metadata is dropped, because sharp writes none unless asked. A sideways photo stays upright without its EXIF (spec 2.2 §1.6).
- A `.png` / `.jpg` / `.jpeg` upload must carry its signature (`content_mismatch`, 415). A damaged file or a decoder warning (`failOn: 'warning'`, as in D53) is `invalid_input` (400).
- MIME types: each format's own types plus `application/octet-stream`, as in D70; `text/plain` is not accepted for images.
- A direction outside the four (to SVG, to itself, to anything else) is 415 (spec 2.2 §1.4: "format or direction is not supported"). Spec 2.1's same-format rule is a 400, because its validation table says so.
- The JPEG result is named `converted.jpeg`, matching `targetFormat`.

## D74: SVG safety and sizing (2026-11-18)

- **Safety (spec 2.2 §1.3.3):**
  - Any `<!DOCTYPE` / `<!ENTITY` is refused before parsing (as for XML in D71). The document must validate, decode as strict UTF-8 and have exactly one root, `svg`; any other root is `content_mismatch`.
  - A full walk refuses `script`, `foreignObject`, `iframe`, `embed`, `object`, `audio`, `video`, `canvas`, `handler` and `listener` (any case or prefix). It also refuses any `on*` attribute and any `href`/`src` (including `xlink:href`) that isn't a same-document `#id`.
  - CSS is refused if it contains `@import` or a `url()` that isn't `#id`, whether in an attribute, a `style` attribute or a `<style>` element.
  - `data:` URIs are refused too: they aren't external, but they embed documents this check never sees.
- **The renderer is resvg 2.6.2:** no network and no scripts. With every reference refused, it never reads a local file either.
- **Intrinsic size:**
  - An absolute `width` and `height`, or a valid `viewBox`, is the intrinsic size.
  - Without one, resvg would fall back to the drawing's bounding box, so the document is nested in a 1024×1024 outer `<svg>`. Percentages then resolve against 1024, the spec's default, and no attribute is rewritten.
  - The final size is computed and checked against the limits before anything is rasterised.
- **Rendering:** resvg renders at a single zoom of at least one pixel per side, then sharp stretches to the exact size. A requested shape far from the drawing's (say 4096 × 2 for a tall SVG) never makes a sub-pixel or oversized intermediate; a zoom whose intermediate would pass the pixel limit is `result_too_large`.
- **Output:** a PNG keeps transparency; a JPEG is flattened onto `background` (default `#ffffff`) at `quality` (default 85).

## D75: Image limits and timeouts (2026-11-18)

- `IMAGE_PNG_MAX_BYTES`, `IMAGE_JPEG_MAX_BYTES` and `IMAGE_SVG_MAX_BYTES` default to 10 MiB, and `IMAGE_CONVERSION_TIMEOUT_MS` to 30 s (spec 2.2 §1.1). The byte cap on a result (100 MiB) is only a backstop; the pixel limit is the real bound.
- sharp gets its own timeout, one second before the pool's (minimum 1 s), so a slow encode usually stops cleanly with history `timeout` before piscina terminates the thread. resvg renders synchronously and can't be interrupted mid-render, so the pixel limit is what bounds it.
- `options` is a JSON object, at most 1 KiB like every field. `quality` (1–100) and `background` (`#RRGGBB`, stored lowercase) apply only to a JPEG result; `width`/`height` (1–4096) only to an SVG source. Unknown or inapplicable fields are 400.

## D76: Transformation history pages and their cursor (2026-11-18)

- **Routes:** `GET /api/transformations/history` (`transformations@history`; the user id comes from the session) and `GET /admin/users/{userId}/transformations/history` (`transformations@history_any`, checked by the guard before any lookup). Both are under `history_user`, 60 per user per minute.
- **Admin order:** after the guard, the path id is validated (D51: 1–128 safe characters, a valid non-UUID binds `null`, so it is an absent target, not a cast error), then the query, then the user lookup (404). An admin may read their own history through this route; spec 2.3 doesn't forbid it.
- **Query validation follows the permission**, as the user list does (D51). It refuses unknown and repeated parameters, empty values, `limit` outside 1–100, unknown `type`/`status`, and formats that aren't a registered source or target (so a new pair becomes filterable on its own). Times must be RFC 3339 with an explicit zone, a real calendar date, normalised to UTC milliseconds, with `createdAtFrom < createdAtTo`.
- **Paging:** `created_at DESC, id DESC`, keyset `(created_at, id) < (cursor)`, `limit + 1` rows of only the response fields, no OFFSET and no count. It walks `idx_transformations_user_created_at_id` backwards inside a transaction with `SET LOCAL statement_timeout = '2s'` like the user list. No snapshot boundary is needed: new rows sort before every cursor, so they can't appear in later pages.
- **The cursor isn't signed:** base64url JSON `{v: 1, createdAt, id, filters}`. Spec 2.3 asks for exactly this, unlike the user list's signed cursor (spec 1.7). A crafted position only positions a page of a history the caller may already read. Decoding demands canonical base64url, the exact key set, version 1, a millisecond UTC time, a lowercase uuid and a filter set equal to the current query's (every key, missing filters as `null`). Anything else is `400 invalid_cursor`.
- **Items:** spec 2.3 §1.3.4 without `userId`. `storageStatus` is `not_requested`, `hasStoredFile` `false` and `fileExpiresAt` `null` until spec 2.4 adds the columns (C19).
- **Audit log (spec 2.3 §1.5):** `transformation_history` with actor, scope (`self`/`admin`), the target only once found, the names of the filters used (plus `cursor`), limit, count, result or failure category, and duration. A read of 500 ms or more is a warning. Filter values and the cursor are never logged.

## D77: History retention (2026-11-18)

`TransformationRetention` deletes rows older than `TRANSFORMATION_HISTORY_RETENTION_DAYS` (default 90). It runs every 10 minutes outside tests, in batches of 500 through the new `idx_transformations_created_at`, at most 20 batches per sweep, and never overlaps itself. Spec 2.4 (C19) will delete a stored object before its row; until then rows have no objects.

## D78: Audit of C14–C18 against specs 1.6 and 2.0–2.3 (2026-11-18)

After C18 merged, the author asked for every checkpoint of the session to be checked against its spec again. Each section's rules (contract steps, the §1.4 error list, §1.5 logging, §1.6 non-functional requirements) were walked against the code and tests. Result: everything the specs require is implemented and tested, except one gap and one small difference recorded below. Everything else that differs from a literal reading is an explicit author choice or a recorded decision.

**Gap found (closed in C19, D79):**
- **Spec 2.2 §1.5 asks the conversion log to carry the image's final dimensions** ("input and result size, final sizes"). The `transformation` event logs byte sizes but not width × height. The image converter computes them (`ConvertedImage.width/height`), but the converter contract (D67) doesn't pass them back. Fix: an optional `width`/`height` in `ConverterOutcome`, validated in the worker and logged by the service. This is logging only; history (spec 2.3 §1.3.4) has no dimension fields.

**Small difference, recorded rather than changed:**
- **Admin and self deletion run the global last-manager check for every target** (`assertRbacManagerRemains()` after the roles are removed). Specs 1.6 §1.3.2 step 9 and §1.3.3 step 8 run it only when the target holds `rbac@manage`. While the invariant holds (at least one active holder exists), both give the same answer, because removing a non-holder can't remove the last holder. They differ only if the database already has no active holder, which no API path can produce (D45, D52). Then this code refuses every deletion with 409 rather than allowing ones that don't touch a holder.

**Deliberate readings, already decided (no change):**
- Spec 1.6: a confirm replay is answered before the session check (D57); a malformed receipt is 404 (D58); receipt user ids compare case-insensitively like ownership (D64, amending "exact match"); a malformed `Idempotency-Key` on confirm is checked after the guard (D57, following D51).
- Spec 2.0: history rows start once the pair is known (D65).
- Spec 2.1: single-key XML root, `rows/row` only for XML → CSV, values stay strings, octet-stream accepted, unparsable content is 400 rather than 415 (D70).
- Spec 2.2: oversize is 413, both SVG dimensions are exact, APNG is refused, `data:` URIs are refused (D73, D74).
- Spec 2.3: query validation follows the permission (D51 order); the cursor isn't signed (D76).

**Waiting for spec 2.4 (C19), as each spec allows:** `save=true` is validated but not acted on, `X-Save-Status` isn't sent, history storage fields are fixed (`not_requested`), and the eraser and retention don't touch stored objects yet.

## D79: Saving transformation results (C19, spec 2.4) (2026-11-19)

**Data.** `transformations` gets `storage_status` (`not_requested` | `pending` | `available` | `error`, default `not_requested`), `stored_file_key`, `stored_file_until`, `storage_attempts` (0–5) and `storage_next_attempt_at`. `ck_transformations_storage` fixes which columns go with which status (`pending`: key and next attempt; `available`: key and until; only a successful conversion can be anything but `not_requested`). `uq_transformations_stored_file_key` makes the key unique; `idx_transformations_storage_status_until` is the index spec 2.4 §1.6 asks for. The queue is the `pending` rows, with no task table (spec 2.4 §1.3.1).

**Keys.** 16 random bytes as hex (D55), also the name of the temporary copy. The key has no `.webp` suffix, so the photo orphan sweep (`StorageCleanup.sweep`, which only touches `*.webp` names) can never delete a stored result. Keep it that way. A key stays on an `error` row when a write was attempted, so retention and the eraser can still try to delete an object that may have landed unseen.

**Save flow.** After a successful conversion with `save=true`, `TempArea.keep()` copies the result to `<TRANSFORMATION_TEMP_DIR>/pending/<key>` (0700 directory, 0600 files). The history row is `pending` with that key. If the copy fails, the file is still returned and the row is `error` with no key. If the history insert fails, the copy is removed. `X-Save-Status` is sent on every successful response and only then; a refused or failed conversion saves nothing.

**Background write.** `TransformationStorageWorker` runs every 5 s (not in tests, and not when `STORAGE_WORKERS_ENABLED=false`), at most 20 rows per pass, claiming one `pending` row at a time with `FOR UPDATE SKIP LOCKED`. It holds the row lock through the storage call, as the photo cleanup does (D64), so the eraser and retention wait for a write in flight. A successful write sets `available` and `stored_file_until` (now + `TRANSFORMATION_STORED_FILE_RETENTION_DAYS`, default 90), and the copy is removed after the commit. If the commit is lost the next attempt writes the same key again.
- **Repeat writes are idempotent.** `ObjectStorage.write(key, bytes, contentType?)` now treats a key that already holds this write as `stored`: S3 maps its `412` (`IfNoneMatch: *`) to `stored`, and local storage accepts an existing regular file of the same size. Nothing is ever overwritten (D53 still holds); a different-size leftover stays `unavailable`.
- **Outage.** The port reports only `unavailable`, so a temporary and a permanent failure look alike. The row stays `pending` and is due again after 30 s × 2ⁿ; the fifth failed write makes it `error`. A missing temporary copy is `error` at once.

**Expiry.** `TransformationRetention` first clears expired files (`stored_file_until` passed): it deletes the object, then sets the row to `not_requested` with the storage fields cleared; the row stays in history. The enum has no "expired" value (spec 2.4 §1.3.4), so `not_requested` is the author-adjustable choice here. Then it deletes old rows as in D77, deleting each row's object first (`not_found` counts as deleted). A row whose object cannot be deleted stays, and the sweep ends. Downloads and history check `stored_file_until > now()` themselves, so an expired file is `404` and `hasStoredFile=false` before the sweep reaches it. With the defaults a row is gone after 90 days from `created_at`, before its file (90 days from `available`) would expire.

**User deletion.** `TransformationsEraser` locks a batch of the user's rows (100), deletes each stored object, then the rows, and removes any temporary copy. Unavailable storage keeps the rows and returns `retryable_failure` (`storage_unavailable`); the job retries.

**Download (spec 2.4 §1.3.2–1.3.3).**
- Own: `transformations@download`, then a lookup by item id **and the session's user**, so a foreign item is a `404` like a missing one. Admin: `download_any`, then the user (`404`), then the item among that user's. Both follow D51: a valid non-UUID id binds `null`.
- `404` for missing, unsaved, `error` and expired; `409 file_not_ready` for `pending`; `503` when the key has no object (a `storage_mismatch` log event, never a `404`) or storage is down.
- The response is the object stream: `Content-Type` from the target format (`csv`, `json`, `xml`, `yaml`, `png`, `jpeg`; anything else is `application/octet-stream`), `converted.<target format>`, `nosniff`, `Cache-Control: private, no-store`. No `Content-Length` is sent, so a size mismatch can never hang a client. Stream errors are replaced by a safe error as for photos.
- No rate-limit policy is added: spec 2.4 names none (only history reads have one, D76).

**History items** gain `storageStatus`, `hasStoredFile` (true only for an available, unexpired file) and `fileExpiresAt`. The key, path, bucket and attempt counters are never returned.

**Logs.** `transformation_storage` events with `action` (`save`, `download`, `delete`), `userId`, `transformationId`, `size`, `result` and `durationMs`; downloads add `scope` and `actorUserId`. Never the key, the name, the content or the bucket. The conversion log also carries `saveStatus`.

**Closes the D78 gap.** `ConverterOutcome` has an optional `width` and `height`; the worker keeps them only if both are positive integers, and the conversion log carries them. History has no dimension fields (spec 2.3 §1.3.4).

**Limits to know** (also in `docs/known-gaps.md`): the pending copy lives on the disk of the instance that served the request, so several instances need a shared `TRANSFORMATION_TEMP_DIR` (otherwise another instance's worker finds no copy and the save becomes `error`); the worker reads a whole result into memory for the Buffer-based port.

**C19 review (code review, Phase 3 range `22d2b8f...HEAD`).** Fixed in the `fix:` commit: (1) the old-rows sweep deleted up to 500 objects over the network inside one transaction; it now deletes at most 50 objects per batch (`OBJECT_BATCH`) and takes the rest in the next batch; (2) retention now honours `STORAGE_WORKERS_ENABLED=false` like the worker and the cleanup, so an isolated smoke test never sweeps a persistent bucket. Already recorded as limits: the per-instance pending copy and the eraser's unbounded run against the deletion lease (D64, known-gaps). Not C19 and left for the C20 audit: SVG text rendering builds `Resvg` twice per conversion, CSV formula cells and XML-illegal control characters, and an empty-CSV round trip. A 412 from S3 is accepted as `stored` without comparing bytes; the key is random (D55), so only an earlier attempt of the same write can hold it. `TRANSFORMATION_HISTORY_RETENTION_DAYS` below `TRANSFORMATION_STORED_FILE_RETENTION_DAYS` makes history retention end saved files early, as D79 says.

## D80: Final audit (C20) (2026-11-19)

The whole project was checked once more against `docs/specs/` after C19 merged.

**Checked, no change needed**
- **Routes:** all 43 routes named in the specs exist, and every controller route has exactly one access declaration (`@Public`, `@Internal`, `@RequirePermission`, or `@Receipt` with one pair).
- **Gate on `main`:** lint (no warnings), typecheck, build, `migration:check` (no drift), 1102 unit tests at 91.6% statements / 87.0% branches, all 22 e2e suites (676 tests).
- **Reviews:** `/code-review` and `/security-review` ran at the end of each phase (C1, C6, C11, C14, C19); the C19 pair covered all of Phase 3 (D79).
- **Dependencies:** `npm audit --omit=dev` reports three moderate findings, all in typeorm's nested `glob`/`minimatch` (a pattern-amplification issue). typeorm only evaluates our own entity and migration globs there, never request data, and CI fails only at `high`. Accepted until typeorm updates them.

**Fixed in C20** (found by the C19 code review, but belonging to C16/C17)
- **XML 1.0 can't carry most control characters** (not even as entities) or lone surrogates. JSON, YAML and CSV text containing them used to become an XML file that our own reader refuses. They are now `structure_mismatch` (400) at write time; tabs, newlines and non-BMP characters still convert.
- **The SVG size pass no longer scans system fonts.** Width and height come only from the document's `width`, `height` and `viewBox` (or the 1024-pixel viewport, D74), so text never changes them. Only the render pass loads fonts.

**Left as they are, deliberately**
- **CSV formula cells** (`=`, `+`, `-`, `@`) are written as given: spec 2.1 asks for a faithful conversion and the result is a download. Recorded since C16.
- **XML → CSV and XML → JSON trim leading and trailing whitespace** of element text (the parser's `trimValues`); whitespace inside a value is kept. This also keeps indented XML from adding padding to values.
- **A header-only CSV converts to `<rows/>`, which doesn't convert back** to CSV: D70 makes an empty `<rows/>` `structure_mismatch` because a CSV needs a header.

## D81: Fixes from the independent audit of the whole project (2026-11-19)

Six auditors walked `task.md` lesson by lesson (about 350 requirements). No high-severity gap and nothing the task forbids was found. These were fixed; D79 and D71 are amended here, not rewritten.

- **A storage outage no longer ends a save after five tries** (amends D79). Spec 2.4 §1.3.1: a temporarily unavailable storage keeps the row `pending`. The worker now retries every 30 s doubling to at most 15 minutes, and only after the save has waited a day (`STORAGE_RETRY_WINDOW_SECONDS`, the time its temporary copy is kept) does `unavailable` become `error`. `storage_attempts` still counts up to 5 only, so the migration is unchanged. A missing temporary copy is still `error` at once.
- **S3 uploads get time in proportion to their size:** 5 s plus 1 s per MiB, at most 5 minutes. A flat 5 s could never upload a result of tens of MiB.
- **A download that races retention or the eraser is 404, not 503.** When storage says the object is gone, the row is read again; if it no longer holds that key as `available`, the answer is `not_found` and no mismatch event is logged. A key that is still there with no object stays 503 `storage_mismatch`.
- **Local storage writes atomically:** the bytes go to a private `<key>.part-<random>` name and a hard link makes them appear under the key, which fails if it exists. A crash can leave a stray temporary name (never listed, never an object), not a half-written object that blocks every retry.
- **Rejected admin requests are logged** (spec 1.1 §1.5). `RbacAdminAuditInterceptor` logs `rbac_change` failures that happen before the service (validation 400, a malformed path id, an unavailable database on reads) with actor, operation, entity type, entity id, the loaded policy version and the result; never the body. What `change()` already logs is not logged twice.
- **The login resend 202 has the challenge fields only** (spec 1.2 §1.3.2); `confirmationRequired` stays on the login 202 and the 503 extras.
- **Role ids that differ only in letter case are a repeat (400)** instead of a missing role (404): the ids are lowercased before the uniqueness check.
- **XML numeric character references are decoded** (`&#65;` and `&#x41;` become `A`), amending D71: the parser now has `htmlEntities` on, which also decodes the fixed HTML name table (`&copy;`). There is still no DTD, so nothing can expand to more than one character, and `&amp;lt;` stays `&lt;`. A reference to a character XML 1.0 cannot hold (`&#0;`, a surrogate, past U+10FFFF) is `invalid_input`: the parser would have dropped it silently.
- **Tests added** for what the task lists but no HTTP test proved: 503 when the user lookup fails (protected route, refresh, no cookie on a failed login signing), the last `rbac@manage` holder over PATCH and a role replacement and two holders removing each other at once, a PNG/JPEG over its limit, a list cursor at 15 minutes, a repeated eraser, and the request id on conversion logs.

**Left as they are, by the author's choice:** the email's lowercase is enforced by the application, not by a database constraint; JSON integers beyond 2^53 lose precision and XML text is trimmed on read (D80). The guard-before-validation order, the rate limit before RBAC (D48, D50, D51), the 400 for content that doesn't match its extension (D70), the 415 for a non-multipart body, and the unconditional last-manager check (D78) are unchanged.

## D82: Issue #27 amends specs 1.2, 1.5 and 1.6 (2026-12-02)

Issue #27 found that a stolen session alone could change a user's email (and with it, every later login and recovery mail) or start deleting the account, and that an admin could write any user's email directly. The fix changes the contract the specs give, which the course allows "in agreement with the mentor"; the specs in `docs/specs/` stay verbatim. One PR (C21) carries all of it:

| Spec | Literal text | Now |
|---|---|---|
| 1.5 §1.3.1 | admin PATCH may set `email` (consumed as `admin_override`) | `email` is not a PATCH field: 400 for everyone (D85) |
| 1.5 §1.3.2 | `POST …/email-change` takes `newEmail` | `{ newEmail, password }` (D84) |
| 1.6 §1.3.1 | `POST …/deletion-challenge` has no body | `{ password }` (D84) |
| 1.2 §1.3.3 | claims `sub iss aud iat exp token_use` | plus `sv`, the session version (D83) |
| 1.2 §1.3.4 | refresh is not denylisted; a copy stays valid until its `exp` | still no denylist, but a version bump ends every earlier token (D83) |

The admin `DELETE /users/{id}` keeps its contract: it already needs `users@delete_any`, and the author chose not to ask for the admin's password there.

## D83: Session versions make sessions revocable without storing them (2026-12-02)

- **What:** `users.session_version integer NOT NULL DEFAULT 0` (`ck_users_session_version`, ≥ 0), signed into both JWTs as `sv`. The access check and refresh already read the user's row (`id, status`) on every request; they now also read `session_version` and refuse a token whose `sv` differs: `401 invalid_session`, log category `revoked`. No extra query, no token table, no `jti`, no denylist: the spec's "nothing is stored" holds per token.
- **Why per user, not per token:** "sign out every other session" is what an email change needs, and it is one integer. Revoking a single refresh token would need a stored id per token, which spec 1.2 rules out.
- **Access tokens too:** revoking only refresh would leave a stolen access cookie working for up to 15 minutes after the change. The access check already reads the row, so it costs nothing.
- **Email change confirm** bumps the version in the same `UPDATE` as the email, inside the existing savepoint, and signs a new pair with the new version **before commit**, as login confirm does (D43): a signing failure rolls the change back and the code can be tried again. The controller sets the new cookies, so the confirming client stays signed in and every other session ends. A refused confirm (`email_conflict`) rolls back to the savepoint and changes no version.
- **Deploy:** a token without `sv` reads as 0, the default, so nobody is signed out by the deploy, and the first bump revokes those tokens like any other. `sv` is a non-negative 32-bit integer; anything else is a `claims` failure.
- **Login and refresh** sign with the version from the row they already read (login's lookup and the confirm's locked row; refresh's check).

## D84: Step-up password before an email change or a deletion challenge (2026-12-02)

- **Where:** `POST /users/{id}/email-change` (`{ newEmail, password }`) and `POST /users/{id}/deletion-challenge` (`{ password }`). Not on resend or confirm: the challenge was authorized at the start, and confirm also needs the mailed secret. Not on the deletion `@Replay` path, which must work without a session (D57).
- **Order:** guard (session, CSRF, RBAC) → owner check (403 before anything else, as before) → body shape (400) → `StepUpAuth.verify()` → the flow's transaction. The password is checked **before** the transaction, so argon2 never runs under a row lock (D40). Inside the transaction, after the user lock, `assertCurrent()` checks that the stored hash is still the one verified: nothing changes passwords today, and it is one indexed comparison if something ever does.
- **Wrong password: `403 reauthentication_failed`** (new code), not 401. The session is valid; a 401 would tell a client to refresh and retry (spec 1.3 §1.3.3), and `invalid_credentials` belongs to login. A user without a hash (only a deleted one) is a wrong password.
- **Limit:** `reauth_failures`, 5 per user per 15 minutes, failure-only (D37): `consume()` before the hash, `release()` on success or on an undecided outcome (an outage). It is shared by both flows, so alternating them doesn't double the guesses. When it is used up, even the right password is `429` with `Retry-After`. Keyed by user, not IP: the attacker already holds the user's session.
- **Quotas:** a refused password opens no transaction, so it uses none of the 5-per-hour email quotas and issues no challenge.
- **Logs:** `step_up` events with `operation` and `result` (`success`, `failure`, `rate_limited`); the user id except for deletion operations (`logsIds()`, D62). Never the password; the e2e leak checks include it.
- **Input:** the password is taken exactly as sent (never trimmed, D40), must be a non-empty string of at most 128 code points (the login maximum), and is otherwise not checked against the policy.

## D85: No direct email writes; the old address is told (2026-12-02)

- **Admin email writes are removed, not restricted** (author's choice over a separate permission, a verified admin flow or protecting privileged targets). `email` left the PATCH whitelist, so it is `400 bad_request` like any unknown field, for admins and for self, before permissions are checked (the body shape comes first, as before). The only way to change an address is the owner's password plus a confirmed challenge. `admin_override` stays in the `challenge_consumed_reason` enum (dropping a Postgres enum value needs a type rebuild) and is no longer produced. The audit interceptor still logs `email` as an attempted field name, which shows refused attempts.
- **Notices to the current address, best effort** (author's choice over an outbox):
  - `email_change_requested` after the challenge mail to the new address is sent, so the owner has the 10-minute challenge window to react;
  - `email_changed` after the confirm commits, saying other sessions were signed out.
  
  Neither holds a link, a code or the new address (whoever reads the old mailbox learns nothing useful), and both state the time in UTC. A send failure is logged (`email_change_notice`, `unavailable`, never the address) and the request still succeeds: answering 503 after the change committed would make a client retry a done change. Resend sends no second warning.

## D86: PR #28 review fixes (2026-12-02, amends D84, D85)

`/code-review medium main...HEAD` on PR #28 raised two important findings and four nits; `/security-review` found nothing at the reporting bar.

**Fixed:**
- **Secrets mailed to the old address die with it.** Confirming an email change bumped the session version but left the user's open `login` and `deletion` challenges alone, and those were mailed to the old address. With login confirmation on, whoever held the old mailbox could still use a pending login code or link and get a fresh pair at the new version. The confirm now consumes both as `replaced` in the same savepoint (an `email_conflict` rolls that back too), so they answer `400 invalid_challenge`.
- **Notices are not awaited** (amends D85). The response, which carries the new cookies on confirm, waited for SMTP up to the mail timeout while the old cookie was already revoked. `notify()` now runs without `await`; it catches its own failures and never rejects.
- **The step-up slot is released exactly once** (amends D84). A failed release after a right password was retried in the `catch`, and a second release could drop another attempt's counted hit. The release now sits outside the `try`; if it fails, the slot stays used.
- **A lost notice logs the mail failure reason** (`MailUnavailableError.reason`, the safe category of D34), not `error.name`, which was always `Error`.

**Not changed:**
- A login or refresh that reads the version just before an email change commits signs a pair with the old version; that session ends on its next request. It fails closed.
- The password is checked before the in-transaction refusals (existing job, cooldown, quota), so such a request still costs one argon2 run. Those checks need the transaction and its locks, and argon2 must not run under them (D40, D84).

## D87: Second review round on PR #28 (2026-12-02, amends D83, D85, D86)

The re-run of `/code-review medium main...HEAD` found one issue that predates the PR and six nits; `/security-review` again found nothing at the reporting bar.

**Fixed:**
- **A block bumps the session version** (amends D83). Blocking ended sessions only through the status check, so an unblock brought back every token from before the block, a stolen 30-day refresh token included. The status `UPDATE` to `blocked` now also runs `session_version = session_version + 1`. Unblocking doesn't bump; the user signs in again. This predates the PR, but the session version made it a one-line fix.
- **The "change requested" warning doesn't depend on the challenge mail** (amends D85). It was sent only after the challenge mail went through, but a challenge kept after an SMTP failure (503) can be resent and confirmed later, and resend sends no warning. It now goes out once the challenge is committed, whatever its own delivery does; a refused start (cooldown, quota, conflict) still sends none.
- **A failed release doesn't fail a right password** (amends D86). The success-path `release()` is caught and logged (`step_up`, `release_failed`); the slot stays used, which only makes the limit stricter.

**Documented, not changed:**
- **Refresh racing an email-change confirm.** A refresh that read the version just before the confirm committed can answer after it and set cookies at the old version, which are revoked at once: the confirming client is signed out and signs in again. It fails closed, like the login race in D86. Locking the row in refresh would serialize every refresh behind writes to the user for a rare, harmless race.
- **`replaced` also marks challenges ended by an email change.** The open `login` and `deletion` challenges consumed at confirm (D86) get `replaced`, though no newer challenge of their kind exists. Every refusal they produce (`400 invalid_challenge`) is the right one, and a dedicated value would need a rebuild of the `challenge_consumed_reason` enum. `docs/invariants.md` lists the reuse.

**Left as they are:** the PATCH audit interceptor still names an attempted `email` field (D85: refused attempts stay visible); the test helper `accessFor()` signs at version 0, which is right for the fresh users it serves.

## D88: cross-spawn overridden to 7.1.2 before its two-week buffer (2026-12-02, exception to D36)

On 2026-11-28 a critical advisory (GHSA-ghv9-86vm-4v8m / CVE-2026-137199: command injection when spawning Windows batch files) hit `cross-spawn` ≤ 7.0.6, which typeorm pulls in through `glob → foreground-child`. Both `npm audit --audit-level=high` and the Trivy image scan fail on it, for `main` as much as for any branch.

It isn't reachable here: the image is Linux, and glob uses `foreground-child` only in its CLI, which the app never runs. The fixed releases (7.1.0–7.1.2) were four days old, short of the two-week buffer D36 keeps against a compromised or broken release. The author chose to take the fix now rather than allow-list the advisory until the buffer passes: `package.json` has `"overrides": { "cross-spawn": "7.1.2" }`. 7.1.2 has the same three dependencies as 7.0.6 and no install script for registry installs. The override can go once typeorm's own range resolves to a fixed version.

The rule stays: a security fix may skip the buffer only when the advisory fails CI, with a decision entry like this one.

## D89: Issue #26 amends specs 1.2 and 1.3: sessions are stored (2026-12-02)

Issue #26: logout only cleared cookies, refresh left the used token valid for its 30 days, and only blocking or deleting a user ended a session on the server. Fixing it means storing session state, which spec 1.2 rules out ("refresh sessions are not stored on the server", "do not add it to the denylist", no `jti`). The course allows the change in agreement with the mentor; `docs/specs/` stays verbatim. What changes against the literal text:

| Spec | Literal text | Now |
|---|---|---|
| 1.2 §1.1, §1.3.4 | sessions are not stored; a used refresh stays valid until its `exp` | one `auth_sessions` row per login (no token stored); refresh rotates (D90, D91) |
| 1.2 §1.3.3 | claims without `jti`; refresh cookie `Path=/auth/refresh` | plus `sid` (and `gen` on refresh), still no `jti`; refresh cookie `Path=/auth` (D92) |
| 1.2 §1.3.5 | logout doesn't touch the refresh token on the server | logout revokes the session (D92) |
| 1.3 §1.3.1 step 4 | the access check reads only the user's `id` and `status` | it also reads the session the token names (D90) |

## D90: Server-side sessions (2026-12-02)

- **Table `auth_sessions`**, one row per login: `id` (the token's `sid`), `user_id`, `refresh_generation`, `created_at`, `last_used_at`, `expires_at`, `revoked_at`, `revoked_reason` (`logout`, `reuse_detected`). No token, hash of a token, IP or user agent: the row only says whether the session is live and which rotation step is current. `(sid, gen)` does what a `jti` would, without storing a secret.
- **Login** (direct and confirm) creates the row in a transaction and signs the pair before commit, so a signing failure leaves no row. Confirm creates it only after winning the challenge claim (D94). `AuthSessions` (`src/modules/auth/auth-sessions.ts`) owns every write to the table.
- **The access check** stays one query: the user (`status`, `session_version`) `LEFT JOIN` the session the token names. A missing, revoked or expired session is `401 invalid_session`, logged as `revoked`. So a logout or a reuse revocation ends the access token on its next request, not 15 minutes later. The verified `sid` goes on `request.authSessionId`.
- **Lock order** gains a step: policy → user → challenge → **session** → job. Refresh locks the user row `FOR SHARE` (different devices don't wait for each other) and then the session `FOR UPDATE`. Because a block or an email change holds the user row `FOR UPDATE`, a refresh that overlaps one waits and then sees the bumped version: the race D87 documented is gone.
- **Email-change confirm** advances the caller's own session one generation (`AuthSessions.advance()`) and signs the new pair with it, so the confirming device keeps its session while the version bump ends every other one. If that session ended meanwhile, the confirm rolls back with `401`.
- **`session_version` stays** as the "every device" switch (email change, block, D83, D87); session rows are the per-device one. Anonymization deletes the user's rows, through the `sessions` eraser (D94). `AuthSessionRetention` deletes rows revoked or expired more than 30 days ago, every 10 minutes in batches of 500 (at most 20 per sweep), not in tests.

## D91: Rotation and reuse detection (2026-12-02)

- A refresh token carries `gen`. Only the session's current `refresh_generation` rotates: the row moves one step on, `last_used_at` and `expires_at` (30 days) are reset, and the new pair carries the new `gen`. The used token is spent.
- **Reuse:** a token with an older generation is a copy of a spent token; someone kept it. The whole session is revoked (`reuse_detected`), so the newest token, held by either the owner or the thief, stops working too and the owner has to sign in again. The revocation is returned as an outcome and commits; the answer is `401` and a `refresh` warning with category `reuse_detected`.
- **Parallel tabs:** two tabs refreshing with the same cookie at once would look like reuse. The previous generation, used within `REUSE_GRACE_SECONDS` (10 s) of the last rotation, is a `401` (`concurrent_refresh`) **without** revocation: the browser shares one cookie jar, so the tab that lost already has the winner's cookies. Two generations back is reuse even within the window. The trade-off (a thief replaying within those 10 s isn't caught) is in `known-gaps.md`.
- A generation from the future can't come from us; it is refused as `invalid`, without revoking.

## D92: Logout revokes, and the refresh cookie moves to /auth (2026-12-02)

- Logout reads the refresh cookie, or else the access cookie, verifies its signature and claims **ignoring expiry** (an expired token still names its session authentically), and revokes that session (`logout`). A missing, forged or foreign token revokes nothing. The answer is always `204` with both cookies cleared, as spec 1.2 §1.3.5 says. A database outage is logged (`logout`, `unavailable`) and still answers `204`, because the cookies are cleared either way; a bug still reaches the error filter.
- **Cookie path:** the refresh cookie was `Path=/auth/refresh`, so browsers never sent it to `/auth/logout`, and the access cookie is gone 15 minutes after it was set: after that, logout couldn't name the session. It is now `Path=/auth`, which also reaches `/auth/login` and `/auth/register` (harmless: they don't read it). A browser keys cookies by name and path, so logout also clears the old `/auth/refresh` cookie. Login doesn't, so a browser that still holds it sends it first to `/auth/refresh` and gets `401` until it logs out once (D94).
- CSRF is unchanged: logout is a public write checked by the guard.

## D93: Tokens from before sessions stop working (2026-12-02)

`sid` is a required claim, so every token signed before this release fails verification (`claims`) and everyone signs in once more. The alternative, adopting a token without `sid` into a new session on its first refresh, would keep the old 30-day refresh tokens usable and un-revocable for their remaining lifetime, which is the problem issue #26 is about. The migration creates an empty table; no backfill is possible, since no tokens were stored.

## D94: Session fixes from the PR #29 review (2026-12-02)

From the `/code-review` of PR #29 (findings 2, 4, 5 and 6; the rest are below):
- **Login confirm** creates the session row only after it wins the challenge claim. Before, a confirm that lost the race to a parallel one still committed its row: no token named it, so it was harmless, but it lingered until retention. Signing still happens before commit, so a signing failure rolls the claim back and the code can be tried again (spec 1.2 §1.3.2).
- **Sessions are erased by an eraser**, `AuthSessionsEraser` (owner `sessions` in `USER_DATA_OWNERS`), not by a hard-coded `DELETE` in the worker's final transaction. That is the rule every module with user data follows (D61), and it also restores the lock order: the final transaction locked the job row and then wrote session rows (job → session, against policy → user → challenge → session → job). The eraser is one `DELETE` guarded by the user's status (`deleting` or `deleted`), so a job/user mismatch never signs a live user out; it is a no-op then, and the final transaction refuses such a job anyway. No session can appear between the eraser and the final transaction: login and the access check refuse a `deleting` user.
- **Logout is rate limited** (`logout_ip`, 30 per IP per minute, the refresh number): since issue #26 it writes to the database. Applied in code since D95, so the cookies are always cleared.
- **Not changed** (the author's call): a refresh that loses a parallel race still answers `401 invalid_session` like a dead session (D91). A client must not answer a refresh `401` with a logout without retrying once, or it revokes the session the other tab just renewed. The stale `/auth/refresh` cookie a returning browser may still hold is not expired by login (finding 1); D92's note that a refresh re-sets it is wrong for that case, and logging out once clears it.

## D95: Fixes from the second PR #29 review (2026-12-03)

- **A limited logout still signs the browser out.** D94 put `logout_ip` on the route, so over the limit the guard answered `429` before the handler cleared the cookies: many users behind one office IP, or one client looping on logout, could leave the next user signed in, against spec 1.2 §1.3.5 ("always 204"). The policy is now `custom` and limits only the revocation: `SessionService.logout()` takes a slot when a token names a session, and over the limit it logs `logout` / `rate_limited` and skips the write. The answer is `204` with the cookies cleared either way; the session ends at its own expiry, like the outage case. Logouts that name no session count nothing.
- **An email confirm whose session ended is logged.** If the caller's session is revoked between the access check and the confirm, `advance()` finds nothing. That used to throw inside the savepoint and roll back the whole transaction, with no `email_change_confirm` line. It now rolls back to the savepoint (the email, the version bump, the claim and the consumed challenges go with it, so the code stays usable) and returns a refusal, `invalid_session` / `session_ended`, logged as `result: refused` with its reason. Refusals now log their safe reason constant.

## D96: Issue #25 adds password change, forgot password and an admin reset (2026-12-03)

Issue #25: once registered, a password could never change. There was no route to change it, to recover a forgotten one, or for an admin to force a reset, and the only write to `password_hash` was registration's. The specs (1.0–1.6) don't define any of these routes, so this is an addition to the contract, made in agreement with the mentor like D82 and D89; `docs/specs/` stays verbatim. One PR (C23) adds:

| Route | Who | Answer |
|---|---|---|
| `POST /users/:userId/password` `{ currentPassword, newPassword }` | the owner (`users:update`, self only) | `204` and a new cookie pair |
| `POST /auth/password/forgot` `{ email }` | anyone | the same `202` for every email (D97) |
| `POST /auth/password/reset` `{ token, newPassword }` | anyone with the link | `204`, not signed in (D97, D100) |
| `POST /admin/users/:userId/password-reset` | `users:update_any` | `202 { emailSent }` (D98) |

- **One write for every password change, `PasswordWriter.replace()`:** in the caller's transaction, after its user lock, it sets the new hash and bumps `session_version` in one statement, so every token signed before it fails from the next request on (D83). It then consumes the user's outstanding `login`, `email_change`, `deletion` and `password_reset` challenges as `replaced`: a pending login was opened with the old password, and an email change or deletion with its step-up (D84). New passwords follow the registration policy and are hashed before the transaction (D40). A new password equal to the old one is allowed: refusing it would cost a second argon2 check and protects nothing the step-up doesn't.
- **Change:** the D84 order: owner check, body, current password through `StepUpAuth` (403 `reauthentication_failed`, the shared `reauth_failures` limit), then the new hash; under the lock, `assertCurrent()` and the write. The calling session moves one step on (`advance()`) and is re-signed before commit, as after an email change (D83): other devices are signed out, this one isn't. If that session ended meanwhile, the whole change rolls back with `401`.
- **Notices:** a change and a reset send the account address a best-effort `password_changed` notice (D85): no link, code or password, and a pointer to "Forgot password" if it wasn't them.

## D97: Forgot password reveals no account (2026-12-03)

- **A fifth challenge scenario, `password_reset`:** its own table and HMAC key `PASSWORD_RESET_HMAC_KEY`, through `ChallengeEngine` like the others (10-minute TTL, 60 s cooldown, one outstanding challenge per user). It is **always a magic link** (D100); the link opens `/auth/password/reset`.
- **Forgot answers one fixed `202` for every email,** `{ confirmationRequired, method, expiresInSeconds, resendAfterSeconds }`, and **no challenge id**: an id is something an attacker can compare between two answers, and a real account's id stays the same within the cooldown while any decoy would not (the first version did this; D99). The link carries its own id.
- **The answer goes out before any lookup.** The work runs after it (`setImmediate`): lock the user by email; an active account without a mail in the last 60 s and within its budget (`password_reset_emails`, 5 an hour) gets a new challenge, which replaces the previous one, and its mail. So a real account does no more work before answering than an unknown one, a cooldown or an exhausted budget just sends nothing (a `429` or `503` only real accounts could get would reveal them), and asking again after 60 s is the resend: there is no separate resend route. A failure is logged by category (`password_reset_mail`), never with the address.
- **Reset** takes `{ token, newPassword }`. The new password is hashed first, before the token is looked up, so an unknown token costs as much time as a real one. Every refusal (unknown, wrong, expired, replaced, a user no longer active, a lost claim) is the same `400 invalid_challenge`; the log keeps the reason. A success writes through `PasswordWriter` (D96), ends every session, and answers `204` **without** cookies: the user logs in with the new password, so login confirmation (when on) stays the only way to get a session.
- **Limits:** `password_forgot_ip` (10 per IP per hour; each request may send a mail), `password_reset_ip` (30 per IP per minute, the login number), and `password_reset_emails` (above). None is in the specs; each cites this entry.

## D98: An admin reset makes the user choose a new password (2026-12-03)

- `POST /admin/users/:userId/password-reset` needs `users:update_any`, checked by the guard before the user is looked up. The path id follows D51 (a valid non-UUID id is an absent target, `404`). Only an `active` user can be reset (`409` otherwise): a blocked user can't log in anyway, and resets after an unblock through forgot.
- **The admin never sees or picks a password.** In one transaction under the user lock, the password is replaced by the argon2 hash of 32 random bytes that are thrown away, so the old password stops working (someone who stole it can't just log in again). The write goes through `PasswordWriter` (every session ends, open challenges are consumed), and a new `password_reset` challenge is issued for the user's own address.
- The answer is `202 { emailSent }` with no challenge id: only the mailbox owner can finish the reset, with the link. The event `password_admin_reset` logs the stored user id, not the path text. The reset is committed before the mail, so a lost mail is `emailSent: false`, not an error; the user can still use forgot. It never logs the address. `password_admin_reset_user` limits an admin to 30 resets an hour.

## D99: Fixes from the PR review of issue #25 (2026-12-03)

From the `/security-review` and `/code-review` of the branch (all seven findings):
- **Account enumeration through the challenge id.** Forgot returned a fresh random decoy id for an unknown email but the outstanding challenge's id for a real account within the cooldown, so two requests in a row told them apart. Forgot now returns no id at all, and a code is entered with the email (D97).
- **The admin reset couldn't be finished by OTP.** The mail had only the code, and reset wanted a `challengeId` the user never got. Keying the code by email fixes it; the e2e test now finishes from the mail alone.
- **Timing.** A real account did several more queries and writes before forgot answered. The answer is now built before any lookup, and the work runs after it.
- **`{ "token": null }` was a 500.** `@IsOptional()` skips validation for `null`, and the variant checks read `null` as sent. `@Omittable()` (`src/modules/auth/dto/omittable.ts`) validates `null`, so it fails as `400 validation_failed`; login and registration confirm had the same bug and use it too.
- **Change password had no limit on successful calls** (two argon2 hashes each): `password_change_user`, 10 per user per hour.
- **The admin-reset log named the target by its path text,** which can differ in case from the stored id (D51); it now logs the locked row's id.
- **`updated_at`:** the reviewer read CLAUDE.md as requiring `now()`, but most `users` writes use `clock_timestamp()`, which is right after a lock wait (D54). The rule in CLAUDE.md now says so; the code is unchanged.

## D100: Password reset is link-only, and the second review's fixes (2026-12-03)

From the second `/code-review` of PR #30 (all six findings):
- **Reset by link only.** With D99's `{ email, code }`, anyone who knew an address could guess the 6-digit code (5 tries per challenge, a new challenge every minute up to 5 an hour: about 25 guesses an hour, no password needed), and a stranger's 5 wrong codes used up the owner's challenge. A link's token is 32 random bytes and has no attempt counter to exhaust, and the admin reset's mail needs nothing else. So `password_reset` always issues a magic link, `PASSWORD_RESET_METHOD` is gone, and reset takes `{ token, newPassword }`; a body with a code is `400 validation_failed`. Login, email change and deletion keep their configurable method: each of those starts from a password or a session, which a reset can't.
- **An email change ends open reset links.** Confirming one consumed the open login and deletion challenges, whose secrets went to the old address, but not the new reset link: whoever held the old mailbox could still set the password for 10 minutes. It now consumes `password_reset` too.
- **A block ends every open challenge,** reset and deletion included, as `user_inactive`, so none survives an unblock (the known-gaps entry that said a reset link "can't be used anyway" held only while the block lasted).
- **Forgot work runs after the answer, so shutdown waits for it.** `PasswordResetService.beforeApplicationShutdown()` awaits the pending work, which Nest runs before any module closes the database, so a deploy doesn't drop a mail already promised.
- **A database failure in forgot is no longer logged as a lost mail:** it is `password_forgot` / `failed` with the database category (an error), apart from `password_reset_mail` / `unavailable`. The admin reset reports `emailSent: false` only for a mail failure; any other error surfaces.

## D101: Issue #24 rate limits conversions (2026-12-03)

Issue #24: `RATE_LIMIT_POLICIES` covered login, registration, profiles, lists, history and deletion status, but not the two conversion routes. A few signed-in users could each send 10 MiB files as fast as they liked, keep the two worker threads busy, fill the queue (so every user's conversions ran out of time with 504) and fill the temp area with results and pending copies. Specs 2.0–2.2 name no limit and no `429` for conversions, so this is an addition to the contract, made in agreement with the mentor like D82, D89 and D96; `docs/specs/` stays verbatim.

- **Two policies, from config:** `conversion_user` (10 per user per minute, `CONVERSION_RATE_LIMIT_USER_PER_MINUTE`) and `conversion_ip` (30 per IP per minute, `CONVERSION_RATE_LIMIT_IP_PER_MINUTE`), the numbers the issue proposed. Over either is `429 too_many_requests` with `Retry-After`. They are configurable because the e2e suites convert dozens of files with one user, and so that a deployment can size them to its pool.
- **One budget for text and image.** Both `POST /api/convert` and `POST /api/images/convert` declare the same two policies, so they share their counters: they share one worker pool, and splitting the budget would double what one user can queue. The `GET …/formats` lists stay unlimited (no file, no worker).
- **Every request counts**, not only successful conversions: receiving and refusing a 10 MiB upload costs about as much as converting it. Requests refused by the limit itself are not counted (D29).
- **Where:** in the authorization chain, like every route limit: session → CSRF → user limit → IP limit → RBAC (D48, D50). So a `429` comes before the body is read and writes no history row (D65), and a user without the permission who is also over the limit gets `429` rather than `403`, as on every other limited route.

## D102: A full conversion pool turns work away before it starts (2026-12-03, amends D67)

D67 let piscina queue up to threads² tasks (`maxQueue: 'auto'`) and mapped a full queue to `converter_failed`. That refusal came only after the whole upload was on disk, wrote an `error` history row, and queued tasks spent their own 30 s timeout waiting.

- **Slots per instance:** at most `TRANSFORMATION_WORKER_THREADS + TRANSFORMATION_QUEUE_SIZE` conversions run or wait at once (default 2 + 2). That is a shorter queue than D67's threads² (2 + 4 with two threads, 8 + 64 with eight): a conversion that would wait behind many others mostly runs out of its 30 s anyway, so a quick `503` with `Retry-After` serves the client better than a late `504`. It doesn't grow with the thread count; raise `TRANSFORMATION_QUEUE_SIZE` with the threads if needed. `TransformationPool` counts the slots (`ConversionSlots`), and piscina's `maxQueue` is set to the queue size. If piscina refused a task anyway, that stays D67's `converter_failed` (503 with an `error` row).
- **Checked twice in `TransformationService.handle()`:** before the upload is read (a full pool doesn't even receive the file), and again right after it, when a slot is taken for the conversion. The slot is given back once the result is opened, whatever happens. **An upload doesn't hold a slot:** if it did, a few clients sending slowly could keep every slot and block everyone else.
- **The answer is `503 conversion_busy` with `Retry-After: 5`**, a new code. `503`, not `429`: the client didn't do anything wrong; the instance is out of capacity, whoever is asking. It writes no history row (no conversion started, D65) and logs one `transformation` event with `result: busy`, the user id and the type.
- The timeout still includes queue time (D67), but at most `TRANSFORMATION_QUEUE_SIZE` conversions can be waiting.

## D103: Fixes from the PR review of issue #24 (2026-12-03, amends D102)

`/code-review medium main...HEAD` found four issues, all fixed; `/security-review` found nothing.
- **A busy refusal spent the client's rate-limit budget.** The guard counts `conversion_user` and `conversion_ip` before `handle()` runs, so a client that obeyed `Retry-After: 5` during a minute of saturation used up its 10 conversions on `503`s and was then `429` after the pool freed up. `handle()` now gives both hits back (`RateLimiter.release()`) when it answers `conversion_busy`; a failed refund is ignored, and the hit leaves its window on schedule. Every conversion route therefore must declare those two limits (CLAUDE.md), the test probe route included.
- **D102 claimed the default capacity was unchanged.** It is smaller than piscina's `auto` queue (threads²); D102 now says so and why.
- **D102 called piscina's `maxQueue` a backstop that maps to `conversion_busy`.** It doesn't: a refusal by piscina itself is still D67's `converter_failed`. The comment and D102 now say that, rather than the code pretending otherwise.
- **A unit test depended on `/tmp/area/out` not existing** on the machine; it now uses a fresh random path.

## D104: One user gets at most one conversion slot at a time (2026-12-03, amends D102)

After D101–D103, one user within their 10 a minute could still start about eight 30 s conversions a minute: enough to keep every slot of an instance (2 threads + 2 queued) taken, so everyone else got `503 conversion_busy`. The issue said "a few users can saturate CPU"; with a pool this small, one could.
- **A per-user share:** `ConversionSlots` also counts slots per user, at most `CONVERSION_MAX_CONCURRENT_PER_USER` (default 1) per instance. Filling an instance now takes as many users as it has slots. A user who wants several results sends them one after another; nothing in the specs asks for parallel conversions by one user.
- **Checked where the pool is checked (D102):** before the upload is read and when the slot is taken. The user's own limit is reported first.
- **The answer is `429 conversions_in_progress` with `Retry-After: 5`**, a new code: unlike a full pool, it is the caller's own doing, so `429` rather than `503`. Like a busy refusal it writes no history row and logs `transformation` / `user_busy` with the user id and type. Unlike one, it keeps the conversion limits' hits (D106).
- The count lives in one process, like the slots. With several instances a user gets one slot on each.

## D105: Saved copies waiting for storage have a quota (2026-12-03)

`save=true` keeps a copy of the result (up to the direction's output limit, 50 MiB) in the temp area's `pending/` until the worker writes it (spec 2.4, D79). If storage is down that is up to a day (D81). The rate limit only slowed how fast copies piled up, about 500 MiB a minute per user.
- **Two limits, read from the `pending` history rows** (`PendingQuota`): `TRANSFORMATION_PENDING_MAX_BYTES_PER_USER` (100 MiB, two of the largest results) and `TRANSFORMATION_PENDING_MAX_BYTES` (1 GiB, everyone together). One query sums `output_size` over `storage_status = 'pending'`, served by `idx_transformations_storage_status_until`, so no migration. The rows are the queue (D79), so they are the true measure, also for instances that share `TRANSFORMATION_TEMP_DIR`.
- **Over a limit, the conversion still succeeds.** The file is returned and the save ends as `X-Save-Status: error` with no key, the answer spec 2.4 already gives when no copy can be made. No new code, no new status. A quota that can't be read (the database) does the same. The `transformation` log line says why: `saveError` is `quota`, `quota_unavailable` or `copy_failed`; it is not stored.
- **Not exact under concurrency:** conversions finishing at once can all pass the check. A user can exceed their limit by their share (D104) times the largest result on each instance, and the total by every slot of every instance; an atomic reservation would need a lock on every save, which this doesn't justify. The query runs under a transaction-local 2 s `statement_timeout`, like the list queries, because it runs while the user's slot is held; a timeout counts as `quota_unavailable` (D106).
- **A few users can fill the total:** 1 GiB is ten users' worth. While storage is slow or down, eleven users who fill their quota make every other save `error` until the worker catches up (logged as `saveError: quota`). That is the point of a total: the disk stays bounded, and conversions themselves still succeed. Size `TRANSFORMATION_PENDING_MAX_BYTES` to the disk, not to the user count.
- The limits count copies waiting for storage, not stored files: those live in object storage and leave with retention (D79).

## D106: Fixes from the second PR review of issue #24 (2026-12-03, amends D103, D104, D105)

`/code-review medium 2b7ae0f...HEAD` (D104–D105) found one bug and five nits, all fixed; `/security-review` found nothing.
- **Refunding a `user_busy` refusal let one user upload without limit.** All of a user's simultaneous requests pass the early check, each upload is read, one converts, and the rest were refused with their hits given back (D103), so the minute's budget never ran out. Only a full pool (`busy`) gives hits back now: the instance's capacity isn't the caller's doing, their own conversions in progress are.
- **The quota query could hold a slot for as long as the database stalls:** it now runs under a transaction-local 2 s `statement_timeout` (D105).
- **D105's overshoot bound held only on one instance;** it now says per instance, and that the total can overshoot by every slot. Known-gaps and D105 also record that a few users can fill the total.
- **The persistent `app_test` keeps every suite's pending rows** (the workers are off in tests), so the global total would eventually refuse saves in later runs. `.env.test` sets it to its maximum; the e2e quota test uses the per-user limit with a fresh user.
- **The e2e busy tests slept 300 ms** and assumed the hanging conversion had its slot by then; they now poll `TransformationPool.check()` until it has.

<!-- Generated from private documentation source. Do not edit directly. Source SHA256: 954526c629c36aa0cfb0cc5faeb4a9b17d37c0fcd33fb54291a54703a4196828 -->

# gd-clerk

Godot 4.7 add-on for Clerk email-code sign-in and sign-up. The `GdClerk` API supports both web and native builds. Web exports from this source include the official `@clerk/clerk-js@6.50.1` browser bundle. Native builds call the Clerk Frontend API over HTTPS.

Published releases keep the SDK version they shipped with. Check `javascript/clerk/VENDOR.json` in your installed add-on to see which version it includes.

Install with gdam (`addons."aviorstudio/gd-clerk" = {tag = "v0.3.2"}` in `gdam.toml` with a TOML-aware gdam client), by copying `addon/` into a Godot project, or by unzipping a release's `@aviorstudio_gd-clerk.zip` at the project root. The ZIP contains the 36 add-on files in `package-allowlist.toml`, including Godot `.uid` files and the pinned Clerk same-directory bundle, plus `PACKAGE_MANIFEST.json`. Enable the `GdClerk` plugin to add the optional `GdClerk` autoload and the web export injector. The script can also be instanced without the plugin. On native platforms it must be inside the scene tree because requests run as child `HTTPRequest` nodes.

## Platforms

Web exports load the browser SDK, which owns cookies and persistence. Native builds send the same email-code flow to `https://<frontend api>` with `_is_native=true` and `Clerk-API-Version: 2026-05-12`; the instance's **Native API** must be enabled in the Clerk dashboard (Configure, Native applications), otherwise every call fails with `ERROR` / `CONFIG` and phase `native_api_disabled`. The native path does not run CAPTCHA. The publishable key is never sent over the network on either platform. Results, error keys and phases are the same on both platforms, so a consumer needs no platform branches beyond configuration.

## Configuration

`ClerkConfig` is a resource with public `publishable_key` (`pk_test_` or `pk_live_`), `frontend_api` (the exact `https://` origin encoded by that key) and `allowed_origins` (web only). Two runtime-only fields are never serialized: `revoke_session`, the consumer's remote revoke callback, and `credential_store`, a credential adapter in the `aviorstudio/gd-session` shape.

On native the Frontend API host must be `clerk.<domain>` or `<slug>.clerk.accounts.dev` and must match the publishable key. `allowed_origins` is ignored.

The native backend holds the Frontend API client token for this device under the key `client_token`, through a credential adapter in the `aviorstudio/gd-session` shape: `read_value(key)` and `write_value(key, value)` each return an object with `status` (`0` is OK, `1` is NOT_FOUND) and `value`. The default is gd-session's process-memory adapter, so a session lasts until the game exits. To restore sessions across launches, supply an adapter backed by the OS keyring (subclass gd-session's `credential_adapter.gd`); the addon never writes that token to disk itself, and it matches the adapter by those two methods rather than by class, because the game's copy of gd-session may not be this addon's copy. The token is kept after sign-out so the next sign-in reuses the client. It is cleared only when the Frontend API rejects it during session restore in `configure` (401 or 404) or returns an empty `Authorization` header; a rejected session elsewhere is reported as `SESSION_EXPIRED` and leaves the stored token in place.

gd-clerk declares `aviorstudio/gd-session` as a dependency in its source `gdam.toml`; `gdam install` installs it beside gd-clerk (or nested under it when the project pins a different tag) and generates the `.gdam/deps.gd` through which gd-clerk reaches it.

## API

`configure(ClerkConfig, done)` validates the configuration. On web it loads the browser SDK. On native it returns `CONFIGURED` immediately with phase `native_signed_out` when no client token is stored; with a stored token it calls `GET /v1/client`, restores the last active session (`native_restored`, `session_changed` reports `signed_in`), or forgets a rejected token (`native_token_rejected`). A network failure during restore is `ERROR` / `NETWORK` and configure can be retried.

`begin_email_code(email, mode, done)` takes `0` for `SIGN_IN` and `1` for `SIGN_UP`. Sign-in never creates an account. On native, sign-in creates a sign-in attempt, picks the `email_code` first factor and prepares it; sign-up creates a sign-up attempt and prepares email verification. `CODE_SENT` means the code was requested. A sign-in that needs a second factor, device trust or another unsupported step is `NEEDS_MORE_STEPS` / `UNSUPPORTED_CHALLENGE` (phase `status_challenge` or `missing_factor`), as is a sign-up that still reports missing requirements after verification. A begin while a session is active is `ERROR` / `UNKNOWN` ("A session is already present.").

`complete_email_code`, `resend_email_code`, and `cancel_email_code` continue or stop that one attempt. Resend waits 30 seconds, matching Clerk's documented prebuilt cooldown. One email-code attempt exists at a time: a second `begin_email_code` while a code is pending or a request is in flight is `ERROR` / `UNKNOWN` ("An email code request is already in progress.") until `cancel_email_code`, and `NEEDS_MORE_STEPS` ends the attempt. Callbacks run once; cancel settles the in-flight callback with `ERROR` / `CANCELLED`, drops its late completion, and a new attempt may start from inside that callback.

`get_session_token(min_validity_seconds, done)` returns `AUTHENTICATED` with `token` only when the unverified JWT `exp` claim is at least `min_validity_seconds` (0 to 120) ahead. On native the token comes from `POST /v1/client/sessions/{id}/tokens`, is cached, and is re-minted when it no longer meets the request; concurrent re-mints share one request. Native session tokens carry no `azp` claim. A Go server must verify the token and authorize the request. When the Frontend API reports the session as gone, the result is `ERROR` / `SESSION_EXPIRED` and `session_changed` reports `signed_out`.

`sign_out(done)` mints a fresh session JWT, calls the non-serialized `ClerkConfig.revoke_session` callback once with that JWT and a one-shot ack `Callable`, and expects exactly `{ "schema": "gd-clerk.revoke.v1", "remote_confirmed": true, "session_id": <sid>, "subject": <sub> }` for the snapshotted session. On web it then calls `clerk.setActive({ session: null })`; on native it calls `POST /v1/client/sessions/{id}/remove`. `SIGNED_OUT` carries phase `tab_deactivated` on web and `native_session_removed` on native. A missing callback, bad or late ack, timeout, missing token, or failed removal returns `SIGN_OUT_FAILED` with a `retryable` flag and a phase, and latches protected actions: email begin, complete, resend and token mint return `SIGN_OUT_FAILED` with phase `sign_out_latched` until a later `sign_out` returns `SIGNED_OUT`. On web the latch is a non-secret `sessionStorage` flag; on native it lives in process memory. The addon does not store the JWT or put it in a result or signal. Concurrent `sign_out` callers share one attempt.

`session_changed` emits `signed_in`, `status` (`unavailable`, `signed_out`, `signed_in`, `pending`, `sign_out_unconfirmed`) and `protected_actions_blocked` only. It never includes a token, code, or email.

Result messages are fixed strings; Frontend API messages, which may contain the email address, are never surfaced. Optional `phase` is an allowlisted enum and never contains a key, token, code, email, or session id.

## Native error mapping

HTTP 429 and `too_many_requests`, `signup_rate_limit_exceeded`, `verification_code_too_many_attempts`, `verification_code_too_many_requests` are `RATE_LIMIT`. `form_code_incorrect` is `INVALID_CODE`, `verification_expired` is `EXPIRED_CODE`, `form_identifier_not_found` is `ACCOUNT_NOT_FOUND`, `form_param_format_invalid` is `INVALID_EMAIL`, `strategy_for_user_invalid` is `NEEDS_MORE_STEPS` / `UNSUPPORTED_CHALLENGE`. `authentication_invalid`, `resource_not_found`, `signed_out` and every `session_*` code are `SESSION_EXPIRED`. `native_api_disabled` is `CONFIG` with phase `native_api_disabled`. `form_identifier_exists`, `session_exists`, `user_locked`, `verification_failed` and `verification_missing` are `ERROR` / `UNKNOWN` with a fixed message. Transport failures, the 30 s deadline and 5xx responses are `ERROR` / `NETWORK` with `retryable`.

## SDK pin

Vanilla `clerk.client.signIn` and `clerk.client.signUp` are the documented legacy resources. `SignInFuture` and `SignUpFuture` exist on the pinned types only as `__internal_future`, which framework hooks use. This addon does not call those methods, `emailCode`, `verifications`, or `finalize`.

The browser files under `javascript/clerk/` are the exact `6.50.1` `clerk.browser.js` build and its same-directory chunks. They are not loaded from a floating CDN, and the export HTML does not parse that bundle before `configure`. After the project-supplied publishable key passes the existing checks, the bridge inserts the same-origin file and calls `load()` on the instance the bundle creates. `npm ci` plus `node internal/vendor-clerk.mjs --check` verifies the lockfile integrity. The native backend has no SDK dependency.

## Tests

`mise run test` runs the JavaScript policy tests, the headless Godot unit tests, the native suite against `tests/native/fapi_fixture.py` (a standard-library loopback Frontend API that is accepted only with `GD_CLERK_TEST_LOOPBACK=1` and `127.0.0.1`), the browser fixture, and three web export regressions. The fixture is not Clerk; live email-code proof belongs to the consuming project.

## Inspector configuration

Create a `ClerkConfig` resource in the FileSystem dock and save it as a `.tres` file. Edit its publishable key, frontend API URL, and allowed origins in the Inspector, then load that resource and pass it to `GdClerk.configure(config, done)`. These are public configuration values. Set the consumer's `revoke_session` callback and, on native, its `credential_store` at runtime before configuring; callbacks, stores and session tokens are never saved in the resource.

## Contributor checks

Install [mise](https://mise.jdx.dev/) and run the pinned setup, package build, and validation tasks.

```sh
mise run setup
mise run build
mise run test
```

`mise run help` lists the available commands. `mise.toml` and `mise.lock` pin the SDKs and declare the local checks. Setup verifies the engine and export templates, installs the frozen GDAM dependency, and prepares Chromium from the locked Playwright package.

`mise run build` verifies the vendored SDK and uses Akros to build both closed ZIPs. The editor ZIP includes the per-file manifest and its checksum companion. The flat ZIP is the gdam release asset. `mise run test` checks the current source and built ZIPs, including the native loopback backend, installed editor lifecycle, and three Chromium Web exports. Run individual groups with `mise run test:lint`, `mise run test:unit`, `mise run test:integration`, `mise run test:e2e`, or `mise run test:security`. The manual release workflow binds the requested version and uses GitHub OIDC for GDAM publication.

`mise run fmt` formats owned GDScript. `mise run clean` removes declared generated outputs while preserving source and retained data. This package has no application development service.

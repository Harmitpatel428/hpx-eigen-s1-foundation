'use strict';
// Loaded before each test file — ensures .env.test overrides .env for test DATABASE_URL
try { require('dotenv').config({ path: '.env.test', override: true }); } catch (_) {}
try { require('dotenv').config(); } catch (_) {}

// Tests run Redis-free. The dev .env sets REDIS_URL so the server's public mandate
// endpoints have a live rate limiter, but under Jest that same value is poison:
// src/redis.ts holds a module-singleton client whose state (connection, circuit
// breaker, permission cache) persists across suites in --runInBand (no resetModules).
// A live client left an open socket that hung Jest ~2min per run and let one suite's
// cached permission manifest fail auth checks in a later suite (portal-activate).
// With REDIS_URL unset the rate limiters fail-open and the permission cache falls back
// to the DB — the intended, proven-green test behavior. Suites that specifically need
// Redis can set process.env.REDIS_URL themselves.
// Set to '' (not delete): a test file's own `import 'dotenv/config'` re-loads .env
// and dotenv re-adds a DELETED key, turning Redis back on mid-run; a present-but-empty
// key is left alone, so '' survives the re-import and keeps Redis off the whole run.
process.env.REDIS_URL = '';

// Suites sign in only to get a session. The code for a new device has a suite of its own, signin-code.test.ts,
// which switches it on again.
process.env.SIGN_IN_CODES = 'off';

// The deadline suites prove the rules that are switched off since 29/12/2026; dates-only.test.ts turns them off again.
process.env.DEADLINE_EXTRAS = '1';

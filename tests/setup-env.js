'use strict';
// Loaded before each test file — ensures .env.test overrides .env for test DATABASE_URL
try { require('dotenv').config({ path: '.env.test', override: true }); } catch (_) {}
try { require('dotenv').config(); } catch (_) {}

// Suites sign in only to get a session. The code for a new device has a suite of its own, signin-code.test.ts,
// which switches it on again.
process.env.SIGN_IN_CODES = 'off';

// The deadline suites prove the rules that are switched off since 29/12/2026; dates-only.test.ts turns them off again.
process.env.DEADLINE_EXTRAS = '1';

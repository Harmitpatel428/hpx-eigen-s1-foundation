-- Sign-in, sign-up and forgotten passwords look an address up in any spelling (src/services/signup.service.ts,
-- accountsOf). Without this every try reads the whole table. "User" is small, so the build takes milliseconds.
CREATE INDEX IF NOT EXISTS "User_email_lower_idx" ON "User" (lower("email"));

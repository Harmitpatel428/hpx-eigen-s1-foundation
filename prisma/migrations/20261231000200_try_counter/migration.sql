-- Counts tries on sign-in, uploads, imports and other limited actions; until now Redis did. One new, empty table:
-- nothing that exists is changed. It belongs to no firm, because most tries are made before anyone is signed in,
-- and "key" is a hash, so no address or email is written down. Rows are deleted once "until" has passed.
CREATE TABLE "TryCounter" (
    "key" TEXT NOT NULL,
    "count" INTEGER NOT NULL,
    "until" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "TryCounter_pkey" PRIMARY KEY ("key")
);

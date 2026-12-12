-- What Meta will let us send to one buyer, and what it costs.
--
-- Prisma does not wrap a migration file in a transaction, so every statement
-- here is written to be re-runnable: a half-applied migration can be replayed
-- without a manual repair.

-- Meta's Business-Scoped User ID. The order webhook warns that phone-only
-- integrations can miss orders, so a buyer needs this key before the first
-- native cart order arrives.
ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "bsuid" TEXT;
CREATE INDEX IF NOT EXISTS "Customer_vendorId_bsuid_idx" ON "Customer"("vendorId", "bsuid");

-- One row per (vendor, buyer): when their service window opened, and whether
-- they arrived through a Click-to-WhatsApp ad (which buys up to 7 free days).
CREATE TABLE IF NOT EXISTS "BuyerWindow" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "lastInboundAt" TIMESTAMP(3) NOT NULL,
    "ctwaClid" TEXT,
    "ctwaSourceId" TEXT,
    "ctwaReferralAt" TIMESTAMP(3),
    "freeEntryExpiresAt" TIMESTAMP(3),
    "bsuid" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BuyerWindow_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "BuyerWindow_vendorId_phone_key" ON "BuyerWindow"("vendorId", "phone");
CREATE INDEX IF NOT EXISTS "BuyerWindow_vendorId_idx" ON "BuyerWindow"("vendorId");
CREATE INDEX IF NOT EXISTS "BuyerWindow_freeEntryExpiresAt_idx" ON "BuyerWindow"("freeEntryExpiresAt");

-- The 1,000 free service messages Meta grants per business phone number per
-- calendar month since 1 October 2026. Counted per SENDING number, which is
-- what Meta meters.
CREATE TABLE IF NOT EXISTS "MessagingUsage" (
    "id" TEXT NOT NULL,
    "numberKey" TEXT NOT NULL,
    "period" TEXT NOT NULL,
    "serviceCount" INTEGER NOT NULL DEFAULT 0,
    "vendorId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MessagingUsage_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "MessagingUsage_numberKey_period_key" ON "MessagingUsage"("numberKey", "period");
CREATE INDEX IF NOT EXISTS "MessagingUsage_vendorId_idx" ON "MessagingUsage"("vendorId");

-- Foreign keys last, each tolerant of a replay.
DO $$ BEGIN
    ALTER TABLE "BuyerWindow" ADD CONSTRAINT "BuyerWindow_vendorId_fkey"
        FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    ALTER TABLE "MessagingUsage" ADD CONSTRAINT "MessagingUsage_vendorId_fkey"
        FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Backfill: every buyer who has ever messaged a shop already has an open or
-- expired window implied by their inbound messages. Without this, the first
-- send after deploy would read "closed" for a buyer who is mid-conversation
-- and silently downgrade a free reply to a paid template.
--
-- Two details matter.
--
-- The phone is normalised here the same way the application normalises it
-- (digitsOnly: strip everything that is not a digit). The webhook already
-- writes inbound contacts normalised, but a row written by any other path
-- would otherwise land a window that no lookup can ever find — which is
-- exactly the failure this backfill exists to prevent.
--
-- The id is derived from (vendorId, phone) rather than generated, so replaying
-- this migration produces the same rows instead of new ones, and it needs no
-- uuid function that a given Postgres build might not have.
INSERT INTO "BuyerWindow" ("id", "vendorId", "phone", "lastInboundAt", "createdAt", "updatedAt")
SELECT
    'bw_' || md5(m."vendorId" || ':' || regexp_replace(m."contact", '[^0-9]', '', 'g')),
    m."vendorId",
    regexp_replace(m."contact", '[^0-9]', '', 'g'),
    MAX(m."createdAt"),
    CURRENT_TIMESTAMP,
    CURRENT_TIMESTAMP
FROM "WhatsAppMessage" m
WHERE m."direction" = 'IN'
  -- Only REAL inbound messages. The dashboard's assistant console writes an
  -- inbound row for every line the merchant types into it, and those must not
  -- grant a window with a buyer who never wrote. Rows written before this
  -- migration carry status 'received' from both paths, so the oldest simulator
  -- rows are indistinguishable and will be backfilled; from here on they are
  -- marked 'simulated' and excluded.
  AND m."status" = 'received'
  AND regexp_replace(m."contact", '[^0-9]', '', 'g') <> ''
GROUP BY m."vendorId", regexp_replace(m."contact", '[^0-9]', '', 'g')
ON CONFLICT ("vendorId", "phone") DO NOTHING;

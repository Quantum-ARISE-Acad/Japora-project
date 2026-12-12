-- Settlement idempotency: make crediting an order exactly-once, and make every
-- inbound webhook event durable before it is acted on.
--
-- ORDER MATTERS. Prisma does NOT wrap a migration file in a transaction, so a
-- failure halfway leaves the statements above it applied. The duplicate check
-- therefore runs FIRST, before any DDL, and every statement below is written to
-- be re-runnable — so a migration that stops can simply be run again.

-- 1. Refuse to go further if the data cannot satisfy the unique index we are
--    about to add. Nothing has been altered at this point, so failing here
--    leaves the schema exactly as it was.
DO $$
DECLARE
  dup_count integer;
  sample text;
BEGIN
  SELECT COUNT(*) INTO dup_count
  FROM (
    SELECT "provider", "providerRef"
    FROM "PaymentIntent"
    WHERE "providerRef" IS NOT NULL
    GROUP BY "provider", "providerRef"
    HAVING COUNT(*) > 1
  ) d;

  IF dup_count > 0 THEN
    SELECT string_agg(t.pair, ', ') INTO sample
    FROM (
      SELECT "provider" || '/' || "providerRef" AS pair
      FROM "PaymentIntent"
      WHERE "providerRef" IS NOT NULL
      GROUP BY "provider", "providerRef"
      HAVING COUNT(*) > 1
      LIMIT 10
    ) t;

    RAISE EXCEPTION
      'Cannot add the unique index on (provider, providerRef): % duplicate pair(s) exist, the first ten being %. Two intents sharing one provider transaction means two rows can claim the same money. Resolve them, then re-run this migration.',
      dup_count, sample;
  END IF;
END $$;

-- 2. Columns. Re-runnable: IF NOT EXISTS on each.
ALTER TABLE "PaymentIntent" ADD COLUMN IF NOT EXISTS "idempotencyKey" TEXT;
ALTER TABLE "PaymentIntent" ADD COLUMN IF NOT EXISTS "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "PaymentIntent" ADD COLUMN IF NOT EXISTS "completedAt" TIMESTAMP(3);

-- 3. Indexes on PaymentIntent. Names follow Prisma's convention exactly, because
--    CI runs `prisma migrate diff --exit-code` against this file and a differing
--    index name is a schema drift failure.
CREATE UNIQUE INDEX IF NOT EXISTS "PaymentIntent_idempotencyKey_key"
  ON "PaymentIntent"("idempotencyKey");
CREATE UNIQUE INDEX IF NOT EXISTS "PaymentIntent_provider_providerRef_key"
  ON "PaymentIntent"("provider", "providerRef");

-- 4. What was actually credited to an order, one row per intent.
--
--    The unique index on "intentId" is the idempotency guard for crediting: the
--    application writes this row and the order's paidCents in ONE transaction,
--    so either both landed or neither did, and a redelivered webhook that finds
--    the row knows the money is already on the order.
--
--    This replaced a nullable "creditedAt" flag on PaymentIntent that was set
--    BEFORE the credit was attempted. That is a lock, not a record, and a lock
--    with no lease is worse than none: a process that died between taking it
--    and writing the order left the intent permanently poisoned.
CREATE TABLE IF NOT EXISTS "PaymentCredit" (
  "id" TEXT NOT NULL,
  "intentId" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "amountCents" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "PaymentCredit_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "PaymentCredit_intentId_key" ON "PaymentCredit"("intentId");
CREATE INDEX IF NOT EXISTS "PaymentCredit_orderId_idx" ON "PaymentCredit"("orderId");

DO $$
BEGIN
  ALTER TABLE "PaymentCredit"
    ADD CONSTRAINT "PaymentCredit_intentId_fkey"
    FOREIGN KEY ("intentId") REFERENCES "PaymentIntent"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE "PaymentCredit"
    ADD CONSTRAINT "PaymentCredit_orderId_fkey"
    FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- 5. Every inbound webhook body, stored before anything acts on it. A payment
--    that cannot be explained afterwards is a payment the vendor will not
--    believe in, and a settlement bug with no stored event cannot be replayed.
CREATE TABLE IF NOT EXISTS "WebhookEvent" (
  "id" TEXT NOT NULL,
  "provider" TEXT NOT NULL,
  "eventKey" TEXT NOT NULL,
  "payload" TEXT NOT NULL,
  "signatureOk" BOOLEAN NOT NULL DEFAULT false,
  "status" TEXT NOT NULL DEFAULT 'received',
  "outcome" TEXT,
  "error" TEXT,
  "intentId" TEXT,
  "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "processedAt" TIMESTAMP(3),

  CONSTRAINT "WebhookEvent_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "WebhookEvent_provider_eventKey_key"
  ON "WebhookEvent"("provider", "eventKey");
CREATE INDEX IF NOT EXISTS "WebhookEvent_provider_status_idx"
  ON "WebhookEvent"("provider", "status");
CREATE INDEX IF NOT EXISTS "WebhookEvent_receivedAt_idx"
  ON "WebhookEvent"("receivedAt");

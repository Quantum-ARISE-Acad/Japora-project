-- Order.idempotencyKey — so a checkout retry returns the same order.
--
-- Prisma does not wrap a migration file in a transaction, so every statement
-- here is written to be re-runnable: a half-applied migration can be deployed
-- again without failing on what already exists.

ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "idempotencyKey" TEXT;

-- UNIQUE, which is what makes the guarantee: two concurrent retries of the
-- same cart cannot both insert. The loser gets a constraint violation and the
-- route answers with the order that already exists.
CREATE UNIQUE INDEX IF NOT EXISTS "Order_idempotencyKey_key"
    ON "Order" ("idempotencyKey");

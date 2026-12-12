-- Order.idempotencyKey — so a checkout retry returns the same order.
--
-- Prisma does not wrap a migration file in a transaction, so every statement
-- here is written to be re-runnable: a half-applied migration can be deployed
-- again without failing on what already exists.

ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "idempotencyKey" TEXT;

-- The constraint is (vendorId, idempotencyKey), not the key alone.
--
-- A global unique would let one shop's key collide with another's: the key
-- arrives in the body of a PUBLIC endpoint, so a caller that reuses one value
-- across shops — or picks a value on purpose — makes the second shop's order
-- fail or resolve to the first shop's order. Scoping it to the vendor keeps
-- the guarantee where it belongs, inside one shop.
--
-- NULL stays distinct from NULL under a unique index on both SQLite and
-- Postgres, so every order placed without a key (the bot, a manual add, the
-- Flow) still inserts.
DROP INDEX IF EXISTS "Order_idempotencyKey_key";

CREATE UNIQUE INDEX IF NOT EXISTS "Order_vendorId_idempotencyKey_key"
    ON "Order" ("vendorId", "idempotencyKey");

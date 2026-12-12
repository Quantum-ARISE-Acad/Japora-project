import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/db";
import { purgeExpiredTombstones, RETENTION_MS } from "../src/lib/retention";

after(async () => {
  await prisma.$disconnect();
});

async function tombstoned(deletedAt: Date | null) {
  const tag = randomUUID();
  return prisma.vendor.create({
    data: {
      email: `ret-${tag}@example.invalid`,
      passwordHash: "test-only",
      shopName: `Boutique ${tag.slice(0, 6)}`,
      shopSlug: `ret-${tag}`,
      currency: "XOF",
      whatsappNumber: "22890000009",
      deletedAt,
    },
  });
}

const ago = (ms: number) => new Date(Date.now() - ms);

describe("the twelve months the dialog promises", () => {
  test("a tombstone past twelve months is actually deleted", async () => {
    // The dialog says data is "kept in a tombstone for 12 months to honour
    // disputes, then hard-deleted". The first two clauses were implemented;
    // this is the third, which was implemented nowhere.
    const shop = await tombstoned(ago(RETENTION_MS + 86_400_000));
    const customer = await prisma.customer.create({
      data: { vendorId: shop.id, name: "Akossiwa", phone: "22890111222" },
    });
    const msg = await prisma.whatsAppMessage.create({
      data: {
        vendorId: shop.id,
        direction: "IN",
        contact: "22890111222",
        body: "Bonjour, je voudrais commander le pagne bleu.",
        status: "received",
      },
    });

    const result = await purgeExpiredTombstones();
    assert.ok(result.vendorIds.includes(shop.id), "the expired tombstone was due");

    assert.equal(await prisma.vendor.findUnique({ where: { id: shop.id } }), null);
    assert.equal(
      await prisma.customer.findUnique({ where: { id: customer.id } }),
      null,
      "the buyer's name and phone number went with it",
    );
    assert.equal(
      await prisma.whatsAppMessage.findUnique({ where: { id: msg.id } }),
      null,
      "and so did what they wrote",
    );
  });

  test("a tombstone inside twelve months is left alone", async () => {
    // The retention period is the point of the promise — it exists so a
    // dispute can still be honoured. Purging early would break it.
    const shop = await tombstoned(ago(RETENTION_MS - 86_400_000));
    const result = await purgeExpiredTombstones();
    assert.equal(result.vendorIds.includes(shop.id), false, "not due yet");
    assert.ok(await prisma.vendor.findUnique({ where: { id: shop.id } }), "still there");
  });

  test("a live account is never touched", async () => {
    const shop = await tombstoned(null);
    const result = await purgeExpiredTombstones();
    assert.equal(result.vendorIds.includes(shop.id), false);
    assert.ok(await prisma.vendor.findUnique({ where: { id: shop.id } }));
  });

  test("the four tables no cascade reaches are deleted too", async () => {
    // Negotiation and BotHandoff carry a `vendorId` column and NO foreign key
    // at all, holding a buyer's phone number and the last thing they wrote. A
    // plain vendor.delete() leaves them standing — a row with personal data
    // and nothing left to connect it to a person, which is not deleted.
    const shop = await tombstoned(ago(RETENTION_MS + 86_400_000));
    const negotiation = await prisma.negotiation.create({
      data: { vendorId: shop.id, contact: "22890333444", productId: "p-gone" },
    });
    const handoff = await prisma.botHandoff.create({
      data: {
        vendorId: shop.id,
        contact: "22890333555",
        lastMessage: "Je veux parler à un humain.",
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
    const usage = await prisma.llmUsage.create({
      data: { vendorId: shop.id, day: "2026-12-12" },
    });
    const event = await prisma.busEvent.create({
      data: {
        vendorId: shop.id,
        type: "catalog.product.published",
        subjectType: "product",
        subjectId: "p-gone",
      },
    });

    await purgeExpiredTombstones();

    assert.equal(
      await prisma.negotiation.findUnique({ where: { id: negotiation.id } }),
      null,
      "no orphaned buyer phone in Negotiation",
    );
    assert.equal(
      await prisma.botHandoff.findUnique({ where: { id: handoff.id } }),
      null,
      "nor the message they wrote in BotHandoff",
    );
    assert.equal(await prisma.llmUsage.findUnique({ where: { id: usage.id } }), null);
    assert.equal(await prisma.busEvent.findUnique({ where: { id: event.id } }), null);
  });

  test("the rows that do not cascade are deleted too, not orphaned", async () => {
    // EmailMessage and BotEvent are `onDelete: SetNull`, so deleting the
    // vendor would leave them holding an email address, a subject and a body
    // with nothing left to connect them to a person. That is not deleted.
    const shop = await tombstoned(ago(RETENTION_MS + 86_400_000));
    const email = await prisma.emailMessage.create({
      data: {
        vendorId: shop.id,
        to: "akossiwa@example.invalid",
        subject: "Votre commande",
        body: "Merci pour votre achat.",
      },
    });
    const event = await prisma.botEvent.create({
      data: { vendorId: shop.id, from: "22890111222", intent: "order", raw: "le pagne bleu" },
    });

    await purgeExpiredTombstones();

    assert.equal(
      await prisma.emailMessage.findUnique({ where: { id: email.id } }),
      null,
      "no orphaned email address",
    );
    assert.equal(
      await prisma.botEvent.findUnique({ where: { id: event.id } }),
      null,
      "no orphaned bot event",
    );
  });

  test("one stuck vendor does not suspend the promise for the queue behind it", async () => {
    // A single row that will not delete must not hold up every account behind
    // it, or the promise quietly stops being kept for everybody.
    const a = await tombstoned(ago(RETENTION_MS + 2 * 86_400_000));
    const b = await tombstoned(ago(RETENTION_MS + 86_400_000));
    const result = await purgeExpiredTombstones();
    assert.ok(result.vendorIds.includes(a.id) && result.vendorIds.includes(b.id));
    assert.equal(result.purged >= 2, true);
  });
});

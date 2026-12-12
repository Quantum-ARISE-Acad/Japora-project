/**
 * Retention: the half of account deletion that was never written.
 *
 * The confirmation dialog tells a merchant, in both languages, that deleting
 * their account "deactivates your shop and removes your products + orders from
 * public view. Your data is kept in a tombstone for 12 months to honour
 * disputes, then hard-deleted."
 *
 * The first two clauses were implemented. The third was not — anywhere. A
 * tombstoned vendor's rows sat indefinitely: their buyers' names and phone
 * numbers, every order, and every WhatsApp message body, including the ones a
 * buyer sent. The promise set a clock running and nothing ever read it.
 *
 * `Vendor.deletedAt` IS that clock, already recorded by DELETE /api/account, so
 * this job needs no new column — only to honour what the dialog says.
 *
 * It lives apart from /api/cron/maintenance because retention is not
 * maintenance: it is irreversible, it is a promise to a person rather than a
 * tidy-up, and it should be readable on its own when somebody asks what Japora
 * does with their data.
 */

import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";

/**
 * "kept 12 months … then hard-deleted", as the dialog puts it — and twelve
 * calendar months, not 365 days.
 *
 * The difference is one day across a span containing 29 February, and the day
 * falls the wrong way: 365 days is SHORTER than the twelve months promised, so
 * a flat constant would delete a leap-year tombstone a day early. Calendar
 * arithmetic is also what a reader of the dialog would compute, which is the
 * standard the sentence has to meet.
 *
 * RETENTION_MS is kept as the nominal window for anything that wants a rough
 * duration; `retentionCutoff` is what decides whether a row is due.
 */
export const RETENTION_MS = 365 * 24 * 60 * 60 * 1000;

/** The instant a tombstone must predate to be due for deletion. */
export function retentionCutoff(now: Date = new Date()): Date {
  const cutoff = new Date(now.getTime());
  cutoff.setUTCMonth(cutoff.getUTCMonth() - 12);
  return cutoff;
}

/** Bound the work per run; a backlog drains over successive nights. */
const PURGE_BATCH = 20;

export async function purgeExpiredTombstones(now: Date = new Date()): Promise<{
  purged: number;
  vendorIds: string[];
  remaining: number;
}> {
  const cutoff = retentionCutoff(now);

  const due = await prisma.vendor.findMany({
    where: { deletedAt: { not: null, lt: cutoff } },
    orderBy: { deletedAt: "asc" },
    take: PURGE_BATCH,
    select: { id: true, deletedAt: true },
  });

  const vendorIds: string[] = [];
  for (const v of due) {
    try {
      // Most Vendor relations cascade, so deleting the row takes orders,
      // customers, WhatsApp messages, broadcasts and the rest with it.
      //
      // SIX tables are not reached by that cascade, and four of them hold
      // personal data, so a plain `vendor.delete()` would leave them as
      // orphans — rows still carrying a phone number or a message body with
      // nothing left to connect them to a person, which is not the same thing
      // as deleted:
      //
      //   EmailMessage, BotEvent   `onDelete: SetNull` — the FK is cleared,
      //                            the row survives with `to`, subject, body.
      //   Negotiation, BotHandoff  a `vendorId` column and NO foreign key at
      //                            all, holding `contact` (a buyer's phone)
      //                            and `lastMessage` (what they wrote).
      //   LlmUsage, BusEvent       also no foreign key; vendor-scoped rows
      //                            that would outlive their vendor.
      //
      // They are deleted first, in the same transaction, while vendorId still
      // points home. BroadcastRecipient and ProductPriceFloor are NOT listed:
      // they cascade through Broadcast and Product, which do cascade from
      // Vendor, so they are already reached.
      await prisma.$transaction([
        prisma.emailMessage.deleteMany({ where: { vendorId: v.id } }),
        prisma.botEvent.deleteMany({ where: { vendorId: v.id } }),
        prisma.negotiation.deleteMany({ where: { vendorId: v.id } }),
        prisma.botHandoff.deleteMany({ where: { vendorId: v.id } }),
        prisma.llmUsage.deleteMany({ where: { vendorId: v.id } }),
        prisma.busEvent.deleteMany({ where: { vendorId: v.id } }),
        prisma.vendor.delete({ where: { id: v.id } }),
      ]);
      vendorIds.push(v.id);
    } catch (e) {
      // One vendor that will not delete must not stop the others: a single
      // stuck row would otherwise suspend the promise for every account behind
      // it in the queue.
      logger.warn("cron.retention.purge_failed", { vendorId: v.id, error: String(e) });
    }
  }

  const remaining = await prisma.vendor.count({
    where: { deletedAt: { not: null, lt: cutoff } },
  });

  return { purged: vendorIds.length, vendorIds, remaining };
}

"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { formatMoney, waMeLink } from "@/lib/utils";
import { AuroraIsoscout } from "@/components/aurora";
import { usePublicLang } from "@/components/PublicLanguageProvider";

type Row = {
  id: string;
  amountCents: number;
  status: string;
  dueDate: string | null;
  paidAt: string | null;
  note: string;
  createdAt: string;
  customer: { id: string; name: string; phone: string } | null;
  order: { id: string; customerName: string; totalCents: number } | null;
};

const STATUS_BADGE: Record<string, string> = {
  OPEN: "bg-aurora-warning-bg text-aurora-warning-text",
  PARTIAL: "bg-arctic-200/70 text-arctic-800",
  PAID: "bg-arctic-200/70 text-signal-text",
  WRITTEN_OFF: "bg-arctic-300 text-arctic-700",
};

function fmtDate(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function isOverdue(iso: string | null, status: string): boolean {
  if (!iso) return false;
  if (status === "PAID" || status === "WRITTEN_OFF") return false;
  return new Date(iso).getTime() < Date.now();
}

function displayName(r: Row): string {
  return r.customer?.name || r.order?.customerName || "Walk-in";
}

function reminderText(r: Row, shopName: string, currency: string): string {
  const name = displayName(r).split(" ")[0] || "there";
  const due = r.dueDate ? ` (due ${fmtDate(r.dueDate)})` : "";
  return `Hi ${name}, gentle reminder from ${shopName}: a balance of ${formatMoney(
    r.amountCents,
    currency,
  )} is outstanding${due}. When can we expect it? Thanks!`;
}

export default function ReceivablesClient({
  initialRows,
  outstandingCents,
  currency,
  shopName,
}: {
  initialRows: Row[];
  outstandingCents: number;
  currency: string;
  shopName: string;
}) {
  const router = useRouter();
  const { tr, locale } = usePublicLang();
  const [rows, setRows] = useState(initialRows);
  const [busy, setBusy] = useState<string | null>(null);

  // Group rows by customer (or order fallback) so a single buyer's debts
  // sit together — matches the way vendors mentally model their notebook.
  const grouped = useMemo(() => {
    const map = new Map<string, { name: string; phone: string; rows: Row[] }>();
    for (const r of rows) {
      const key = r.customer?.id ?? `order:${r.order?.id ?? r.id}`;
      const name = displayName(r);
      const phone = r.customer?.phone || "";
      const bucket = map.get(key) ?? { name, phone, rows: [] };
      bucket.rows.push(r);
      map.set(key, bucket);
    }
    return Array.from(map.values());
  }, [rows]);

  async function markPaid(r: Row) {
    setBusy(r.id);
    const res = await fetch(`/api/receivables/${r.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "paid" }),
    });
    setBusy(null);
    if (res.ok) {
      setRows((rs) =>
        rs.map((row) =>
          row.id === r.id
            ? { ...row, status: "PAID", paidAt: new Date().toISOString(), amountCents: 0 }
            : row,
        ),
      );
      router.refresh();
    }
  }

  async function writeOff(r: Row) {
    if (!confirm(tr(
      "Annuler la créance de " + formatMoney(r.amountCents, currency) + " pour " + displayName(r) + " ?",
      `Write off ${formatMoney(r.amountCents, currency)} from ${displayName(r)}?`,
    ))) return;
    setBusy(r.id);
    const res = await fetch(`/api/receivables/${r.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "write_off" }),
    });
    setBusy(null);
    if (res.ok) {
      setRows((rs) =>
        rs.map((row) => (row.id === r.id ? { ...row, status: "WRITTEN_OFF" } : row)),
      );
      router.refresh();
    }
  }

  async function sendReminder(r: Row) {
    const phone = r.customer?.phone;
    if (!phone) {
      alert(tr("Aucun numéro de téléphone enregistré pour ce client.", "No phone on file for this customer."));
      return;
    }
    const body = reminderText(r, shopName, currency);
    // Server-side send if the WhatsApp provider is configured; fall back to
    // the wa.me deep link so the vendor can always send manually.
    try {
      await fetch("/api/whatsapp/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ to: phone, body }),
      });
    } catch {
      // Non-fatal — we still open the deep link below.
    }
    window.open(waMeLink(phone, body), "_blank", "noreferrer");
  }

  function statusLabel(status: string): string {
    return tr(
      ({ OPEN: "En cours", PARTIAL: "Partiellement payée", PAID: "Payée", WRITTEN_OFF: "Annulée" } as Record<string, string>)[status] ?? status,
      ({ OPEN: "Open", PARTIAL: "Partially paid", PAID: "Paid", WRITTEN_OFF: "Written off" } as Record<string, string>)[status] ?? status,
    );
  }

  function dueLabel(iso: string | null): string {
    return iso ? new Date(iso).toLocaleDateString(locale === "fr" ? "fr-FR" : "en-US", { month: "short", day: "numeric" }) : "—";
  }

  // The same three actions for the desktop table and the phone cards; on a
  // phone they get a 44px touch target.
  function actionsFor(r: Row, touch = false) {
    if (r.status !== "OPEN" && r.status !== "PARTIAL") return null;
    const size = touch ? "min-h-[44px] px-3 py-2" : "px-2.5 py-1";
    return (
      <>
        <button
          onClick={() => sendReminder(r)}
          className={`shrink-0 whitespace-nowrap rounded-lg border border-arctic-400/30 ${size} text-xs font-semibold text-arctic-800 hover:bg-arctic-100/55`}
        >
          {tr("Relancer", "Remind")}
        </button>
        <button
          onClick={() => markPaid(r)}
          disabled={busy === r.id}
          className={`shrink-0 whitespace-nowrap rounded-lg bg-gold-fill ${size} text-xs font-semibold text-white hover:bg-gold-fill disabled:opacity-50`}
        >
          {tr("Marquer comme payée", "Mark paid")}
        </button>
        <button
          onClick={() => writeOff(r)}
          disabled={busy === r.id}
          className={`shrink-0 whitespace-nowrap rounded-lg border border-aurora-error/30 ${size} text-xs font-semibold text-aurora-error-text hover:bg-aurora-error-bg disabled:opacity-50`}
        >
          {tr("Annuler la créance", "Write off")}
        </button>
      </>
    );
  }

  return (
    <div className="mx-auto max-w-6xl px-4 py-6">
      <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="a-headline-md text-arctic-900">{tr("Créances", "Receivables")}</h1>
          <p className="text-sm text-arctic-600">
            {tr("Le suivi structuré de vos ventes à crédit et paiements en attente.", "A structured way to track credit sales and pending payments.")}
          </p>
        </div>
        <div className="rounded-xl border border-aurora-warning/30 bg-aurora-warning-bg px-4 py-3">
          <div className="text-xs font-semibold uppercase tracking-wide text-aurora-warning-text">
            {tr("Total restant dû", "Total outstanding")}
          </div>
          <div className="text-2xl font-bold text-aurora-warning-text">
            {formatMoney(outstandingCents, currency)}
          </div>
        </div>
      </div>

      {grouped.length === 0 ? (
        <div className="glass glass-edge rounded-shape-lg p-6">
          <AuroraIsoscout
            variant="receivables"
            title={tr("Aucune créance en cours", "No open tabs")}
            body={tr(
              "Une créance apparaît ici lorsqu’une commande est livrée sans être payée (vente à crédit, paiement mobile en attente, etc.).",
              "A receivable appears here whenever an order is delivered unpaid (credit sale, pending mobile payment, etc.).",
            )}
          />
        </div>
      ) : (
        <div className="space-y-4">
          {grouped.map((g, i) => (
            <section
              key={i}
              className="overflow-hidden rounded-xl border border-arctic-400/30 bg-white"
            >
              <header className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-arctic-400/20 bg-arctic-100/55 px-4 py-2">
                <div>
                  <div className="font-semibold text-arctic-900">{g.name}</div>
                  {g.phone && (
                    <a
                      href={waMeLink(g.phone)}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex min-h-6 items-center text-xs text-brand-dark hover:underline"
                    >
                      {g.phone}
                    </a>
                  )}
                </div>
                <div className="text-sm font-semibold text-arctic-800">
                  {formatMoney(
                    g.rows
                      .filter((r) => r.status === "OPEN" || r.status === "PARTIAL")
                      .reduce((s, r) => s + r.amountCents, 0),
                    currency,
                  )}{" "}
                  {tr("en cours", "open")}
                </div>
              </header>

              {/* Phones: one stacked card per tab, so the three actions stay
                  on screen instead of being cut off by the 5-column table. */}
              <ul className="divide-y divide-arctic-400/20 xl:hidden">
                {g.rows.map((r) => {
                  const overdue = isOverdue(r.dueDate, r.status);
                  return (
                    <li key={r.id} className="space-y-2 px-4 py-3 text-sm">
                      <div className="flex items-center justify-between gap-3">
                        <span
                          className={`whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-semibold ${STATUS_BADGE[r.status] || "bg-arctic-200/65 text-arctic-800"}`}
                        >
                          {statusLabel(r.status)}
                        </span>
                        <span className="a-num font-semibold text-arctic-900">{formatMoney(r.amountCents, currency)}</span>
                      </div>
                      <div className={`text-xs ${overdue ? "font-semibold text-aurora-error-text" : "text-arctic-700"}`}>
                        {tr("Échéance", "Due")} : {dueLabel(r.dueDate)}
                        {overdue && ` (${tr("en retard", "overdue")})`}
                      </div>
                      {r.note && <div className="break-words text-xs text-arctic-600">{r.note}</div>}
                      <div className="flex flex-wrap gap-2 pt-1">{actionsFor(r, true)}</div>
                    </li>
                  );
                })}
              </ul>

              <div className="hidden overflow-x-auto xl:block">
              <table className="w-full text-sm">
                <thead className="text-left text-xs font-semibold uppercase tracking-wide text-arctic-600">
                  <tr>
                    <th className="px-4 py-2">{tr("Statut", "Status")}</th>
                    <th className="px-4 py-2 text-right">{tr("Montant dû", "Amount due")}</th>
                    <th className="px-4 py-2">{tr("Échéance", "Due")}</th>
                    <th className="px-4 py-2">{tr("Note", "Note")}</th>
                    <th className="px-4 py-2 text-right">{tr("Actions", "Actions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {g.rows.map((r) => {
                    const overdue = isOverdue(r.dueDate, r.status);
                    return (
                      <tr key={r.id} className="border-t border-arctic-400/20">
                        <td className="px-4 py-2">
                          <span
                            className={`whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-semibold ${STATUS_BADGE[r.status] || "bg-arctic-200/65 text-arctic-800"}`}
                          >
                            {tr(
                              ({ OPEN: "En cours", PARTIAL: "Partiellement payée", PAID: "Payée", WRITTEN_OFF: "Annulée" } as Record<string, string>)[r.status] ?? r.status,
                              ({ OPEN: "Open", PARTIAL: "Partially paid", PAID: "Paid", WRITTEN_OFF: "Written off" } as Record<string, string>)[r.status] ?? r.status,
                            )}
                          </span>
                        </td>
                        <td className="px-4 py-2 text-right tabular-nums font-semibold">
                          {formatMoney(r.amountCents, currency)}
                        </td>
                        <td
                          className={`px-4 py-2 ${overdue ? "font-semibold text-aurora-error-text" : "text-arctic-700"}`}
                        >
                          {r.dueDate ? new Date(r.dueDate).toLocaleDateString(locale === "fr" ? "fr-FR" : "en-US", { month: "short", day: "numeric" }) : "—"}
                          {overdue && ` (${tr("en retard", "overdue")})`}
                        </td>
                        <td className="px-4 py-2 text-arctic-600">{r.note || "—"}</td>
                        <td className="px-4 py-2">
                          <div className="flex flex-wrap justify-end gap-2">
                            {actionsFor(r)}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

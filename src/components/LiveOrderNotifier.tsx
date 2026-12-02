"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { formatMoney } from "@/lib/utils";
import { usePublicLang } from "@/components/PublicLanguageProvider";
import Glyph from "@/components/Glyph";

type NotifOrder = {
  id: string;
  customerName: string;
  totalCents: number;
  status: string;
  createdAt: string;
};

export default function LiveOrderNotifier({ currency = "USD" }: { currency?: string }) {
  const { tr } = usePublicLang();
  const [latestToast, setLatestToast] = useState<NotifOrder | null>(null);
  const lastCheckRef = useRef<string>(new Date(Date.now() - 120_000).toISOString());

  useEffect(() => {
    let cancelled = false;

    async function poll() {
      try {
        const res = await fetch(`/api/notify?since=${encodeURIComponent(lastCheckRef.current)}`);
        if (!res.ok) return;
        const data = await res.json();
        lastCheckRef.current = data.serverTime || new Date().toISOString();

        if (!cancelled && data.orders && data.orders.length > 0) {
          const newest = data.orders[0];
          setLatestToast(newest);
          setTimeout(() => setLatestToast(null), 6000);
        }

      } catch {
        // network silent ignore
      }
    }

    poll();
    const interval = setInterval(poll, 10000);

    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, []);

  if (!latestToast) return null;

  return (
    <div className="fixed bottom-5 right-5 z-50 flex flex-col gap-3 max-w-md">
      {latestToast && (
        <div className="a-fade-in rounded-shape-lg border border-signal-fill/30 bg-aurora-surface p-4 shadow-elev-3">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className="grid h-8 w-8 place-items-center rounded-full bg-arctic-200/70 text-signal-text">
                <Glyph name="cart" size={16} />
              </span>
              <div>
                <div className="text-xs font-bold uppercase tracking-wider text-signal-text">
                  {tr("Nouvelle commande !", "New order!")}
                </div>
                <div className="text-sm font-semibold text-arctic-900">
                  {latestToast.customerName}
                </div>
              </div>
            </div>
            <button
              onClick={() => setLatestToast(null)}
              aria-label={tr("Fermer", "Close")}
              className="grid h-11 w-11 place-items-center text-arctic-500 hover:text-arctic-800"
            >
              <Glyph name="close" size={16} />
            </button>
          </div>

          <div className="mt-2 flex items-center justify-between border-t border-arctic-200/50 pt-2 text-xs">
            <span className="a-num font-bold text-arctic-800">
              {formatMoney(latestToast.totalCents, currency)}
            </span>
            <Link
              href="/dashboard/orders"
              onClick={() => setLatestToast(null)}
              className="inline-flex min-h-6 items-center font-semibold text-signal-text underline hover:no-underline"
            >
              {tr("Voir la commande", "View the order")}
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}

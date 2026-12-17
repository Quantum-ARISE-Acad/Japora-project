"use client";

import React, { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { ShopCustomDeal } from "@/lib/whatsapp-config";
import { usePublicLang } from "@/components/PublicLanguageProvider";
import Glyph from "@/components/Glyph";

export default function DealsManagerClient({
  shopName,
  shopSlug,
  currency,
  products,
  initialDealsEnabled,
  initialAllowBuyerPriceOffer,
  initialQuickDiscounts,
  initialCustomDeals,
}: {
  shopName: string;
  shopSlug: string;
  currency: string;
  products: { id: string; name: string; priceCents: number; stock: number }[];
  initialDealsEnabled: boolean;
  initialAllowBuyerPriceOffer: boolean;
  initialQuickDiscounts: number[];
  initialCustomDeals: ShopCustomDeal[];
}) {
  const { tr } = usePublicLang();
  const router = useRouter();

  const [dealsEnabled, setDealsEnabled] = useState(initialDealsEnabled);
  const [allowBuyerPriceOffer, setAllowBuyerPriceOffer] = useState(initialAllowBuyerPriceOffer);
  const [quickDiscountsText, setQuickDiscountsText] = useState(initialQuickDiscounts.join(", "));
  const [customDeals, setCustomDeals] = useState<ShopCustomDeal[]>(initialCustomDeals);

  const [newDealProductId, setNewDealProductId] = useState(products[0]?.id || "");
  const [newDealTitle, setNewDealTitle] = useState("");
  const [newDealQty, setNewDealQty] = useState(1);
  const [newDealPrice, setNewDealPrice] = useState("");

  const [saving, setSaving] = useState(false);
  const [savedOk, setSavedOk] = useState(false);
  const [saveError, setSaveError] = useState("");

  function parseQuickDiscountsInput(text: string): number[] {
    return [
      ...new Set(
        text
          .split(/[,;\s]+/)
          .map((s) => Math.round(Number(s.replace("%", "").trim())))
          .filter((n) => Number.isFinite(n) && n >= 1 && n <= 80),
      ),
    ]
      .sort((a, b) => a - b)
      .slice(0, 4);
  }

  function handleAddCustomDeal() {
    const pid = newDealProductId || products[0]?.id || "";
    const priceNum = Number(newDealPrice);
    if (!pid || !Number.isFinite(priceNum) || priceNum <= 0) return;
    const prod = products.find((p) => p.id === pid);
    const qty = Math.min(100, Math.max(1, Math.round(newDealQty) || 1));
    const title =
      newDealTitle.trim() ||
      (qty > 1 ? `${qty}× ${prod?.name || "Deal"}` : `${prod?.name || "Deal"} Special`);

    const created: ShopCustomDeal = {
      id: `deal_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      title: title.slice(0, 80),
      productId: pid,
      quantity: qty,
      dealPriceMajor: Math.round(priceNum * 100) / 100,
      active: true,
    };
    setCustomDeals((prev) => [...prev, created].slice(0, 20));
    setNewDealTitle("");
    setNewDealQty(1);
    setNewDealPrice("");
  }

  function toggleCustomDeal(id: string) {
    setCustomDeals((prev) => prev.map((d) => (d.id === id ? { ...d, active: !d.active } : d)));
  }

  function removeCustomDeal(id: string) {
    setCustomDeals((prev) => prev.filter((d) => d.id !== id));
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setSavedOk(false);
    setSaveError("");

    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          whatsappAssistant: {
            dealsEnabled,
            allowBuyerPriceOffer,
            dealQuickDiscounts: parseQuickDiscountsInput(quickDiscountsText),
            customDeals,
          },
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSaveError(
          data.error || tr("Impossible d'enregistrer vos deals.", "Could not save your deals."),
        );
      } else {
        setSavedOk(true);
        setTimeout(() => setSavedOk(false), 3500);
        router.refresh();
      }
    } catch {
      setSaveError(
        tr("Erreur réseau lors de l'enregistrement.", "Network error while saving."),
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="a-headline-md text-arctic-900">
            {tr("Deals & Offres de ma boutique", "My Shop Deals & Negotiation")}
          </h1>
          <p className="text-sm text-arctic-600">
            {tr(
              `Définissez vos propres offres et règles de négociation pour ${shopName} — Japora n'impose aucune remise automatique.`,
              `Define your own deals and negotiation rules for ${shopName} — Japora never sets automatic discounts for you.`,
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Link href="/dashboard/products" className="btn-ghost btn-sm font-semibold">
            {tr("Prix minimums par produit", "Per-product minimum prices")}
          </Link>
          <a
            href={`/c/${shopSlug}?assistant=deal`}
            target="_blank"
            rel="noreferrer"
            className="btn-primary btn-sm gap-1.5"
          >
            <Glyph name="sparkle" size={16} />{" "}
            {tr("Aperçu sur ma boutique", "Preview on my shop")}
          </a>
        </div>
      </div>

      <form onSubmit={handleSave} className="space-y-5">
        {/* 1. Master switches */}
        <div className="card p-5 space-y-4">
          <h2 className="text-sm font-bold text-arctic-900">
            {tr("1. Activation & Règles de négociation", "1. Enable Deals & Negotiation Rules")}
          </h2>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex items-start gap-3 rounded-xl border border-arctic-300/70 bg-arctic-50/60 p-4 cursor-pointer">
              <input
                type="checkbox"
                checked={dealsEnabled}
                onChange={(e) => setDealsEnabled(e.target.checked)}
                className="mt-0.5 h-5 w-5 shrink-0 rounded-shape-xs border-arctic-400 text-brand focus:ring-brand"
              />
              <div className="text-xs space-y-1">
                <span className="font-bold text-sm text-arctic-900 block">
                  {tr("Activer les Deals sur ma boutique", "Enable Deals on my shop")}
                </span>
                <span className="text-arctic-600 block">
                  {tr(
                    "Décochez cette case si vos prix sont strictement fixes : l'onglet « Deals » et tous les boutons de négociation disparaîtront de votre boutique et de WhatsApp.",
                    "Uncheck this if your prices are strictly fixed: the “Deals” tab and all negotiation buttons will be hidden on your storefront and WhatsApp.",
                  )}
                </span>
              </div>
            </label>

            <label
              className={`flex items-start gap-3 rounded-xl border border-arctic-300/70 bg-arctic-50/60 p-4 cursor-pointer ${
                !dealsEnabled ? "opacity-50 pointer-events-none" : ""
              }`}
            >
              <input
                type="checkbox"
                checked={allowBuyerPriceOffer}
                onChange={(e) => setAllowBuyerPriceOffer(e.target.checked)}
                disabled={!dealsEnabled}
                className="mt-0.5 h-5 w-5 shrink-0 rounded-shape-xs border-arctic-400 text-brand focus:ring-brand"
              />
              <div className="text-xs space-y-1">
                <span className="font-bold text-sm text-arctic-900 block">
                  {tr(
                    "Autoriser les clients à proposer un prix libre",
                    "Allow customers to propose their own price",
                  )}
                </span>
                <span className="text-arctic-600 block">
                  {tr(
                    "Si désactivé, les clients ne peuvent pas marchander librement : ils peuvent uniquement choisir parmi vos offres officielles ci-dessous.",
                    "When off, customers cannot haggle freely: they can only claim the official deals you create below.",
                  )}
                </span>
              </div>
            </label>
          </div>

          {dealsEnabled && allowBuyerPriceOffer && (
            <div className="pt-2 border-t border-arctic-200/70">
              <label htmlFor="deals-quick-pcts" className="label text-xs">
                {tr(
                  "Boutons de remise rapide en % proposés aux clients (facultatif)",
                  "Quick-offer discount % buttons shown to customers (optional)",
                )}
              </label>
              <input
                id="deals-quick-pcts"
                className="input max-w-md text-xs"
                placeholder={tr(
                  "Vide par défaut (aucun bouton %), ou ex : 5, 10",
                  "Empty by default (no % buttons), or e.g. 5, 10",
                )}
                value={quickDiscountsText}
                onChange={(e) => setQuickDiscountsText(e.target.value)}
              />
              <p className="mt-1 text-xs text-arctic-600">
                {tr(
                  "Laissez vide si vous ne voulez aucun pourcentage suggéré sur vos produits.",
                  "Leave empty if you do not want any discount percentages suggested on your products.",
                )}
              </p>
            </div>
          )}
        </div>

        {/* 2. Custom Seller Deals */}
        {dealsEnabled && (
          <div className="card p-5 space-y-4">
            <div>
              <h2 className="text-sm font-bold text-arctic-900">
                {tr(
                  "2. Vos offres & packs personnalisés",
                  "2. Your Custom Product & Bundle Deals",
                )}
              </h2>
              <p className="mt-0.5 text-xs text-arctic-600">
                {tr(
                  "Créez vos propres deals (ex. « Pack 2 parfums à 15 000 FCFA » ou « Offre Week-end »). Vos clients pourront les choisir en 1 clic.",
                  "Create your own deals (e.g. “2-Bottle Pack for 15,000 XOF” or “Weekend Special”). Customers can claim them in 1 click.",
                )}
              </p>
            </div>

            {products.length === 0 ? (
              <div className="rounded-xl border border-arctic-300/60 bg-arctic-50 p-4 text-xs text-arctic-700">
                {tr(
                  "Vous n'avez aucun produit actif pour le moment. ",
                  "You do not have any active products yet. ",
                )}
                <Link href="/dashboard/products" className="font-bold text-brand-dark underline">
                  {tr("Ajoutez un produit →", "Add a product →")}
                </Link>
              </div>
            ) : (
              <div className="grid gap-3 sm:grid-cols-12 items-end rounded-xl border border-arctic-300/60 bg-arctic-50/50 p-4">
                <div className="sm:col-span-4">
                  <label htmlFor="deal-mgr-product" className="label text-xs">
                    {tr("Produit", "Product")}
                  </label>
                  <select
                    id="deal-mgr-product"
                    value={newDealProductId}
                    onChange={(e) => setNewDealProductId(e.target.value)}
                    className="input text-xs"
                  >
                    {products.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({Math.round(p.priceCents / 100)} {currency})
                      </option>
                    ))}
                  </select>
                </div>

                <div className="sm:col-span-3">
                  <label htmlFor="deal-mgr-title" className="label text-xs">
                    {tr("Nom de l'offre", "Deal title")}
                  </label>
                  <input
                    id="deal-mgr-title"
                    className="input text-xs"
                    placeholder={tr("Ex : Pack 2 flacons", "e.g. 2-Bottle Pack")}
                    value={newDealTitle}
                    onChange={(e) => setNewDealTitle(e.target.value)}
                  />
                </div>

                <div className="sm:col-span-2">
                  <label htmlFor="deal-mgr-qty" className="label text-xs">
                    {tr("Quantité", "Quantity")}
                  </label>
                  <input
                    id="deal-mgr-qty"
                    type="number"
                    min={1}
                    max={100}
                    className="input text-xs"
                    value={newDealQty}
                    onChange={(e) => setNewDealQty(Math.max(1, parseInt(e.target.value, 10) || 1))}
                  />
                </div>

                <div className="sm:col-span-2">
                  <label htmlFor="deal-mgr-price" className="label text-xs">
                    {tr("Prix total", "Total price")} ({currency})
                  </label>
                  <input
                    id="deal-mgr-price"
                    type="number"
                    min={1}
                    className="input text-xs"
                    placeholder="15000"
                    value={newDealPrice}
                    onChange={(e) => setNewDealPrice(e.target.value)}
                  />
                </div>

                <div className="sm:col-span-1">
                  <button
                    type="button"
                    onClick={handleAddCustomDeal}
                    disabled={!newDealPrice || Number(newDealPrice) <= 0}
                    className="btn-primary btn-sm w-full justify-center"
                    title={tr("Ajouter cette offre", "Add this deal")}
                  >
                    + {tr("Ajouter", "Add")}
                  </button>
                </div>
              </div>
            )}

            {customDeals.length === 0 ? (
              <p className="text-xs text-arctic-600">
                {tr(
                  "Aucune offre personnalisée créée pour l'instant.",
                  "No custom deals created yet.",
                )}
              </p>
            ) : (
              <ul className="divide-y divide-arctic-200/80 rounded-xl border border-arctic-300/60 bg-white px-4">
                {customDeals.map((d) => {
                  const prod = products.find((p) => p.id === d.productId);
                  return (
                    <li key={d.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-xs">
                      <div>
                        <span className="font-bold text-sm text-arctic-900">{d.title}</span>{" "}
                        <span className="text-arctic-600">
                          — {d.quantity}× {prod?.name || tr("Produit", "Product")} {tr("à", "for")}{" "}
                          <strong className="text-arctic-900">
                            {d.dealPriceMajor} {currency}
                          </strong>
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => toggleCustomDeal(d.id)}
                          className="btn-ghost btn-sm text-xs"
                        >
                          {d.active ? tr("Actif ✓", "Active ✓") : tr("En pause", "Paused")}
                        </button>
                        <button
                          type="button"
                          onClick={() => removeCustomDeal(d.id)}
                          className="text-xs font-bold text-aurora-error-text hover:underline"
                        >
                          {tr("Supprimer", "Remove")}
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

        {/* Save bar */}
        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" disabled={saving} className="btn-primary">
            {saving
              ? tr("Enregistrement…", "Saving…")
              : tr("Enregistrer mes Deals", "Save My Deal Settings")}
          </button>
          {savedOk && (
            <span className="text-xs font-bold text-signal-text">
              {tr("✓ Vos paramètres de deals sont enregistrés !", "✓ Your deal settings have been saved!")}
            </span>
          )}
          {saveError && (
            <span className="text-xs font-bold text-aurora-error-text">{saveError}</span>
          )}
        </div>
      </form>
    </div>
  );
}


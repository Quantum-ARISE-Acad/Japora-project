"use client";

import React, { useState } from "react";
import Link from "next/link";
import { formatMoney } from "@/lib/utils";
import { usePublicLang } from "@/components/PublicLanguageProvider";
import Glyph from "@/components/Glyph";

export interface PaymentLinkItem {
  id: string;
  amountCents: number;
  currency: string;
  description: string;
  isPaid: boolean;
  paidAt: string | null;
  expiresAt: string | null;
  createdAt: string;
}

interface PaymentLinksClientProps {
  initialLinks: PaymentLinkItem[];
  currency: string;
  shopName: string;
}

export default function PaymentLinksClient({
  initialLinks,
  currency,
  shopName,
}: PaymentLinksClientProps) {
  const { tr, locale } = usePublicLang();
  const [links, setLinks] = useState<PaymentLinkItem[]>(initialLinks);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [filter, setFilter] = useState<"all" | "pending" | "paid">("all");

  // Create Form states
  const [amount, setAmount] = useState("");
  const [description, setDescription] = useState("");
  const [customerName, setCustomerName] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [expiresInDays, setExpiresInDays] = useState("7");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");

  // WhatsApp Cloud API modal state
  const [waModalLink, setWaModalLink] = useState<PaymentLinkItem | null>(null);
  const [waPhone, setWaPhone] = useState("");
  const [waName, setWaName] = useState("");
  const [waSending, setWaSending] = useState(false);

  // Notification states
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const totalCollectedCents = links
    .filter((l) => l.isPaid)
    .reduce((sum, l) => sum + l.amountCents, 0);

  const pendingCents = links
    .filter((l) => !l.isPaid)
    .reduce((sum, l) => sum + l.amountCents, 0);

  const filteredLinks = links.filter((l) => {
    if (filter === "paid") return l.isPaid;
    if (filter === "pending") return !l.isPaid;
    return true;
  });

  function showToast(msg: string) {
    setToast(msg);
    setTimeout(() => setToast(""), 4000);
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    setError("");

    const numAmount = parseFloat(amount.replace(/\s+/g, "").replace(",", "."));
    if (isNaN(numAmount) || numAmount <= 0) {
      setError(tr("Veuillez saisir un montant valide supérieur à 0.", "Please enter a valid amount greater than 0."));
      return;
    }

    setCreating(true);

    try {
      let expiresAt: string | null = null;
      if (expiresInDays !== "never") {
        const days = parseInt(expiresInDays, 10) || 7;
        const d = new Date();
        d.setDate(d.getDate() + days);
        expiresAt = d.toISOString();
      }

      // All Japora amounts are stored in cents (major * 100) for all currencies
      const res = await fetch("/api/payment-links", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          amountCents: Math.round(numAmount * 100),
          description: description.trim(),
          currency,
          expiresAt,
          customerName: customerName.trim() || undefined,
          customerPhone: customerPhone.trim() || undefined,
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        setError(data.error || tr("Erreur lors de la création.", "Could not create the payment link."));
      } else {
        setLinks([data.link, ...links]);
        setShowCreateModal(false);
        setAmount("");
        setDescription("");
        setCustomerName("");
        setCustomerPhone("");
        if (data.whatsappSent) {
          showToast(tr("Lien créé et envoyé au client via WhatsApp Cloud API !", "Link created and sent to the customer via WhatsApp Cloud API!"));
        } else if (data.whatsappError) {
          // The link exists; WhatsApp refused to carry it. Say both.
          showToast(tr(
            "Lien créé. Il n'est pas parti sur WhatsApp : copiez-le et envoyez-le vous-même.",
            "Link created. WhatsApp would not deliver it — copy it and send it yourself.",
          ));
        } else {
          showToast(tr("Lien de paiement FedaPay créé avec succès !", "FedaPay payment link created successfully!"));
        }
      }
    } catch {
      setError(tr("Erreur réseau. Veuillez réessayer.", "Network error. Please try again."));
    } finally {
      setCreating(false);
    }
  }

  async function handleSendCloudWhatsApp(e: React.FormEvent) {
    e.preventDefault();
    if (!waModalLink || !waPhone.trim()) return;
    setWaSending(true);
    try {
      const res = await fetch(`/api/payment-links/${waModalLink.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "send_whatsapp",
          customerPhone: waPhone.trim(),
          customerName: waName.trim(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      setWaSending(false);
      if (res.ok && data.ok !== false) {
        setWaModalLink(null);
        setWaPhone("");
        setWaName("");
        showToast(tr(
          `Lien envoyé sur WhatsApp (${waPhone.trim()}) via ${data.provider === "cloud-api" ? "Meta Cloud API" : "le bot WhatsApp"} !`,
          `Link sent on WhatsApp (${waPhone.trim()}) via ${data.provider === "cloud-api" ? "Meta Cloud API" : "WhatsApp Bot"}!`,
        ));
      } else {
        alert(data.error || tr("Erreur lors de l’envoi WhatsApp.", "Could not send the WhatsApp message."));
      }
    } catch {
      setWaSending(false);
      alert(tr("Erreur réseau lors de l’envoi WhatsApp.", "Network error while sending WhatsApp message."));
    }
  }

  async function togglePaid(id: string, currentPaid: boolean) {
    try {
      const res = await fetch(`/api/payment-links/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isPaid: !currentPaid }),
      });
      if (res.ok) {
        const data = await res.json();
        setLinks(links.map((l) => (l.id === id ? data.link : l)));
      }
    } catch {
      // ignore
    }
  }

  async function handleDelete(id: string) {
    if (!confirm(tr("Voulez-vous vraiment supprimer ce lien de paiement ?", "Are you sure you want to delete this payment link?"))) return;
    try {
      const res = await fetch(`/api/payment-links/${id}`, { method: "DELETE" });
      if (res.ok) {
        setLinks(links.filter((l) => l.id !== id));
      }
    } catch {
      // ignore
    }
  }

  function getLinkUrl(id: string) {
    if (typeof window !== "undefined") {
      return `${window.location.origin}/pay/link/${id}`;
    }
    return `/pay/link/${id}`;
  }

  async function copyLink(id: string) {
    const url = getLinkUrl(id);
    try {
      await navigator.clipboard.writeText(url);
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 2000);
    } catch {
      // fallback
    }
  }

  function getWaShareUrl(l: PaymentLinkItem) {
    const url = getLinkUrl(l.id);
    const text = `Bonjour ! Voici le lien sécurisé FedaPay pour régler ${formatMoney(
      l.amountCents,
      l.currency || currency,
    )}${l.description ? ` (${l.description})` : ""} pour ${shopName} :\n👉 ${url}`;
    return `https://wa.me/?text=${encodeURIComponent(text)}`;
  }

  return (
    <div className="space-y-6">
      {/* Top Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-arctic-900">
            {tr("Liens de paiement × FedaPay", "Payment links × FedaPay")}
          </h1>
          <p className="text-xs sm:text-sm text-arctic-600 mt-1">
            {tr(
              "Générez des liens de paiement FedaPay (T-Money, Flooz, Mobile Money et carte) et envoyez-les via WhatsApp Cloud API.",
              "Generate FedaPay payment links (T-Money, Flooz, Mobile Money and cards) and send them via WhatsApp Cloud API.",
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto">
          <Link
            href="/dashboard/billing"
            className="btn-ghost"
          >
            <Glyph name="cog" size={14} /> {tr("Configuration FedaPay", "FedaPay settings")}
          </Link>
          <button
            type="button"
            onClick={() => setShowCreateModal(true)}
            className="btn-primary shadow-md"
          >
            <Glyph name="plus" size={18} />
            <span>{tr("Créer un lien de paiement", "Create payment link")}</span>
          </button>
        </div>
      </div>

      {toast && (
        <div className="rounded-shape-md border border-signal-fill/40 bg-arctic-100/60 px-4 py-3 text-xs font-semibold text-signal-text shadow-sm">
          {toast}
        </div>
      )}

      {/* KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="card p-5 rounded-shape-lg bg-aurora-surface border border-arctic-300/60">
          <span className="text-xs uppercase tracking-wider text-arctic-600 font-semibold">
            {tr("Total encaissé", "Total collected")}
          </span>
          <div className="text-2xl font-bold text-signal-text mt-1">
            {formatMoney(totalCollectedCents, currency)}
          </div>
          <span className="text-xs text-arctic-600 mt-1 block">
            {links.filter((l) => l.isPaid).length} {tr("paiement(s) confirmé(s)", "confirmed payment(s)")}
          </span>
        </div>

        <div className="card p-5 rounded-shape-lg bg-aurora-surface border border-arctic-300/60">
          <span className="text-xs uppercase tracking-wider text-arctic-600 font-semibold">
            {tr("En attente", "Pending")}
          </span>
          <div className="text-2xl font-bold text-aurora-warning-text mt-1">
            {formatMoney(pendingCents, currency)}
          </div>
          <span className="text-xs text-arctic-600 mt-1 block">
            {links.filter((l) => !l.isPaid).length} {tr("lien(s) non réglé(s)", "unpaid link(s)")}
          </span>
        </div>

        <div className="card p-5 rounded-shape-lg bg-aurora-surface border border-arctic-300/60">
          <span className="text-xs uppercase tracking-wider text-arctic-600 font-semibold">
            {tr("Total des liens générés", "Total links generated")}
          </span>
          <div className="text-2xl font-bold text-arctic-900 mt-1">
            {links.length}
          </div>
          <span className="text-xs text-arctic-600 mt-1 block">
            FedaPay Sandbox & WhatsApp Cloud API
          </span>
        </div>
      </div>

      {/* Filters */}
      <div className="flex items-center gap-2 border-b border-arctic-300/60 pb-3">
        {(["all", "pending", "paid"] as const).map((f) => (
          <button
            key={f}
            onClick={() => setFilter(f)}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold capitalize transition-colors ${
              filter === f
                ? "bg-arctic-900 text-white"
                : "text-arctic-600 hover:bg-arctic-100"
            }`}
          >
            {f === "all" ? tr("Tous les liens", "All links") : f === "pending" ? tr("En attente", "Pending") : tr("Payés", "Paid")}
          </button>
        ))}
      </div>

      {/* Links List */}
      {filteredLinks.length === 0 ? (
        <div className="card p-12 text-center rounded-shape-lg bg-aurora-surface border border-arctic-300/60">
          <Glyph name="link" size={32} />
          <h2 className="mt-2 text-base font-bold text-arctic-800">
            {tr("Aucun lien de paiement trouvé", "No payment links found")}
          </h2>
          <p className="text-xs text-arctic-600 max-w-sm mx-auto mt-1">
            {tr(
              "Générez un lien pour demander un acompte ou recevoir un paiement à distance via FedaPay.",
              "Create a link to request a deposit or receive remote payments through FedaPay.",
            )}
          </p>
          <button
            type="button"
            onClick={() => setShowCreateModal(true)}
            className="btn-primary btn-sm mt-4"
          >
            {tr("Créer mon premier lien", "Create my first link")}
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3">
          {filteredLinks.map((l) => {
            const isExpired = l.expiresAt ? new Date(l.expiresAt).getTime() < Date.now() : false;
            return (
              <div
                key={l.id}
                className="card p-4 rounded-shape-md bg-aurora-surface border border-arctic-300/60 flex flex-col md:flex-row md:items-center justify-between gap-4 hover:border-arctic-400/45 transition-colors"
              >
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <span className="text-lg font-extrabold text-arctic-900">
                      {formatMoney(l.amountCents, l.currency || currency)}
                    </span>
                    {l.isPaid ? (
                      <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-arctic-200/70 text-signal-text">
                        <Glyph name="check" size={14} /> {tr("Payé", "Paid")}
                      </span>
                    ) : isExpired ? (
                      <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-aurora-error-bg text-aurora-error-text">
                        {tr("Expiré", "Expired")}
                      </span>
                    ) : (
                      <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-aurora-warning-bg text-aurora-warning-text">
                        {tr("En attente", "Pending")}
                      </span>
                    )}
                  </div>

                  {l.description ? (
                    <p className="text-xs text-arctic-700 font-medium">
                      {l.description}
                    </p>
                  ) : (
                    <p className="text-xs text-arctic-600 italic">{tr("Sans description", "No description")}</p>
                  )}

                  <div className="text-[11px] text-arctic-600 flex items-center gap-3">
                    <span>{tr("Créé le", "Created")} {new Date(l.createdAt).toLocaleDateString(locale === "fr" ? "fr-FR" : "en-US")}</span>
                    {l.paidAt && (
                      <span>• {tr("Réglé le", "Paid")} {new Date(l.paidAt).toLocaleDateString(locale === "fr" ? "fr-FR" : "en-US")}</span>
                    )}
                    {l.expiresAt && !l.isPaid && (
                      <span>• {tr("Expire le", "Expires")} {new Date(l.expiresAt).toLocaleDateString(locale === "fr" ? "fr-FR" : "en-US")}</span>
                    )}
                  </div>
                </div>

                {/* Actions */}
                <div className="flex items-center flex-wrap gap-2 pt-2 md:pt-0 border-t md:border-t-0 border-arctic-300/50">
                  <Link
                    href={`/pay/link/${l.id}`}
                    target="_blank"
                    className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-brand-light/40 text-brand-dark hover:bg-brand-light transition-colors"
                  >
                    <Glyph name="card" size={14} /> {tr("Ouvrir et payer", "Open & pay")} ↗
                  </Link>

                  <button
                    type="button"
                    onClick={() => copyLink(l.id)}
                    className="px-3 py-1.5 rounded-lg text-xs font-medium bg-arctic-100 hover:bg-arctic-200 text-arctic-800 transition-colors"
                  >
                    {copiedId === l.id ? `${tr("Copié !", "Copied!")}` : `${tr("Copier", "Copy")}`}
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setWaModalLink(l);
                      setWaPhone("");
                      setWaName("");
                    }}
                    className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-signal-fill text-white hover:bg-signal-fill-hover flex items-center gap-1 transition-colors"
                    title={tr("Envoyer directement au client via Meta WhatsApp Cloud API", "Send directly to the customer via Meta WhatsApp Cloud API")}
                  >
                    <Glyph name="phone" size={18} />
                    <span>WhatsApp Cloud API</span>
                  </button>

                  <a
                    href={getWaShareUrl(l)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-arctic-100/60 hover:bg-arctic-200/70 text-signal-text flex items-center gap-1 transition-colors"
                  >
                    <Glyph name="chat" size={18} />
                    <span>{tr("Partager", "Share")}</span>
                  </a>

                  <button
                    type="button"
                    onClick={() => togglePaid(l.id, l.isPaid)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                      l.isPaid
                        ? "bg-aurora-warning-bg  text-aurora-warning-text  hover:bg-aurora-warning-bg"
                        : "bg-arctic-900 text-white hover:bg-arctic-800"
                    }`}
                  >
                    {l.isPaid ? tr("Marquer comme impayé", "Mark unpaid") : tr("Marquer comme payé", "Mark paid")}
                  </button>

                  <button
                    type="button"
                    onClick={() => handleDelete(l.id)}
                    className="p-1.5 text-xs text-aurora-error-text hover:bg-aurora-error-bg rounded-lg transition-colors"
                    title={tr("Supprimer", "Delete")}
                  >
                    <Glyph name="trash" size={16} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Create Modal */}
      {showCreateModal && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-arctic-900/60 p-4 backdrop-blur-sm">
          <div className="w-full max-w-md bg-aurora-surface rounded-shape-lg border border-arctic-300/60 shadow-2xl p-6 space-y-4 max-h-[90dvh] overflow-y-auto overscroll-contain">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-bold text-arctic-900">
                {tr("Nouveau lien de paiement (FedaPay)", "New payment link (FedaPay)")}
              </h2>
              <button
                type="button"
                onClick={() => setShowCreateModal(false)}
                className="text-arctic-600 hover:text-arctic-600 text-lg"
              >
                <Glyph name="close" size={16} />
              </button>
            </div>

            <form onSubmit={handleCreate} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-arctic-700 mb-1">
                  {tr("Montant", "Amount")} ({currency}) *
                </label>
                <input
                  type="text"
                  required
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  placeholder={currency === "XOF" ? tr("Ex: 10000", "e.g. 10000") : tr("Ex: 25.00", "e.g. 25.00")}
                  className="w-full px-3 py-2 text-sm rounded-shape-md border border-arctic-300/60 bg-aurora-surface text-arctic-900 focus:ring-2 focus:ring-brand/40 focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-arctic-700 mb-1">
                  {tr("Description / Motif", "Description / Reason")} *
                </label>
                <input
                  type="text"
                  required
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder={tr("Ex. : acompte pour une robe de soirée", "E.g. evening dress order deposit")}
                  className="w-full px-3 py-2 text-sm rounded-shape-md border border-arctic-300/60 bg-aurora-surface text-arctic-900 focus:ring-2 focus:ring-brand/40 focus:outline-none"
                />
              </div>

              <div className="rounded-shape-md border border-signal-fill/35 bg-arctic-100/60 p-3 space-y-3">
                <div className="text-xs font-bold text-signal-text">
                  <Glyph name="phone" size={14} /> {tr("Envoi direct par WhatsApp Cloud API (facultatif)", "Send directly via WhatsApp Cloud API (optional)")}
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <input
                    type="text"
                    value={customerName}
                    onChange={(e) => setCustomerName(e.target.value)}
                    placeholder={tr("Nom du client", "Customer name")}
                    className="w-full px-3 py-1.5 text-xs rounded-lg border border-signal-fill/40 bg-aurora-surface text-arctic-900 focus:outline-none"
                  />
                  <input
                    type="tel"
                    value={customerPhone}
                    onChange={(e) => setCustomerPhone(e.target.value)}
                    placeholder={tr("Ex: +22890123456", "e.g. +22890123456")}
                    className="w-full px-3 py-1.5 text-xs font-mono rounded-lg border border-signal-fill/40 bg-aurora-surface text-arctic-900 focus:outline-none"
                  />
                </div>
                <p className="text-[11px] text-signal-text">
                  {tr(
                    "Si renseigné, Japora envoie automatiquement le lien de paiement au client dès sa création.",
                    "If provided, Japora will automatically send the payment link to the customer when it is created.",
                  )}
                </p>
              </div>

              <div>
                <label className="block text-xs font-semibold text-arctic-700 mb-1">
                  {tr("Validité du lien", "Link validity")}
                </label>
                <select
                  value={expiresInDays}
                  onChange={(e) => setExpiresInDays(e.target.value)}
                  className="w-full px-3 py-2 text-sm rounded-shape-md border border-arctic-300/60 bg-aurora-surface text-arctic-900 focus:ring-2 focus:ring-brand/40 focus:outline-none"
                >
                  <option value="1">{tr("24 heures", "24 hours")}</option>
                  <option value="3">{tr("3 jours", "3 days")}</option>
                  <option value="7">{tr("7 jours", "7 days")}</option>
                  <option value="30">{tr("30 jours", "30 days")}</option>
                  <option value="never">{tr("Sans expiration", "No expiration")}</option>
                </select>
              </div>

              {error && (
                <p className="text-xs text-aurora-error-text">{error}</p>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowCreateModal(false)}
                  className="btn-ghost"
                >
                  {tr("Annuler", "Cancel")}
                </button>
                <button
                  type="submit"
                  disabled={creating}
                  className="btn-primary btn-sm"
                >
                  {creating ? tr("Génération…", "Creating…") : tr("Créer le lien", "Create link")}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Send via WhatsApp Cloud API Modal */}
      {waModalLink && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-arctic-900/60 p-4 backdrop-blur-sm">
          <div className="w-full max-w-md bg-aurora-surface rounded-shape-lg border border-arctic-300/60 shadow-2xl p-6 space-y-4 max-h-[90dvh] overflow-y-auto overscroll-contain">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-arctic-900">
                <Glyph name="phone" size={14} /> {tr("Envoyer via WhatsApp Cloud API", "Send via WhatsApp Cloud API")}
              </h3>
              <button
                type="button"
                onClick={() => setWaModalLink(null)}
                className="text-arctic-600 hover:text-arctic-600"
              >
                <Glyph name="close" size={16} />
              </button>
            </div>
            <p className="text-xs text-arctic-600">
              {tr("Envoyer le lien de paiement de", "Send the payment link for")}{" "}
              <strong>{formatMoney(waModalLink.amountCents, waModalLink.currency || currency)}</strong>{" "}
              {tr("directement sur le WhatsApp de votre client via l’API WhatsApp Cloud de Japora.", "directly to your customer's WhatsApp using Japora's WhatsApp Cloud API.")}
            </p>
            <form onSubmit={handleSendCloudWhatsApp} className="space-y-3">
              <div>
                <label className="block text-xs font-semibold text-arctic-700 mb-1">
                  {tr("Nom du client (facultatif)", "Customer name (optional)")}
                </label>
                <input
                  type="text"
                  className="input text-sm"
                  placeholder={tr("Ex: Kossi Mensah", "e.g. Kossi Mensah")}
                  value={waName}
                  onChange={(e) => setWaName(e.target.value)}
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-arctic-700 mb-1">
                  {tr("Numéro WhatsApp du client", "Customer WhatsApp number")} *
                </label>
                <input
                  type="tel"
                  required
                  className="input text-sm font-mono"
                  placeholder={tr("Ex: +22890123456", "e.g. +22890123456")}
                  value={waPhone}
                  onChange={(e) => setWaPhone(e.target.value)}
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setWaModalLink(null)}
                  className="btn-ghost btn-sm"
                >
                  {tr("Annuler", "Cancel")}
                </button>
                <button
                  type="submit"
                  disabled={waSending}
                  className="btn-primary btn-sm"
                >
                  {waSending ? tr("Envoi en cours…", "Sending…") : tr("Envoyer maintenant", "Send now")}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

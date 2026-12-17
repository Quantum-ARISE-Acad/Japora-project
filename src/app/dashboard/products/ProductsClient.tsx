"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { formatMoney, parseSizes } from "@/lib/utils";
import { compressImage } from "@/lib/client-image";
import AssetDownloads from "./AssetDownloads";
import { AuroraIsoscout } from "@/components/aurora";
import ProductPlaceholder from "@/components/ProductPlaceholder";
import { usePublicLang } from "@/components/PublicLanguageProvider";
import Glyph from "@/components/Glyph";
import VendorReviewsManager, { type VendorReviewItem } from "@/components/VendorReviewsManager";

type Product = {
  id: string;
  name: string;
  description: string;
  priceCents: number;
  /** Secret minimum price for automatic bargaining (vendor only). */
  minPriceCents?: number | null;
  imageUrl: string;
  sizes: string;
  stock: number;
  isActive: boolean;
  condition?: string;
  collectionId?: string | null;
  reviewCount?: number;
  averageRating?: number | null;
  unansweredReviewCount?: number;
};

type CollectionRef = {
  id: string;
  name: string;
  slug: string;
};

type FormState = {
  name: string;
  price: string;
  minPrice: string;
  description: string;
  sizes: string;
  stock: string;
  imageUrl: string;
  isActive: boolean;
  condition: string;
  collectionId: string;
};

const EMPTY_FORM: FormState = {
  name: "",
  price: "",
  minPrice: "",
  description: "",
  sizes: "",
  stock: "0",
  imageUrl: "",
  isActive: true,
  condition: "new",
  collectionId: "",
};

export default function ProductsClient({
  initialProducts,
  initialReviews = [],
  initialReviewsOpen = false,
  initialReviewProductId = "",
  collections = [],
  currency,
  shopSlug,
}: {
  initialProducts: Product[];
  initialReviews?: VendorReviewItem[];
  initialReviewsOpen?: boolean;
  initialReviewProductId?: string;
  collections?: CollectionRef[];
  currency: string;
  shopSlug: string;
}) {
  const router = useRouter();
  const { tr } = usePublicLang();
  const [products, setProducts] = useState<Product[]>(initialProducts);
  const [reviews, setReviews] = useState<VendorReviewItem[]>(initialReviews);
  const [reviewsOpen, setReviewsOpen] = useState(initialReviewsOpen);
  const [reviewProductFilter, setReviewProductFilter] = useState(initialReviewProductId);
  const [open, setOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [uploading, setUploading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [importing, setImporting] = useState(false);
  const [importMsg, setImportMsg] = useState("");

  // Search, filter, view mode and sorting state
  const [searchQuery, setSearchQuery] = useState("");
  const [stockFilter, setStockFilter] = useState<"all" | "in_stock" | "low_stock" | "out_of_stock">("all");
  const [sortBy, setSortBy] = useState<"default" | "stock_asc" | "price_asc" | "price_desc" | "reviews_desc">("default");
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");

  const reviewStatsByProduct = useMemo(() => {
    const map = new Map<string, { count: number; avg: number; unanswered: number }>();
    for (const r of reviews) {
      const cur = map.get(r.productId) ?? { count: 0, avg: 0, unanswered: 0 };
      const nextCount = cur.count + 1;
      cur.avg = Number(((cur.avg * cur.count + r.rating) / nextCount).toFixed(1));
      cur.count = nextCount;
      if (!r.reply || r.reply.trim() === "") cur.unanswered += 1;
      map.set(r.productId, cur);
    }
    return map;
  }, [reviews]);

  const totalReviews = reviews.length;
  const unansweredTotal = useMemo(
    () => reviews.filter((r) => !r.reply || r.reply.trim() === "").length,
    [reviews],
  );
  const overallAvg = useMemo(
    () =>
      totalReviews > 0
        ? Number((reviews.reduce((sum, r) => sum + r.rating, 0) / totalReviews).toFixed(1))
        : null,
    [reviews, totalReviews],
  );

  function openProductReviews(productId = "") {
    setReviewProductFilter(productId);
    setReviewsOpen(true);
  }

  const filteredProducts = useMemo(() => {
    let list = [...products];

    // Search query
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase().trim();
      list = list.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.description.toLowerCase().includes(q) ||
          (p.condition && p.condition.toLowerCase().includes(q)),
      );
    }

    // Stock filter
    if (stockFilter === "in_stock") {
      list = list.filter((p) => p.stock > 0);
    } else if (stockFilter === "low_stock") {
      list = list.filter((p) => p.stock > 0 && p.stock <= 3);
    } else if (stockFilter === "out_of_stock") {
      list = list.filter((p) => p.stock === 0);
    }

    // Sort
    if (sortBy === "stock_asc") {
      list.sort((a, b) => a.stock - b.stock);
    } else if (sortBy === "price_asc") {
      list.sort((a, b) => a.priceCents - b.priceCents);
    } else if (sortBy === "price_desc") {
      list.sort((a, b) => b.priceCents - a.priceCents);
    } else if (sortBy === "reviews_desc") {
      list.sort((a, b) => {
        const ca = reviewStatsByProduct.get(a.id)?.count ?? a.reviewCount ?? 0;
        const cb = reviewStatsByProduct.get(b.id)?.count ?? b.reviewCount ?? 0;
        return cb - ca;
      });
    }

    return list;
  }, [products, searchQuery, stockFilter, sortBy, reviewStatsByProduct]);

  async function importFromWhatsApp() {
    setImporting(true);
    setImportMsg("");
    const res = await fetch("/api/products/import", { method: "POST" });
    const data = await res.json().catch(() => ({}));
    setImporting(false);
    if (!res.ok) {
      setImportMsg(data.error || tr("Impossible de joindre WhatsApp Business. Connectez-le d’abord.", "Couldn't reach WhatsApp Business. Connect it first."));
      return;
    }
    setImportMsg(tr(
      `${data.count} produit${data.count === 1 ? "" : "s"} importé${data.count === 1 ? "" : "s"} (${data.skipped} ignoré${data.skipped === 1 ? "" : "s"}).`,
      `Imported ${data.count} product${data.count === 1 ? "" : "s"} (${data.skipped} skipped).`,
    ));
    if (data.count > 0) await reload();
  }

  async function reload() {
    const [res, revRes] = await Promise.all([
      fetch("/api/products"),
      fetch("/api/reviews?mine=1&take=100"),
    ]);
    if (res.ok) {
      const data = await res.json();
      setProducts(data.products);
    }
    if (revRes.ok) {
      const revData = await revRes.json();
      if (Array.isArray(revData.reviews)) {
        setReviews(revData.reviews);
      }
    }
    router.refresh();
  }

  function openAdd() {
    setForm(EMPTY_FORM);
    setEditingId(null);
    setError("");
    setOpen(true);
  }

  function openEdit(p: Product) {
    setForm({
      name: p.name,
      price: (p.priceCents / 100).toString(),
      minPrice: p.minPriceCents ? (p.minPriceCents / 100).toString() : "",
      description: p.description,
      sizes: p.sizes,
      stock: p.stock.toString(),
      imageUrl: p.imageUrl,
      isActive: p.isActive,
      condition: p.condition || "new",
      collectionId: p.collectionId || "",
    });
    setEditingId(p.id);
    setError("");
    setOpen(true);
  }

  function duplicateProduct(p: Product) {
    setForm({
      name: `${p.name} (${tr("copie", "copy")})`,
      price: (p.priceCents / 100).toString(),
      minPrice: p.minPriceCents ? (p.minPriceCents / 100).toString() : "",
      description: p.description,
      sizes: p.sizes,
      stock: p.stock.toString(),
      imageUrl: p.imageUrl,
      isActive: true,
      condition: p.condition || "new",
      collectionId: p.collectionId || "",
    });
    setEditingId(null);
    setError("");
    setOpen(true);
  }

  async function quickAdjustStock(p: Product, delta: number) {
    const newStock = Math.max(0, p.stock + delta);
    setProducts((list) =>
      list.map((item) => (item.id === p.id ? { ...item, stock: newStock } : item)),
    );

    try {
      await fetch(`/api/products/${p.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stock: newStock }),
      });
    } catch {
      await reload();
    }
  }

  async function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    const original = e.target.files?.[0];
    if (!original) return;
    setUploading(true);
    setError("");
    let toUpload: File = original;
    try {
      toUpload = await compressImage(original, { maxDim: 1200, quality: 0.82 });
    } catch {
      toUpload = original;
    }
    const fd = new FormData();
    fd.append("file", toUpload);
    fd.append("folder", "products");
    const res = await fetch("/api/upload", { method: "POST", body: fd });
    const data = await res.json().catch(() => ({}));
    setUploading(false);
    if (!res.ok) {
      setError(data.error || tr("Échec du téléversement.", "Upload failed"));
      return;
    }
    setForm((f) => ({ ...f, imageUrl: data.url }));
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError("");

    const payload = {
      name: form.name.trim(),
      price: form.price,
      minPrice: form.minPrice.trim() || null,
      description: form.description.trim(),
      sizes: form.sizes.trim(),
      stock: parseInt(form.stock, 10) || 0,
      imageUrl: form.imageUrl.trim(),
      isActive: form.isActive,
      condition: form.condition,
      collectionId: form.collectionId || null,
    };

    const url = editingId ? `/api/products/${editingId}` : "/api/products";
    const method = editingId ? "PATCH" : "POST";

    const res = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    setSaving(false);
    if (!res.ok) {
      setError(data.error || tr("Impossible d’enregistrer le produit.", "Could not save product."));
      return;
    }
    setOpen(false);
    await reload();
  }

  async function toggleActive(p: Product) {
    const res = await fetch(`/api/products/${p.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isActive: !p.isActive }),
    });
    if (res.ok) {
      setProducts((all) =>
        all.map((item) => (item.id === p.id ? { ...item, isActive: !item.isActive } : item)),
      );
    }
  }

  async function remove(p: Product) {
    if (!confirm(tr(`Supprimer « ${p.name} » ?`, `Delete "${p.name}"?`))) return;
    const res = await fetch(`/api/products/${p.id}`, { method: "DELETE" });
    if (res.ok) {
      setProducts((all) => all.filter((item) => item.id !== p.id));
    }
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="a-headline-md text-arctic-900">{tr("Produits", "Products")}</h1>
          <p className="text-sm text-arctic-600">
            {products.length} {tr(products.length === 1 ? "produit dans votre catalogue." : "produits dans votre catalogue.", products.length === 1 ? "product in your catalog." : "products in your catalog.")}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => openProductReviews("")}
            className="btn-ghost text-xs font-semibold inline-flex items-center gap-1.5"
          >
            <Glyph name="star-filled" size={12} className="text-aurora-warning-text" />
            <span>
              {overallAvg !== null
                ? `${overallAvg} · ${totalReviews} ${tr("avis", totalReviews === 1 ? "review" : "reviews")}`
                : tr("Avis clients (0)", "Customer reviews (0)")}
            </span>
            {unansweredTotal > 0 && (
              <span
                className="rounded-full bg-aurora-warning-bg0 px-1.5 py-0.5 text-[10px] font-bold leading-none text-white"
                title={tr(`${unansweredTotal} avis sans réponse`, `${unansweredTotal} unanswered`)}
              >
                {unansweredTotal}
              </span>
            )}
          </button>
          <a
            href="/dashboard/deals"
            className="btn-ghost btn-sm font-semibold inline-flex items-center gap-1.5"
          >
            <Glyph name="sparkle" size={13} />
            <span>{tr("Deals & Offres", "Shop Deals")}</span>
          </a>
          <button
            onClick={importFromWhatsApp}
            disabled={importing}
            className="btn-ghost btn-sm font-semibold"
            title={tr("Importer les produits du catalogue Meta WhatsApp Cloud", "Import products from your Meta WhatsApp Cloud catalog")}
          >
            {importing ? tr("Importation…", "Importing…") : `${tr("Importer depuis WhatsApp", "Import from WhatsApp")}`}
          </button>
          <button onClick={openAdd} className="btn-primary">
            + {tr("Ajouter un produit", "Add product")}
          </button>
        </div>
      </div>

      {importMsg && (
        <div className="rounded-shape-md bg-arctic-200/65 px-4 py-2 text-xs text-arctic-800">
          {importMsg}
        </div>
      )}

      {/* Filter and Search Toolbar */}
      <div className="card flex flex-wrap items-center justify-between gap-3 p-3">
        <div className="flex flex-1 flex-wrap items-center gap-2">
          <input
            className="input min-w-[200px] flex-1 text-sm"
            aria-label={tr("Rechercher un produit", "Search products")}
            placeholder={tr("Rechercher par nom ou description…", "Search by name or description…")}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />

          <select
            value={stockFilter}
            onChange={(e) => setStockFilter(e.target.value as typeof stockFilter)}
            className="input !w-auto text-xs font-medium"
          >
            <option value="all">{tr("Tous les stocks", "All stock levels")} ({products.length})</option>
            <option value="in_stock">{tr("En stock", "In stock")}</option>
            <option value="low_stock">{tr("Stock faible (≤ 3)", "Low stock (≤ 3)")}</option>
            <option value="out_of_stock">{tr("Épuisé (0)", "Out of stock (0)")}</option>
          </select>

          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as typeof sortBy)}
            className="input !w-auto text-xs font-medium"
          >
            <option value="default">{tr("Tri : date (récent)", "Sort: date (newest)")}</option>
            <option value="stock_asc">{tr("Stock (à réapprovisionner d’abord)", "Stock (restock first)")}</option>
            <option value="price_asc">{tr("Prix croissant", "Price: low to high")}</option>
            <option value="price_desc">{tr("Prix décroissant", "Price: high to low")}</option>
            <option value="reviews_desc">{tr("Plus d’avis clients", "Most customer reviews")}</option>
          </select>
        </div>

        {/* View Mode Toggle */}
        <div className="flex items-center rounded-lg border border-arctic-300/40 p-0.5">
          <button
            type="button"
            onClick={() => setViewMode("grid")}
            className={`rounded-shape-sm px-2.5 py-1 text-xs font-semibold ${
              viewMode === "grid" ? "bg-arctic-800 text-white" : "products-view-toggle-inactive text-arctic-600 hover:text-arctic-900"
            }`}
            title={tr("Vue en grille", "Grid view")}
          >
            {tr("Grille", "Grid")}
          </button>
          <button
            type="button"
            onClick={() => setViewMode("list")}
            className={`rounded-shape-sm px-2.5 py-1 text-xs font-semibold ${
              viewMode === "list" ? "bg-arctic-800 text-white" : "products-view-toggle-inactive text-arctic-600 hover:text-arctic-900"
            }`}
            title={tr("Vue en liste", "List view")}
          >
            {tr("Liste", "List")}
          </button>
        </div>
      </div>

      {products.length === 0 ? (
        <div className="glass glass-edge rounded-shape-lg p-6">
          <AuroraIsoscout
            variant="products"
            title={tr("Votre catalogue est vide", "Your shelf is empty")}
            body={tr(
              "Ajoutez votre premier produit — photo, prix, stock — pour activer votre catalogue. Vos clients le verront immédiatement et le bot répondra automatiquement aux questions sur les prix.",
              "Add your first item — photo, price, stock — and your catalog link starts working. Customers see it in seconds, the bot answers price questions automatically.",
            )}
            action={
              <button onClick={openAdd} className="btn-primary">
                + {tr("Ajouter un produit", "Add product")}
              </button>
            }
          />
        </div>
      ) : filteredProducts.length === 0 ? (
        <div className="card p-12 text-center text-arctic-600">
          <p className="text-sm">{tr("Aucun produit ne correspond à vos filtres.", "No products match your filters.")}</p>
          <button
            onClick={() => {
              setSearchQuery("");
              setStockFilter("all");
            }}
            className="btn-ghost btn-sm mt-2"
          >
            {tr("Réinitialiser les filtres", "Reset filters")}
          </button>
        </div>
      ) : viewMode === "grid" ? (
        /* GRID VIEW */
        <div className="grid grid-cols-2 gap-4 md:grid-cols-3 lg:grid-cols-4">
          {filteredProducts.map((p) => {
            const sizes = parseSizes(p.sizes);
            return (
              <div key={p.id} className="card group flex flex-col overflow-hidden">
                <div className="relative aspect-square bg-arctic-200/65">
                  {p.imageUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={p.imageUrl} alt={p.name} className="h-full w-full object-cover" />
                  ) : (
                    <ProductPlaceholder name={p.name} size="md" />
                  )}

                  <div className="absolute left-2 top-2 flex flex-col gap-1">
                    {!p.isActive && (
                      <span className="rounded bg-arctic-900/80 px-2 py-0.5 text-xs font-semibold text-white">
                        {tr("Masqué", "Hidden")}
                      </span>
                    )}
                    {p.condition && p.condition !== "new" && (
                      <span className="rounded bg-black/70 px-2 py-0.5 text-[10px] font-semibold text-white capitalize backdrop-blur">
                        {p.condition === "used"
                          ? tr("Occasion", "Used")
                          : tr("Reconditionné", "Refurbished")}
                      </span>
                    )}
                  </div>

                  <span
                    className={
                      "absolute right-2 top-2 rounded px-2 py-0.5 text-xs font-semibold " +
                      (p.stock === 0
                        ? "bg-aurora-error text-white"
                        : p.stock <= 3
                          ? "bg-aurora-warning text-white"
                          : "bg-white/90 text-arctic-800")
                    }
                  >
                    {p.stock === 0 ? tr("Épuisé", "Out of stock") : `${p.stock} ${tr("en stock", "in stock")}`}
                  </span>
                </div>

                <div className="flex flex-1 flex-col space-y-2 p-3">
                  <div className="flex items-start justify-between gap-2">
                    <h2 className="font-semibold leading-tight text-arctic-900">{p.name}</h2>
                    <span className="whitespace-nowrap font-bold text-brand-dark">
                      {formatMoney(p.priceCents, currency)}
                    </span>
                  </div>

                  {/* Customer Rating Row */}
                  {(() => {
                    const rs = reviewStatsByProduct.get(p.id);
                    const rCount = rs ? rs.count : (p.reviewCount ?? 0);
                    const rAvg = rs ? rs.avg : (p.averageRating ?? null);
                    const rUnans = rs ? rs.unanswered : (p.unansweredReviewCount ?? 0);
                    return (
                      <button
                        type="button"
                        onClick={() => openProductReviews(p.id)}
                        className="flex w-full items-center justify-between rounded-shape-xs bg-aurora-warning-bg px-2 py-1 text-left text-xs transition hover:bg-aurora-warning/15"
                      >
                        {rCount > 0 ? (
                          <span className="flex items-center gap-1 font-medium text-aurora-warning-text">
                            <Glyph name="star-filled" size={12} className="text-aurora-warning-text" />
                            <span>{rAvg}</span>
                            <span className="text-arctic-600">
                              ({rCount} {tr("avis", rCount === 1 ? "review" : "reviews")})
                            </span>
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-[11px] text-arctic-600">
                            <Glyph name="star" size={11} />
                            {tr("Aucun avis client", "No reviews yet")}
                          </span>
                        )}
                        {rUnans > 0 && (
                          <span className="rounded-full bg-aurora-warning px-1.5 py-0.5 text-[10px] font-bold leading-none text-white">
                            {tr(`${rUnans} à répondre`, `${rUnans} to reply`)}
                          </span>
                        )}
                      </button>
                    );
                  })()}

                  {/* Quick Stock Adjuster */}
                  <div className="flex items-center justify-between rounded-lg border border-arctic-300/40 bg-arctic-100/40 px-2 py-1 text-xs">
                    <span className="text-arctic-600">{tr("Stock :", "Stock:")}</span>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => quickAdjustStock(p, -1)}
                        className="grid h-6 w-6 place-items-center rounded bg-white font-bold shadow-xs hover:bg-arctic-200"
                        title={tr("Diminuer le stock", "Decrease stock")}
                      >
                        -
                      </button>
                      <span className="w-7 text-center font-bold">{p.stock}</span>
                      <button
                        type="button"
                        onClick={() => quickAdjustStock(p, 1)}
                        className="grid h-6 w-6 place-items-center rounded bg-white font-bold shadow-xs hover:bg-arctic-200"
                        title={tr("Augmenter le stock", "Increase stock")}
                      >
                        +
                      </button>
                    </div>
                  </div>

                  {sizes.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {sizes.map((s) => (
                        <span key={s} className="rounded bg-arctic-200/65 px-1.5 py-0.5 text-[11px] text-arctic-700">
                          {s}
                        </span>
                      ))}
                    </div>
                  )}

                  <div className="mt-auto flex flex-wrap gap-1.5 pt-2">
                    <button onClick={() => openEdit(p)} className="btn-ghost btn-sm flex-1">
                      {tr("Modifier", "Edit")}
                    </button>
                    <button
                      onClick={() => duplicateProduct(p)}
                      className="btn-ghost btn-sm"
                      title={tr("Dupliquer ce produit", "Duplicate this product")}
                    >
                      {tr("Copier", "Copy")}
                    </button>
                    <button
                      onClick={() => toggleActive(p)}
                      className="btn-ghost btn-sm"
                      title={p.isActive ? tr("Masquer", "Hide") : tr("Afficher", "Show")}
                    >
                      {p.isActive ? tr("Masquer", "Hide") : tr("Afficher", "Show")}
                    </button>
                    <button
                      onClick={() => remove(p)}
                      aria-label={tr("Supprimer le produit", "Delete product")}
                      className="btn-danger btn-sm btn-icon"
                    >
                      <Glyph name="close" size={16} />
                    </button>
                  </div>

                  <AssetDownloads
                    productId={p.id}
                    productName={p.name}
                    priceText={formatMoney(p.priceCents, currency)}
                    shopSlug={shopSlug}
                  />
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        /* LIST VIEW */
        <div className="card divide-y divide-arctic-300/40 overflow-hidden">
          {filteredProducts.map((p) => (
            <div key={p.id} className="flex flex-wrap items-center justify-between gap-4 p-4 hover:bg-arctic-50/50">
              <div className="flex items-center gap-3 min-w-[240px] flex-1">
                <div className="h-12 w-12 shrink-0 overflow-hidden rounded-lg bg-arctic-200/65">
                  {p.imageUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={p.imageUrl} alt={p.name} className="h-full w-full object-cover" />
                  ) : (
                    <ProductPlaceholder name={p.name} size="sm" />
                  )}
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-arctic-900 truncate">{p.name}</span>
                    {p.condition && p.condition !== "new" && (
                      <span className="rounded bg-arctic-200 px-1.5 py-0.2 text-[10px] font-semibold text-arctic-700">
                        {p.condition === "used" ? tr("Occasion", "Used") : tr("Reconditionné", "Refurbished")}
                      </span>
                    )}
                    {!p.isActive && (
                      <span className="rounded bg-arctic-300 px-1.5 py-0.2 text-[10px] text-arctic-600">
                        {tr("Masqué", "Hidden")}
                      </span>
                    )}
                    {(() => {
                      const rs = reviewStatsByProduct.get(p.id);
                      const rCount = rs ? rs.count : (p.reviewCount ?? 0);
                      const rAvg = rs ? rs.avg : (p.averageRating ?? null);
                      const rUnans = rs ? rs.unanswered : (p.unansweredReviewCount ?? 0);
                      return (
                        <button
                          type="button"
                          onClick={() => openProductReviews(p.id)}
                          className="inline-flex items-center gap-1 rounded-full bg-aurora-warning-bg px-2 py-0.5 text-[11px] font-medium text-aurora-warning-text hover:opacity-90"
                        >
                          <Glyph name="star-filled" size={12} className="text-aurora-warning-text" />
                          {rCount > 0 ? `${rAvg} (${rCount})` : "0"}
                          {rUnans > 0 && (
                            <span className="ml-0.5 inline-block h-1.5 w-1.5 rounded-full bg-aurora-warning" />
                          )}
                        </button>
                      );
                    })()}
                  </div>
                  <div className="text-xs text-arctic-600 truncate">{p.description || tr("Sans description", "No description")}</div>
                </div>
              </div>

              {/* Price & Stock Adjustment */}
              <div className="flex items-center gap-6">
                <div className="font-bold text-brand-dark min-w-[80px] text-right">
                  {formatMoney(p.priceCents, currency)}
                </div>

                <div className="flex items-center gap-1.5 rounded-lg border border-arctic-300/40 px-2 py-1">
                  <button
                    type="button"
                    onClick={() => quickAdjustStock(p, -1)}
                    className="grid h-5 w-5 place-items-center rounded bg-arctic-100 text-xs font-bold hover:bg-arctic-200"
                  >
                    -
                  </button>
                  <span className="w-6 text-center text-xs font-bold">{p.stock}</span>
                  <button
                    type="button"
                    onClick={() => quickAdjustStock(p, 1)}
                    className="grid h-5 w-5 place-items-center rounded bg-arctic-100 text-xs font-bold hover:bg-arctic-200"
                  >
                    +
                  </button>
                </div>

                {/* Actions */}
                <div className="flex items-center gap-1">
                  <button onClick={() => openEdit(p)} className="btn-ghost btn-sm">
                    {tr("Modifier", "Edit")}
                  </button>
                  <button onClick={() => duplicateProduct(p)} className="btn-ghost btn-sm" title={tr("Dupliquer", "Duplicate")}>
                    {tr("Copier", "Copy")}
                  </button>
                  <button onClick={() => toggleActive(p)} className="btn-ghost btn-sm">
                    {p.isActive ? tr("Masquer", "Hide") : tr("Afficher", "Show")}
                  </button>
                  <button onClick={() => remove(p)} className="btn-danger btn-sm">
                    {tr("Supprimer", "Delete")}
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Add / Edit Modal */}
      {open && (
        <div className="fixed inset-0 z-30 grid place-items-center bg-arctic-900/40 p-4">
          <div className="card w-full max-w-lg overflow-hidden flex flex-col max-h-[92dvh]">
            <div className="flex items-center justify-between border-b border-arctic-400/30 px-5 py-3 shrink-0">
              <h2 className="font-bold text-arctic-900">
                {editingId ? tr("Modifier le produit", "Edit product") : tr("Ajouter un produit", "Add product")}
              </h2>
              <button
                onClick={() => setOpen(false)}
                aria-label={tr("Fermer", "Close")}
                className="grid min-h-6 min-w-6 place-items-center rounded-shape-sm text-arctic-600 hover:text-arctic-800"
              >
                <Glyph name="close" size={16} />
              </button>
            </div>
            <form onSubmit={save} className="flex-1 max-h-[80dvh] space-y-4 overflow-y-auto overscroll-contain p-5">
              <div className="flex gap-4">
                <div className="grid h-24 w-24 shrink-0 place-items-center overflow-hidden rounded-lg bg-arctic-200/65">
                  {form.imageUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={form.imageUrl} alt="" className="h-full w-full object-cover" />
                  ) : (
                    <ProductPlaceholder name={form.name || "P"} size="md" />
                  )}
                </div>
                <div className="flex-1">
                  <label htmlFor="productsclient-1" className="label">{tr("Photo du produit", "Product photo")}</label>
                  <input id="productsclient-1"
                    type="file"
                    accept="image/*"
                    onChange={onFile}
                    className="block w-full text-sm text-arctic-600 file:mr-3 file:rounded-lg file:border-0 file:bg-brand/10 file:px-3 file:py-2 file:text-sm file:font-semibold file:text-brand-dark hover:file:bg-brand/20"
                  />
                  {uploading && <p className="mt-1 text-xs text-arctic-600">{tr("Téléversement…", "Uploading…")}</p>}
                </div>
              </div>

              <div>
                <label htmlFor="productsclient-2" className="label">{tr("Nom", "Name")}</label>
                <input id="productsclient-2"
                  className="input"
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  required
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="label" htmlFor="product-price">
                    {tr("Prix affiché", "Shown price")} ({currency})
                  </label>
                  <input
                    id="product-price"
                    className="input"
                    inputMode="decimal"
                    placeholder="0.00"
                    value={form.price}
                    onChange={(e) => setForm({ ...form, price: e.target.value })}
                    required
                  />
                </div>
                <div>
                  <label className="label" htmlFor="product-min-price">
                    {tr("Prix minimum (secret)", "Minimum price (secret)")} ({currency})
                  </label>
                  <input
                    id="product-min-price"
                    className="input"
                    inputMode="decimal"
                    placeholder={tr("Facultatif", "Optional")}
                    value={form.minPrice}
                    onChange={(e) => setForm({ ...form, minPrice: e.target.value })}
                    aria-describedby="product-min-price-help"
                  />
                </div>
                <p id="product-min-price-help" className="col-span-2 -mt-1 text-xs text-arctic-600">
                  {tr(
                    "Les clients voient seulement le prix affiché. Si vous indiquez un prix minimum, l’assistant WhatsApp marchande seul et accepte toute offre à partir de ce prix, sans jamais descendre en dessous. Sans prix minimum, chaque offre vous est envoyée pour validation.",
                    "Customers only see the shown price. With a minimum price, the WhatsApp assistant bargains on its own and accepts any offer from that price, never below it. Without one, every offer is sent to you for approval.",
                  )}{" "}
                  <a href="/dashboard/deals" className="font-semibold text-brand-dark hover:underline">
                    {tr("Configurer les deals & offres de ma boutique →", "Configure my shop's deals & offers →")}
                  </a>
                </p>
                <div>
                  <label className="label" htmlFor="product-stock">
                    {tr("Quantité en stock", "Stock count")}
                  </label>
                  <input
                    id="product-stock"
                    className="input"
                    inputMode="numeric"
                    value={form.stock}
                    onChange={(e) => setForm({ ...form, stock: e.target.value })}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="productsclient-3" className="label">{tr("État du produit", "Product condition")}</label>
                  <select id="productsclient-3"
                    className="input"
                    value={form.condition}
                    onChange={(e) => setForm({ ...form, condition: e.target.value })}
                  >
                    <option value="new">{tr("Neuf", "New")}</option>
                    <option value="used">{tr("Occasion", "Used")}</option>
                    <option value="refurbished">{tr("Reconditionné", "Refurbished")}</option>
                  </select>
                </div>

                <div>
                  <label htmlFor="productsclient-4" className="label">{tr("Collection (facultative)", "Collection (optional)")}</label>
                  <select id="productsclient-4"
                    className="input"
                    value={form.collectionId}
                    onChange={(e) => setForm({ ...form, collectionId: e.target.value })}
                  >
                    <option value="">— {tr("Aucune collection", "No collection")} —</option>
                    {collections.map((c) => (
                      <option key={c.id} value={c.id}>
                        <Glyph name="folder" size={14} /> {c.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label htmlFor="productsclient-5" className="label">{tr("Tailles / variantes (séparées par des virgules, facultatif)", "Sizes / variants (comma-separated, optional)")}</label>
                <input id="productsclient-5"
                  className="input"
                  placeholder="S, M, L, XL"
                  value={form.sizes}
                  onChange={(e) => setForm({ ...form, sizes: e.target.value })}
                />
              </div>

              <div>
                <label htmlFor="productsclient-6" className="label">{tr("Description (facultative)", "Description (optional)")}</label>
                <textarea id="productsclient-6"
                  className="input min-h-[72px]"
                  value={form.description}
                  onChange={(e) => setForm({ ...form, description: e.target.value })}
                />
              </div>

              <label className="flex items-center gap-2 text-sm text-arctic-800">
                <input
                  type="checkbox"
                  checked={form.isActive}
                  onChange={(e) => setForm({ ...form, isActive: e.target.checked })}
                  className="h-6 w-6 shrink-0 rounded-shape-xs border-arctic-400/45 text-brand focus:ring-brand"
                />
                {tr("Afficher dans le catalogue public", "Show in public catalog")}
              </label>

              {error && (
                <p className="rounded-lg bg-aurora-error-bg px-3 py-2 text-sm text-aurora-error-text">{error}</p>
              )}

              <div className="flex justify-end gap-2 pt-1">
                <button type="button" onClick={() => setOpen(false)} className="btn-ghost">
                  {tr("Annuler", "Cancel")}
                </button>
                <button className="btn-primary" disabled={saving || uploading}>
                  {saving
                    ? tr("Enregistrement…", "Saving…")
                    : editingId
                      ? tr("Enregistrer les modifications", "Save changes")
                      : tr("Ajouter le produit", "Add product")}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Seller Customer Reviews Modal */}
      {reviewsOpen && (
        <div className="fixed inset-0 z-40 grid place-items-center bg-arctic-900/50 p-4 backdrop-blur-xs">
          <div className="card w-full max-w-2xl overflow-hidden flex flex-col max-h-[92dvh] shadow-2xl">
            <div className="flex items-center justify-between border-b border-arctic-400/30 bg-arctic-50 px-5 py-3.5 shrink-0">
              <div>
                <h2 className="font-bold text-arctic-900 flex items-center gap-2">
                  <span>{tr("Avis clients", "Customer reviews")}</span>
                  {overallAvg !== null && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-aurora-warning-bg px-2 py-0.5 text-xs font-semibold text-aurora-warning-text">
                      <Glyph name="star-filled" size={11} /> {overallAvg} ({totalReviews})
                    </span>
                  )}
                </h2>
                <p className="text-xs text-arctic-600">
                  {tr(
                    "Consultez les retours de vos acheteurs, répondez publiquement ou supprimez les avis indésirables.",
                    "Read buyer feedback, post public replies, or remove unwanted reviews.",
                  )}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setReviewsOpen(false)}
                aria-label={tr("Fermer", "Close")}
                className="grid min-h-6 min-w-6 place-items-center rounded-shape-sm p-1 text-arctic-600 hover:bg-arctic-200/60 hover:text-arctic-800"
              >
                <Glyph name="close" size={14} />
              </button>
            </div>

            <div className="flex-1 max-h-[80dvh] overflow-y-auto overscroll-contain p-5">
              <VendorReviewsManager
                reviews={reviews}
                onReviewsChange={setReviews}
                products={products.map((p) => ({ id: p.id, name: p.name }))}
                selectedProductId={reviewProductFilter}
                onSelectProductId={setReviewProductFilter}
                showFilters={true}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

# Japora

**Sell on WhatsApp. Get paid. Grow your hustle.**

Japora is a multi-vendor online and WhatsApp commerce platform built for micro-entrepreneurs, market stall owners, and small businesses, launching in **Togo first** and expanding across Francophone West Africa. Vendors manage one catalog that powers a public storefront, a searchable marketplace listing, automated WhatsApp and AI customer assistance, inline Mobile Money checkout, order tracking, receivables, and daily revenue summaries.

Pricing is **success-based, Togo-first (XOF)**: a free **Starter** tier (catalog, bot, and order tracking where customers pay the vendor directly and Japora takes 0%) and **Pay-as-you-sell**, a single **3%** fee on Japora-routed paid orders (Mobile Money processing included so the vendor keeps 97%), **free under 2,000 XOF** and **capped at 1,000 XOF per order**, with no monthly subscription required. Stripe remains available as an optional flat-fee subscription path. Pricing details live in [`gtm/01-PRICING.md`](./gtm/01-PRICING.md), and product copy guidelines live in [`BRAND_VOICE.md`](./BRAND_VOICE.md). Internal database, container, and package identifiers retain `wcatalog` / `soko` naming for backward compatibility.

---

## Table of Contents

- [Project Overview](#project-overview)
- [Technology Stack](#technology-stack)
- [Implemented Features](#implemented-features)
- [Testing and Validation](#testing-and-validation)
- [Project Structure](#project-structure)
- [Installation and Setup](#installation-and-setup)
- [Available Scripts](#available-scripts)
- [Pluggable Integrations](#pluggable-integrations)
- [Development Status and Current Issues](#development-status-and-current-issues)
- [Production Go-Live Checklist](#production-go-live-checklist)

---

## Project Overview

Small merchants selling over WhatsApp frequently manage product inquiries, price haggling, Mobile Money confirmations, customer credit notes, and stock counts manually across chat threads. Japora consolidates these workflows into three connected surfaces:

1. **Public Marketplace (`/marketplace`)**: Regional and category-based shop and product discovery across West and East African cities.
2. **Per-Vendor Storefront (`/shop/<slug>` and `/c/<slug>`)**: Mobile-friendly product catalog with variant selection, delivery zone fee calculation, customer reviews, printable QR codes, and an embedded AI shopping assistant.
3. **Seller Workspace (`/dashboard`)**: Authenticated merchant dashboard covering products, collections, Kanban order management, customer CRM, receivables, monthly bookkeeping, payment links, WhatsApp bot settings, marketing campaigns, and store analytics.

The platform follows a **stub-first architecture**: every external integration (WhatsApp Cloud API, payment gateways, email, object storage, and LLMs) degrades gracefully to a local database-backed stub or sandbox simulator when credentials are absent, allowing local development and automated testing without external API keys.

---

## Technology Stack

| Layer | Technologies Used in Repository |
| --- | --- |
| **Framework & UI** | Next.js 15 (App Router), React 19, TypeScript 5, Tailwind CSS 3, Aurora design system (light and dark themes), Anime.js, installable PWA (`src/app/manifest.ts`) |
| **Database & ORM** | Prisma 6 (`prisma/schema.prisma`), SQLite for local development and isolated test suites, PostgreSQL 14+/16 for production (`docker-compose.yml`, `deploy/compose/data.yml`) |
| **Authentication** | Clerk (`@clerk/nextjs` v7 for Google OAuth, Email OTP, and SMS OTP), local email/password (`bcryptjs`), WhatsApp 6-digit OTP (`src/lib/otp.ts`), `jose` HS256 `httpOnly` session cookies (`wc_session`) |
| **Payments** | FedaPay REST API v1 (active online rail for T-Money, Flooz/Moov, MTN MoMo, Celtiis, Visa/Mastercard) and Cash on Delivery; pluggable adapters in `src/lib/payments/` for PayGate Global, CinetPay, Paystack, Flutterwave, and M-Pesa Daraja; optional Stripe billing (`stripe`) |
| **Messaging & AI** | Meta WhatsApp Cloud API (webhooks, interactive buttons/lists, Flows, catalog import), Google Gemini (`gemini-2.5-flash` / `gemini-2.0-flash` for Q&A, photo search, and voice-note transcription), optional Anthropic (`claude-3-5-haiku-latest`) and OpenAI (`gpt-4o-mini`) text fallbacks |
| **Media & Storage** | Client-side browser image compression (`src/lib/client-image.ts`), optional server-side `sharp` resizing and EXIF stripping (`src/lib/image.ts`), local disk (`./public/uploads`), Firebase Storage, or S3-compatible object storage (`@aws-sdk/client-s3` for AWS S3, Cloudflare R2, Supabase Storage), SVG QR generation (`qrcode`) |
| **Infrastructure & CI/CD** | Docker multi-stage build (`Dockerfile`), Caddy reverse proxy, automated PostgreSQL backups, Prometheus + Grafana observability (`deploy/`), GitHub Actions 5-stage CI/CD pipeline (`.github/workflows/ci.yml`, `.github/workflows/cd.yml`) |

---

## Implemented Features

### Authentication and Account Lifecycle
- **Clerk & Local Auth**: Sign-up and sign-in via Google OAuth, Email OTP, and Phone/SMS OTP (`CustomSignIn`, `CustomSignUp`, `/sso-callback` redirecting cleanly to `/dashboard`), with automatic local fallback when Clerk keys are not configured.
- **Phone-First WhatsApp OTP**: 6-digit SHA-256-hashed OTP onboarding at `/start` (`/api/auth/otp/request` and `/api/auth/otp/verify`) with 10-minute expiry, attempt caps, and placeholder `wa_<phone>@japora.local` emails.
- **Password & Session Security**: `bcryptjs` password hashing, email verification tokens, password reset flow (`/forgot-password`, `/reset-password/[token]`), and per-IP/visitor sliding-window rate limiting.
- **Account Deletion & Re-registration**: Soft-delete tombstones (`DELETE /api/account`) anonymize deleted shops, clear Clerk bindings, deactivate products, hide the shop from `/marketplace` and `/c/[slug]`, sign out active browser sessions, and allow seamless re-registration with the same email or Google account.

### Store Management, Products, and Collections
- **Store Configuration**: Guided onboarding (`ShopOnboardingModal`, `StoreSetupCard`), shop profile customization, Aurora theme controls, delivery fee and neighborhood delivery zones (`src/lib/delivery.ts`), business hours, away messages, and JSON data export (`/api/account/export`).
- **Products & Variants (`/dashboard/products`)**: Full CRUD with grid and list views, search, stock-level filters, quick `+`/`-` stock controls, sizes/variants, product condition tags (`new`, `used`, `refurbished`), wholesale tiered pricing, deposit-backed pre-orders (`src/lib/preorder.ts`), and one-click Meta WhatsApp Business catalog import (`/api/products/import`).
- **Secret Bargaining Floor**: Vendors can set a private minimum price (`ProductPriceFloor`) used exclusively by the bargaining engine and never exposed in public catalog payloads.
- **Collections (`/dashboard/collections`)**: Group products into named collections with cover images and dedicated public URLs (`/c/[slug]/collection/[colSlug]`).
- **QR Codes & Social Share Kit**: Printable SVG stall and WhatsApp Assistant QR posters (`/api/qr`) plus downloadable WhatsApp Status / social product cards (`AssetDownloads`).

### Marketplace, Search, and Storefront Experience
- **Public Directory (`/marketplace`)**: Browse verified shops and products by African city/region (`/marketplace/[region]`) and category (`/marketplace/[region]/[category]`).
- **Search & Filtering (`src/lib/search.ts`)**: Accent-insensitive search across both shops and products with automatic relevance ranking and region/category filters.
- **Buyer Catalog (`/c/[slug]` & `/shop/[slug]`)**: Multi-currency display switcher, mobile-optimized checkout drawer (`dvh` dynamic viewport sizing and safe-area padding), store pickup or zone-based delivery pricing, shop follow button (`/api/follow`), and an animated `/how-to-use` walkthrough.

### Customer Reviews (Buyer and Seller Visibility)
- **Buyer Storefront Reviews**: Customers can view average product ratings, read seller replies, and submit 1-to-5 star reviews with comments inside product detail modals (`ProductReviews`, `GET/POST /api/reviews`).
- **Seller Review Management**: Sellers have full visibility into customer feedback on both **Dashboard Overview (`/dashboard`)** via a recent reviews card and **Products (`/dashboard/products`)** via per-product star badges, unanswered review counters, a "Most customer reviews" sort option, and a dedicated review management modal (`VendorReviewsManager`) supporting filters by product, rating, and unanswered status, public seller replies (`PATCH /api/reviews/[id]`), and review deletion (`DELETE /api/reviews/[id]`).

### Orders, Customers, Receivables, and Bookkeeping
- **Orders Kanban Board (`/dashboard/orders`)**: Visual workflow across `NEW`, `CONFIRMED`, `PAID`, `DELIVERED`, and `CANCELLED`, pending price-deal review, manual order entry, customer WhatsApp status notifications, and RFC 4180 CSV export (`src/lib/orders-csv.ts`).
- **Customer CRM (`/dashboard/customers`)**: Automatic phone-keyed customer profiles tracking order counts, lifetime spend, notes, marketing consent, and VIP/repeat segments (`src/lib/customer-segments.ts`).
- **Receivables (`/dashboard/receivables`)**: Credit and partial-payment ledger (`OPEN`, `PARTIAL`, `PAID`, `WRITTEN_OFF`) with due dates and one-click WhatsApp payment reminders.
- **Bookkeeping (`/dashboard/bookkeeping`)**: Monthly revenue, average order value, open receivables, and top-products summaries (`src/lib/bookkeeping.ts`, `/api/account/monthly-summary`) with CSV and printable PDF views.

### Payments and Payment Links
- **Inline Checkout (`/api/payments/checkout`)**: Offers **FedaPay REST API v1** (supporting T-Money, Flooz/Moov, MTN MoMo, Celtiis, and Visa/Mastercard in Sandbox and Live modes) alongside **Cash on Delivery**.
- **Zero-Decimal XOF Handling (`src/lib/currency.ts`)**: Safely converts internal hundredths/cents to major XOF units without 100x inflation and verifies amounts on callback/webhook settlement (`/api/payments/fedapay/callback`, `/api/payments/webhook/[provider]`).
- **Standalone Payment Links (`/dashboard/payment-links`)**: Vendors generate custom-amount FedaPay links (`/pay/link/[id]`) and share them directly over WhatsApp.

### WhatsApp Bot and AI Assistants
- **WhatsApp Cloud Webhook (`/api/whatsapp/webhook`)**: Supports shared-number multi-tenant routing via QR `(slug)` tags and an interactive shop picker (`src/lib/shop-picker.ts`), keyword intent parsing (`src/lib/bot.ts`), 3-round automated price bargaining (`src/lib/bargaining.ts`), interactive reply buttons, business-hours away messages (`src/lib/hours.ts`), human handoff pausing (`src/lib/handoff.ts`), and In-WhatsApp Flow checkout JSON (`/api/whatsapp/flow`). See `WHATSAPP_FEATURE_STRATEGY.md` for design context.
- **Gemini AI Upgrade (`src/lib/llm.ts`)**: Catalog-grounded answers for open-ended questions, WhatsApp voice-note transcription, and photo-to-product matching, guarded by a per-vendor daily call cap (`JAPORA_LLM_DAILY_CAP_PER_VENDOR`).
- **Storefront AI Widget (`ShopAiAssistant`, `/api/ai/shop-chat`)**: Floating 4-tab assistant on `/c/[slug]` for catalog Q&A, price deal proposals, direct ordering, and live order tracking (`/api/orders/track`).

### Marketing, Growth, and Store Analytics
- **Followers, Broadcasts & Campaigns**: Shop follower notifications (`/api/followers/notify`), segmented WhatsApp broadcasts with opt-out handling (`/dashboard/broadcasts`), trackable `/go/[ref]` Click-to-WhatsApp attribution links, human-approved cart recovery flows (`/dashboard/campaigns`), affiliate commission codes (`/dashboard/affiliates`), vendor referrals (`/dashboard/referral`), and 6 PM daily summaries (`/api/cron/daily-summary`).
- **Store Analytics (`/dashboard/analytics`)**: Dynamic period selector (`7 days`, `30 days`, `90 days`, and `All time`) controlling KPIs, funnel cutoffs, and the daily sales bar chart (`src/lib/analytics.ts`), clear seller-friendly KPI labels (*Money Collected*, *Money Still Owed*, *Average Order Value*, *Sales Conversion Rate*, *Returning Customers*, *WhatsApp Assistant Activity*), 5-stage storefront conversion funnel, status and acquisition-channel breakdowns, product performance table, stock health alerts, peak ordering hours, and CSV export.

---

## Testing and Validation

Automated tests run via `pnpm test` (`scripts/run-tests.ts`), which provisions isolated disposable SQLite databases per suite under `/tmp` and strips external provider credentials so tests never touch production services.

**Current automated suite status:** **41 test suites, 354 passing tests, 0 failures.**

| Validation Area | Test Suites & Tooling | What Is Verified |
| --- | --- | --- |
| **Authentication & Onboarding** | `auth.test.ts`, `clerk-signup-flow.test.ts`, `clerk-auth-finalize.test.ts`, `onboarding.test.ts` | Email/password validation, Clerk OAuth & OTP state transitions, session sync, soft-deleted vendor re-provisioning, store setup readiness |
| **Products, Search & Storefront** | `integration.test.ts`, `search.test.ts`, `uploads.test.ts`, `storage.test.ts`, `features.test.ts` | Product CRUD, secret price floors, accent-insensitive marketplace search, upload validation, local/S3 storage fallback, reviews & storefront flows |
| **Orders, Delivery & Bargaining** | `delivery.test.ts`, `orders-delivery.test.ts`, `orders-csv.test.ts`, `preorder.test.ts`, `bargaining.test.ts` | Zone-based XOF delivery fees, deposit & balance calculations, 3-round automated counter-offers bounded by `ProductPriceFloor`, RFC 4180 CSV export |
| **WhatsApp, QR Scan & AI** | `bot.test.ts`, `shop-picker.test.ts`, `stand-readiness.test.ts`, `whatsapp-number.test.ts`, `whatsapp-explain.test.ts`, `flow.test.ts`, `hours.test.ts`, `llm.test.ts` | QR `(slug)` scan routing on shared WhatsApp lines, country-code phone validation, bilingual FR/EN error diagnostics, Flow checkout payloads, human handoff, LLM prompt grounding and history normalization |
| **Payments, Billing & Marketing** | `currency.test.ts`, `ussd.test.ts`, `billing.test.ts`, `campaigns.test.ts`, `campaign-safety.test.ts`, `synthetic-recovery.test.ts`, `broadcast.test.ts`, `customer-segments.test.ts`, `cooperative.test.ts` | Zero-decimal XOF conversions, commission caps, explicit vendor approval gates before outbound recovery sends, broadcast queueing, customer segmentation |
| **Analytics & Event Bus** | `analytics.test.ts`, `telemetry.test.ts`, `bus.test.ts` | Dynamic `7d`, `30d`, `90d`, and uncapped `All time` chart series (replacing the former hardcoded 14-day window), no-data empty states, `sendBeacon` funnel deduplication, WASpine outbox persistence |
| **Responsive UI & Accessibility** | `ui-prefs-tokens.test.ts`, WCAG AA & viewport audit across 16 dashboard and public routes | Light and dark theme contrast ratios (WCAG AA semantic tokens), mobile `dvh` scrollable modals/drawers (checkout, product, collection, payment link, onboarding, and review dialogs), 375px/320px reflow without horizontal overflow, accessible form labels (`htmlFor`/`aria-label`), touch target sizing |
| **Security, i18n & CI Gates** | `.github/workflows/ci.yml`, `ratelimit.test.ts`, `errors.test.ts`, `scripts/i18n-audit.ts`, `scripts/ci/audit.cjs` | Full-history Gitleaks secret scan, tracked-secret blocker, high/critical production dependency audit, bilingual FR/EN string audit (`pnpm i18n:check`), sliding-window rate limits |

---

## Project Structure

```text
Japora-project/
├── prisma/
│   ├── schema.prisma           # Full data model (Vendor, Product, ProductPriceFloor, Collection,
│   │                           #   Review, Order, OrderItem, Customer, Receivable, PaymentIntent,
│   │                           #   PaymentLink, Campaign, Broadcast, Follower, Affiliate, Referral,
│   │                           #   FunnelEvent, WhatsAppMessage, BotEvent, BotHandoff, BusEvent...)
│   ├── migrations/             # Versioned SQL migrations for PostgreSQL / production
│   └── seed.ts                 # Idempotent demo shop seeder (Ada's Fashion House)
├── src/
│   ├── app/
│   │   ├── page.tsx            # Public landing page (LandingClient)
│   │   ├── how-to-use/         # Animated "How Japora Works" walkthrough
│   │   ├── marketplace/        # Public directory (/, [region]/, [region]/[category]/)
│   │   ├── shop/[slug]/        # Public shop profile card & WhatsApp QR banner
│   │   ├── c/[slug]/           # Orderable storefront catalog & collection pages
│   │   ├── pay/                # Order payment (/pay/[order]), payment links (/pay/link/[id]), sandbox
│   │   ├── login/, signup/, sso-callback/, start/, forgot-password/, reset-password/
│   │   ├── dashboard/          # Seller workspace: overview, orders, products, collections,
│   │   │                       #   customers, receivables, bookkeeping, payment-links, billing,
│   │   │                       #   analytics, broadcasts, campaigns, bot, affiliates, referral, settings
│   │   └── api/                # REST Route Handlers (auth, products, collections, reviews, orders,
│   │                           #   payments, payment-links, customers, receivables, campaigns,
│   │                           #   broadcasts, whatsapp, bot, ai, analytics, cron, health, metrics)
│   ├── components/             # Shared UI, Aurora primitives, Clerk auth forms, ShopAiAssistant,
│   │                           #   ProductReviews, VendorReviewsManager, QR banners, PublicHeader/Footer
│   ├── lib/                    # Core domain logic (auth, bot, bargaining, llm, analytics, delivery,
│   │   └── payments/           #   currency, campaigns, meta-marketing, whatsapp, storage, payments/*)
│   ├── i18n/                   # Locale dictionaries (en, fr, pcm, sw + wo, am, ha stubs)
│   ├── styles/                 # Aurora tokens (aurora.css) and motion rules (motion.css)
│   └── middleware.ts           # Clerk session handling, visitor cookie, webhook fast-path bypass
├── tests/                      # 41 automated unit and integration test suites
├── scripts/                    # Test runner, i18n audit, S3 upload migration, CI security checks
├── deploy/                     # Production Docker Compose, Caddy, backups, Prometheus/Grafana, mvp.sh
├── gtm/                        # Pricing, notifications, and beta recruitment documentation
├── DEPLOYMENT.md               # Production go-live runbook
├── BRAND_VOICE.md              # Product voice and copywriting rules
└── GIT_WORKFLOW.md             # Team branching and PR workflow
```

---

## Installation and Setup

> ### 🔐 Configuration `.env` pour l'équipe (Projet Privé)
> Le fichier `.env` contenant les variables d'environnement de développement de l'équipe n'est pas versionné sur Git pour des raisons de sécurité.
> - **Télécharger le fichier `.env` de l'équipe sur Google Drive** : [📂 Dossier Google Drive `.env` — Japora](https://drive.google.com/drive/folders/1XXs6psLdMgQMPkFWJYSFxkbAbfPUt4YR?usp=sharing)
> - Placez le fichier `.env` téléchargé directement à la racine du projet avant de lancer l'application.
> - Consultez également [`GIT_WORKFLOW.md`](./GIT_WORKFLOW.md) pour le fonctionnement des branches d'équipe (`develop`, `staging`, `main`).

### Prerequisites
- **Node.js** 20 or newer
- **pnpm** (v9+ recommended via Corepack)
- **SQLite** (used automatically in local development; no external database container required) or **Docker** (optional, if running local PostgreSQL via `docker-compose up -d`)

### Local Development Steps

```bash
# 1. Install dependencies (also generates the Prisma client via postinstall)
pnpm install

# 2. Configure environment variables
# Place the team .env file at the project root, or copy .env.example:
cp .env.example .env

# 3. Push Prisma schema to local SQLite and seed the demo shop
pnpm setup

# 4. Start the Next.js development server
pnpm dev
```

- `pnpm dev` starts the local development server on **`http://localhost:3010`** (configured in `package.json` to avoid port collisions with background Docker services on `http://localhost:5174`).
- If you run without Clerk keys (`NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` left empty), authentication automatically uses local email/password and demo accounts.

### Demo Login

| Field | Value |
| --- | --- |
| Email | `demo@wcatalog.app` |
| Password | `demo1234` |
| Shop | `/shop/adas-fashion` (also `/c/adas-fashion`) |

### Key Environment Variables (`.env.example`)

Never commit real secrets. All external integrations are optional for local development:

| Variable Group | Variables | Behavior When Unset |
| --- | --- | --- |
| **Core** | `DATABASE_URL`, `SESSION_SECRET`, `NEXT_PUBLIC_APP_URL` | Defaults to local SQLite (`file:./prisma/dev.db`) and dev session secret |
| **Clerk Auth** | `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY` | Falls back to local email/password auth |
| **FedaPay Payments** | `FEDAPAY_ENV`, `FEDAPAY_SANDBOX_PUBLIC_KEY`, `FEDAPAY_SANDBOX_SECRET_KEY`, `FEDAPAY_LIVE_PUBLIC_KEY`, `FEDAPAY_LIVE_SECRET_KEY`, `FEDAPAY_WEBHOOK_SECRET` | Uses built-in sandbox payment simulator |
| **WhatsApp Cloud API** | `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_BUSINESS_ACCOUNT_ID`, `NEXT_PUBLIC_WHATSAPP_BOT_NUMBER` | Runs in stub mode (messages logged to DB, not sent to Meta) |
| **AI / Gemini** | `GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `JAPORA_LLM_MODEL`, `JAPORA_LLM_DAILY_CAP_PER_VENDOR` | Falls back to deterministic keyword bot and template storefront replies |
| **Storage & Email** | `UPLOADS_DIR`, `FIREBASE_STORAGE_BUCKET`, `FIREBASE_API_KEY`, `STORAGE_S3_*`, `RESEND_API_KEY`, `EMAIL_FROM` | Saves uploads to `./public/uploads`; persists emails to `EmailMessage` table |
| **Cron & Ecosystem** | `CRON_SECRET`, `SPINE_URL`, `SPINE_PRODUCT_TOKEN`, `SOKO_API_URL`, `SOKO_SYNC_SECRET` | Cron endpoints require key when set; bus events stay queued in `BusEvent` |

---

## Available Scripts

All commands below are verified against `package.json`:

| Command | Description |
| --- | --- |
| `pnpm dev` | Start Next.js development server on port `3010` |
| `pnpm build` | Create an optimized production build and run type checks |
| `pnpm start` | Start the compiled Next.js production server |
| `pnpm setup` | Push the Prisma schema (`pnpm db:push`) and seed demo data (`pnpm db:seed`) |
| `pnpm test` | Run all 41 unit and database test suites in isolated temporary SQLite databases (`TEST_GROUP=unit` or `TEST_GROUP=database` supported) |
| `pnpm lint` | Run ESLint across the repository with zero warnings allowed |
| `pnpm lint:fix` | Run ESLint with automatic fixes |
| `pnpm i18n:check` | Audit bilingual UI strings via `scripts/i18n-audit.ts` |
| `pnpm db:push` | Sync `prisma/schema.prisma` directly with the configured database |
| `pnpm db:migrate` | Create and apply a Prisma migration in development |
| `pnpm db:deploy` | Apply pending Prisma migrations in staging/production |
| `pnpm db:seed` | Seed or reset the `Ada's Fashion House` demo shop |
| `pnpm db:reset` | Force-reset database migrations and re-seed |
| `pnpm db:studio` | Launch Prisma Studio GUI |
| `pnpm db:synthetic-recovery` | Generate synthetic abandoned-cart recovery demo data |
| `pnpm lh:mobile` | Run headless Chrome Lighthouse mobile performance check against `http://localhost:5174/` |

---

## Pluggable Integrations

### Payment Rails (`src/lib/payments/*`)

`providersForCurrency()` currently surfaces **FedaPay** and **Cash on Delivery** at storefront checkout. Additional regional adapters remain implemented in `src/lib/payments/` for multi-market expansion:

| Provider | Code Status | Checkout Active | Markets / Wallets | Env Vars |
| --- | --- | --- | --- | --- |
| **FedaPay** | Real (`fedapay.ts`) | Yes (Primary) | West Africa: T-Money, Flooz/Moov, MTN MoMo, Celtiis, Visa/Mastercard | `FEDAPAY_ENV`, `FEDAPAY_SANDBOX_*` / `FEDAPAY_LIVE_*`, `FEDAPAY_WEBHOOK_SECRET` |
| **Cash on Delivery** | Built-in (`cash.ts`) | Yes | Offline cash at pickup or delivery | Always enabled |
| **PayGate Global** | Real adapter (`paygate.ts`) | Not in active selector | Togo: T-Money, Flooz | `PAYGATE_AUTH_TOKEN` |
| **CinetPay** | Real adapter (`cinetpay.ts`) | Not in active selector | Francophone W&C Africa: Mobile Money & cards | `CINETPAY_API_KEY`, `CINETPAY_SITE_ID`, `CINETPAY_SECRET_KEY` |
| **Flutterwave** | Real adapter (`flutterwave.ts`) | Not in active selector | Pan-African incl. XOF | `FLUTTERWAVE_SECRET_KEY`, `FLUTTERWAVE_WEBHOOK_HASH` |
| **Paystack** | Real adapter (`paystack.ts`) | Not in active selector | NG / GH / KE / ZA | `PAYSTACK_SECRET_KEY`, `PAYSTACK_PUBLIC_KEY` |
| **M-Pesa (Daraja)** | Real adapter (`mpesa.ts`) | Not in active selector | KE / TZ | `MPESA_CONSUMER_KEY`, `MPESA_CONSUMER_SECRET`, `MPESA_SHORTCODE`, `MPESA_PASSKEY` |
| **Direct MoMo / Orange / Wave / Chipper** | Stub (`momo.ts`, `orange.ts`, `wave.ts`, `chipper.ts`) | No | Demo stub interfaces | `MOMO_*`, `ORANGE_*`, `WAVE_API_KEY`, `CHIPPER_*` |

### Messaging, Billing, and Storage

| Integration | Env Vars | Fallback When Unconfigured |
| --- | --- | --- |
| **WhatsApp Cloud API** | `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET`, `WHATSAPP_BUSINESS_ACCOUNT_ID` | Logs and stores messages in `WhatsAppMessage` (`stubbed`); skips signature check if `WHATSAPP_APP_SECRET` is blank |
| **Resend (Email)** | `RESEND_API_KEY`, `EMAIL_FROM` | Logs and stores emails in `EmailMessage` (`stubbed`) |
| **Object Storage** | `FIREBASE_STORAGE_BUCKET` + `FIREBASE_API_KEY`, or `STORAGE_S3_*` (see `deploy/README.md`) | Stores uploaded files locally in `./public/uploads` (`UPLOADS_DIR`) |
| **Stripe Billing (Optional)** | `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_ID` | Commission-based billing remains active; `/api/billing/*` returns `503` |

---

## Development Status and Current Issues

The table below distinguishes features that are fully operational in code from features that depend on external credentials or still have known limitations.

### Verified Subsystem Status

| Subsystem | Current Status | Technical Verification & Known Limitations |
| --- | --- | --- |
| **Analytics Date Ranges & Labels** | **Working (Fixed)** | Previously hardcoded to a 14-day chart window for `30d`, `90d`, and `all`. Fixed in `src/lib/analytics.ts` and `AnalyticsClient.tsx` (verified by `tests/analytics.test.ts`): `7 days`, `30 days`, `90 days`, and uncapped `All time` dynamically control chart bars, titles (`Daily Sales (Last 7/30/90 Days / All Time)`), empty states (`No sales recorded for this period.`), and business-friendly KPI labels. *Note:* `WhatsApp Assistant Activity` message totals and `Returning Customers` counts on the Analytics page remain all-time aggregates rather than period-windowed queries. |
| **How It Works Page (`/how-to-use`)** | **Working (Fixed)** | Previously, animated step cards (`[data-step]` / `[data-reveal]`) stayed hidden (`opacity: 0`) during client-side navigation. Fixed in `HowToUseClient.tsx` and `RevealObserver.tsx` so all steps render reliably across direct loads and menu transitions. |
| **Customer Reviews (Buyer & Seller)** | **Working (Fixed)** | Buyers can view and post reviews on product modals, and sellers can now view, filter, reply to, and delete reviews from both `/dashboard` and `/dashboard/products`. *Pending enhancement:* Reviews do not yet enforce verified-purchase checks or push real-time notifications when posted. |
| **Responsive UI & Accessibility** | **Working (Improved)** | Audited at `1440px`, `375px`, and `320px` in light and dark modes; WCAG AA contrast tokens, form label bindings, and mobile `dvh` scrolling across checkout and dashboard modals are in place. |
| **Automatic WhatsApp Replies** | **Implemented (Requires Meta Credentials for Live Delivery)** | Webhook routing, shared-number QR/list shop picker, keyword intents, 3-round bargaining, away hours, and human handoff work end-to-end and pass automated tests. However, without valid `WHATSAPP_TOKEN` + `WHATSAPP_PHONE_NUMBER_ID` and a public HTTPS webhook registered in Meta Business Manager, replies operate in **stub mode** (saved to the DB and visible in `/dashboard/bot`, not delivered to real phones). Out-of-window notifications (>24h) also require Meta-approved message templates. |
| **Payment Integration** | **FedaPay & Cash Active (Requires Live Keys for Production)** | Storefront checkout and Payment Links are wired to FedaPay REST API v1 (connection check updated to `/v1/transactions/search`) plus Cash on Delivery; inline USSD dial checkout was removed from the buyer selector. Live Mobile Money collection requires valid `FEDAPAY_LIVE_*` keys and a reachable webhook/callback URL; otherwise checkout uses the built-in sandbox simulator. Other payment adapters (`paygate`, `cinetpay`, `paystack`, `flutterwave`, `mpesa`) exist in `src/lib/payments/` but are not exposed in `providersForCurrency()`. |
| **Gemini AI Configuration & Quality** | **Implemented (Requires `GEMINI_API_KEY`)** | Uses a fallback model chain (`gemini-2.5-flash` -> `gemini-2.0-flash` -> `gemini-flash-latest`) with 9s timeouts, 200 calls/vendor/day cap, catalog grounding, photo matching, and voice transcription. When `GEMINI_API_KEY` is unset or quota-exhausted, photo/audio AI is unavailable, WhatsApp falls back to keyword matching, and storefront chat uses deterministic template responses. Storefront chat context is capped at the first 50 active products. |
| **WhatsApp & AI Language Consistency** | **Partially Resolved** | Vendor-facing WhatsApp/AI diagnostic alerts now follow the seller's chosen FR/EN language (`tests/whatsapp-explain.test.ts`), and UI strings pass `pnpm i18n:check`. However, several customer-facing bot fallback buttons (`Voir le catalogue`, `Parler au vendeur`), voice transcript prefixes in `/api/whatsapp/webhook`, and non-LLM fallback replies/buttons in `/api/ai/shop-chat` remain hardcoded in French even when an English-speaking buyer interacts with the shop. |
| **Advertising Section (`/dashboard/campaigns`)** | **Attribution Works; Meta Ad Publishing Is Simulated Fallback** | Trackable `/go/[ref]` links, click counting, 45-day WhatsApp order attribution, and human-approved cart recovery messages work against the database. However, `src/lib/meta-marketing.ts` targets `graph.facebook.com/v27.0` (not an active Meta Graph API version), uses placeholder default account/page IDs when unconfigured, and silently falls back to `mode: "sandbox"` (`simulatedFallback: true`) with synthetic IDs whenever live Graph API calls fail. Publishing real paid Meta ads requires updating the Graph API version and supplying valid Meta Business Manager `ads_management` credentials. |
| **Platform Availability & Scaling** | **Single-Node Production Ready (VM Constraints Apply)** | Docker Compose deployment (`deploy/`), `/api/health`, `/api/metrics`, Caddy proxy, 6h Postgres backups, and `/srv/data` loop-disk isolation (for 20 GB Olga VMs) are operational. External uptime depends on the host reverse proxy/tunnel and VM disk capacity. Rate limiting (`src/lib/ratelimit.ts`) is in-memory and default uploads (`./public/uploads`) are local-disk, so multi-instance or serverless scaling requires Redis and S3/R2 configuration. |

---

## Production Go-Live Checklist

See [`DEPLOYMENT.md`](./DEPLOYMENT.md) and `deploy/README.md` for full server setup instructions:

- [ ] Generate a strong `SESSION_SECRET` (minimum 32 random bytes) and set `NEXT_PUBLIC_APP_URL` to the public HTTPS domain.
- [ ] Point `DATABASE_URL` at managed or containerized PostgreSQL and run `pnpm db:deploy`.
- [ ] Configure Clerk production keys and add the production domain + `/dashboard` to Clerk's allowed redirect URLs.
- [ ] Set live FedaPay credentials (`FEDAPAY_ENV="live"`, `FEDAPAY_LIVE_PUBLIC_KEY`, `FEDAPAY_LIVE_SECRET_KEY`, `FEDAPAY_WEBHOOK_SECRET`) and register `/api/payments/webhook/fedapay`.
- [ ] Configure Meta WhatsApp Cloud API (`WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_BUSINESS_ACCOUNT_ID`) and register approved templates for >24h outbound messages.
- [ ] Set `GEMINI_API_KEY` for grounded AI chat, voice-note transcription, and photo search.
- [ ] Configure persistent object storage (`STORAGE_S3_*` or Firebase Storage) and migrate any local uploads via `deploy/mvp.sh photos-s3 --apply`.
- [ ] Configure `RESEND_API_KEY` and a verified `EMAIL_FROM` sender domain.
- [ ] Set `CRON_SECRET` and schedule `/api/cron/daily-summary` and `/api/cron/maintenance`.
- [ ] Wire `GET /api/health` and `/api/metrics` to your uptime and Prometheus/Grafana monitoring.

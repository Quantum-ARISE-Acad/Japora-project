# Japora Local AI Brief: Migrating from Google Gemini to Qwen 3.5 (4B)

**Prepared for:** Japora Engineering & Product Presentation  
**Model Evaluated:** `qwen3.5:4b` via Ollama (Apache 2.0 License, `think: false` non-thinking mode)

---

## 1. Why Move to Local AI?

Japora processes sensitive merchant and buyer data—including WhatsApp conversations, customer product photos, store inventory, and seller business rules. Running a self-hosted model keeps AI inference inside Japora's controlled infrastructure, removes Google API rate/quota dependencies, and preserves zero per-token cloud cost.

> [!NOTE]
> **Core Commerce Is Never at Risk:** Pricing, stock checks, order creation, 3-round price bargaining, order tracking, payments, and store analytics run on deterministic TypeScript and SQL. Even if AI is offline, every core transaction continues working.

---

## 2. Role of AI in Japora & Qwen 3.5 (4B) Coverage

Unlike older text-only small models, **Qwen 3.5** includes **native early-fusion vision** alongside 200+ languages and structured JSON output—allowing one lightweight `3.2 GB` model to cover **4 of Japora's 5 AI features** out of the box:

| # | Japora Feature | Current Gemini Role | `qwen3.5:4b` Readiness |
| --- | --- | --- | --- |
| **1** | **Storefront AI Chatbot** (`/c/<slug>`) | Answers buyer questions on catalog, stock & delivery | **Ready (Native Text)** |
| **2** | **WhatsApp Open-Ended Q&A** | Answers long-tail buyer questions keyword rules cannot match | **Ready (Native Text)** |
| **3** | **Marketing Ad-Copy Writer** (`/dashboard/campaigns`) | Drafts structured JSON ad headlines, copy, CTAs & hashtags | **Ready (Native JSON)** |
| **4** | **WhatsApp Photo Search** | Matches customer-sent photos to up to 3 catalog items | **Ready (Native Vision)** |
| **5** | **WhatsApp Voice Notes** (`.ogg` audio) | Transcribes spoken customer voice notes into text | **Needs Local Whisper** *(or falls back to asking buyer to type / contact seller)* |

---

## 3. Speed, Quality & Server Capacity Assessment

### Speed & Performance (`think: false` Optimization)
- **Disabling Thinking Mode Is Essential:** By default, Qwen 3.5 emits internal reasoning chains (`<think>...</think>`), adding 3–10 seconds of latency. Passing `think: false` in Japora's Ollama adapter cuts response times by **3× to 5×** while keeping 2–4 sentence shop replies sharp.
- **Measured / Expected Latency (`qwen3.5:4b`, Q4 quantization):**
  - **With GPU (e.g., 6 GB+ VRAM):** **< 1.0 second** for text & ad JSON; **~1.5 seconds** for photo matching.
  - **CPU-Only Server (8+ modern vCPUs):** **~2–5 seconds** for text & ad JSON (well within chat expectations); **~10–20 seconds** for photo matching.
- **Language Quality:** Strong in **French and English**, solid in **West African Pidgin**; low-resource local dialects (**Ewe / Mina**) remain limited across all small open models and safely route to human seller handoff when needed.

### Hosted Server Capacity Check

| Resource | Current Production VM (Olga) | Minimum Needed to Host `qwen3.5:4b` Safely |
| --- | --- | --- |
| **Disk Space** | **20 GB total** (`11 GB` `/srv/data` shared by Docker, PostgreSQL, photos, Prometheus & backups) | **40–50 GB+ total disk** (`+15–20 GB` free for Ollama runtime + `3.2 GB` `qwen3.5:4b` weights + optional `500 MB` Whisper) |
| **System RAM / GPU** | **~6–8 GB RAM** (`5.34 GB` allocated across existing containers), no GPU | **12–16 GB+ RAM** (CPU mode) **or** an **8–16 GB VRAM GPU** node on the private LAN for fast photo + concurrent WhatsApp traffic |

> [!WARNING]
> **Action Required Before Server Install:** Do **not** pull Ollama + `qwen3.5:4b` onto the current 11 GB `/srv/data` partition until disk (+20 GB) and RAM (12–16 GB+) are expanded—or host Ollama on a dedicated private VM reachable over the internal network.

---

## 4. Safe Dual-Engine Rollout (Qwen Active, Gemini Preserved)

To eliminate migration risk, Qwen 3.5 has been integrated as a **modular adapter** (`src/lib/ollama.ts`) alongside the untouched Gemini code:

```mermaid
flowchart LR
  App["Japora AI Routes (WhatsApp Bot, Storefront Chat, Ad-Copy, Diagnostics)"]
  Switch{"JAPORA_AI_PROVIDER"}
  Qwen["Local Ollama Adapter (src/lib/ollama.ts - qwen3.5:4b, think=false)"]
  Gemini["Existing Google Gemini Code (Preserved 100% Intact)"]
  Fallback["Deterministic Keyword Bot & Templates"]

  App --> Switch
  Switch -->|"ollama (Active)"| Qwen
  Switch -->|"gemini (1-Line Rollback)"| Gemini
  Qwen -.->|"If unreachable"| Fallback
  Gemini -.->|"If unreachable"| Fallback
```

### Instant Switch & Rollback Controls (`.env`)
- **Use Local Qwen 3.5 4B (Current Active Setting):**
  ```env
  JAPORA_AI_PROVIDER="ollama"
  OLLAMA_BASE_URL="http://127.0.0.1:11434"
  OLLAMA_MODEL="qwen3.5:4b"
  OLLAMA_THINK="false"
  ```
- **Instant Rollback to Gemini (Zero Code Deletion Needed):**
  Change one line in `.env` and restart:
  ```env
  JAPORA_AI_PROVIDER="gemini"
  ```


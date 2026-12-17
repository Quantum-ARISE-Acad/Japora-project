"use client";

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { usePublicLang } from "@/components/PublicLanguageProvider";

export interface ReturnButtonProps {
  /** Destination used when there is no same-origin browser history entry (or on middle-click). */
  fallbackHref?: string;
  /** Optional custom French label for the Back button (defaults to "Retour"). */
  labelFr?: string;
  /** Optional custom English label for the Back button (defaults to "Back"). */
  labelEn?: string;
  /** When true (e.g. on `/` or `/dashboard`), Back disables if there is no prior history entry instead of re-navigating to the same root. */
  isRoot?: boolean;
  /** When true (default), uses browser history back/forward when same-origin history exists. */
  preferHistory?: boolean;
  className?: string;
}

type BrowserNavigationApi = {
  canGoBack?: boolean;
  canGoForward?: boolean;
  currentEntry?: { index?: number };
  entries?: () => { url?: string }[];
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
};

const NAV_STORAGE_KEY = "japora_nav_stack_v1";
let pendingNavDirection: "back" | "forward" | null = null;

interface StoredNavStack {
  entries: string[];
  index: number;
}

function readStoredStack(): StoredNavStack {
  try {
    const raw = sessionStorage.getItem(NAV_STORAGE_KEY);
    if (!raw) return { entries: [], index: -1 };
    const parsed = JSON.parse(raw) as StoredNavStack;
    if (Array.isArray(parsed.entries) && typeof parsed.index === "number") {
      return parsed;
    }
  } catch {
    // Ignore storage errors in private mode
  }
  return { entries: [], index: -1 };
}

function writeStoredStack(stack: StoredNavStack) {
  try {
    sessionStorage.setItem(NAV_STORAGE_KEY, JSON.stringify(stack));
  } catch {
    // Ignore storage errors
  }
}

export default function ReturnButton({
  fallbackHref = "/",
  labelFr,
  labelEn,
  isRoot = false,
  preferHistory = true,
  className = "",
}: ReturnButtonProps) {
  const router = useRouter();
  const pathname = usePathname();
  const { tr } = usePublicLang();

  const [canGoBackHistory, setCanGoBackHistory] = useState(false);
  const [canGoForwardHistory, setCanGoForwardHistory] = useState(false);

  const syncHistoryCapabilities = useCallback(() => {
    if (typeof window === "undefined") return;

    const nav = (window as unknown as { navigation?: BrowserNavigationApi }).navigation;
    if (nav && typeof nav.canGoForward === "boolean") {
      let sameOriginBack = Boolean(nav.canGoBack);
      if (sameOriginBack && typeof nav.entries === "function" && typeof nav.currentEntry?.index === "number") {
        const prevEntry = nav.entries()[nav.currentEntry.index - 1];
        if (prevEntry?.url) {
          try {
            sameOriginBack = new URL(prevEntry.url).origin === window.location.origin;
          } catch {
            sameOriginBack = false;
          }
        }
      }
      setCanGoBackHistory((prev) => (prev === sameOriginBack ? prev : sameOriginBack));
      const nextForward = Boolean(nav.canGoForward);
      setCanGoForwardHistory((prev) => (prev === nextForward ? prev : nextForward));
      return;
    }

    // Fallback tracker for browsers without window.navigation (Firefox / Safari)
    const stack = readStoredStack();
    let hasSameOriginReferrer = false;
    if (document.referrer) {
      try {
        hasSameOriginReferrer = new URL(document.referrer).origin === window.location.origin;
      } catch {
        hasSameOriginReferrer = false;
      }
    }
    const nextBack = stack.index > 0 || hasSameOriginReferrer;
    const nextFwd = stack.index >= 0 && stack.index < stack.entries.length - 1;
    setCanGoBackHistory((prev) => (prev === nextBack ? prev : nextBack));
    setCanGoForwardHistory((prev) => (prev === nextFwd ? prev : nextFwd));
  }, []);

  // Update fallback session history stack whenever route changes
  useEffect(() => {
    if (typeof window === "undefined") return;
    const currentUrl = window.location.pathname + window.location.search;
    const stack = readStoredStack();

    if (pendingNavDirection === "back") {
      stack.index = Math.max(0, stack.index - 1);
      pendingNavDirection = null;
    } else if (pendingNavDirection === "forward") {
      stack.index = Math.min(stack.entries.length - 1, stack.index + 1);
      pendingNavDirection = null;
    } else if (stack.entries[stack.index] !== currentUrl) {
      if (stack.index > 0 && stack.entries[stack.index - 1] === currentUrl) {
        stack.index -= 1;
      } else if (stack.index + 1 < stack.entries.length && stack.entries[stack.index + 1] === currentUrl) {
        stack.index += 1;
      } else {
        const nextEntries = stack.entries.slice(0, stack.index + 1);
        nextEntries.push(currentUrl);
        // Keep last 40 entries
        const trimmed = nextEntries.slice(-40);
        stack.entries = trimmed;
        stack.index = trimmed.length - 1;
      }
    }

    writeStoredStack(stack);
    syncHistoryCapabilities();
  }, [pathname, syncHistoryCapabilities]);

  // Listen to browser back/forward events asynchronously.
  // Next.js 15 calls history.pushState inside React 19's useInsertionEffect, which
  // fires `window.navigation` "currententrychange" synchronously — scheduling state
  // updates via setTimeout(0) keeps setState strictly outside useInsertionEffect.
  useEffect(() => {
    if (typeof window === "undefined") return;
    let mounted = true;
    let timerId: number | null = null;
    const nav = (window as unknown as { navigation?: BrowserNavigationApi }).navigation;

    const onPopOrEntryChange = () => {
      if (timerId !== null) window.clearTimeout(timerId);
      timerId = window.setTimeout(() => {
        timerId = null;
        if (mounted) syncHistoryCapabilities();
      }, 0);
    };

    window.addEventListener("popstate", onPopOrEntryChange);
    nav?.addEventListener?.("currententrychange", onPopOrEntryChange);
    return () => {
      mounted = false;
      if (timerId !== null) window.clearTimeout(timerId);
      window.removeEventListener("popstate", onPopOrEntryChange);
      nav?.removeEventListener?.("currententrychange", onPopOrEntryChange);
    };
  }, [syncHistoryCapabilities]);

  const backLabel = tr(labelFr || "Retour", labelEn || "Back");
  const forwardLabel = tr("Suivant", "Forward");
  const backEnabled = !isRoot || canGoBackHistory;

  function handleBackClick(e: React.MouseEvent<HTMLAnchorElement>) {
    if (!backEnabled) {
      e.preventDefault();
      return;
    }
    if (!preferHistory) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;

    if (canGoBackHistory) {
      e.preventDefault();
      pendingNavDirection = "back";
      router.back();
    }
  }

  function handleForwardClick() {
    if (!canGoForwardHistory) return;
    pendingNavDirection = "forward";
    router.forward();
  }

  const pillBase =
    "inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-shape-full border px-3 py-1.5 text-xs font-bold shadow-xs transition-all duration-short focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand";
  const pillActive =
    "border-arctic-400/80 bg-white/95 text-arctic-900 hover:border-arctic-700 hover:bg-arctic-100 cursor-pointer";
  const pillDisabled =
    "border-arctic-300/60 bg-white/60 text-arctic-400 opacity-55 cursor-not-allowed";

  return (
    <div
      role="group"
      aria-label={tr("Navigation précédent et suivant", "Back and forward navigation")}
      className={`inline-flex shrink-0 items-center gap-1.5 ${className}`}
    >
      {backEnabled ? (
        <Link
          href={fallbackHref}
          onClick={handleBackClick}
          aria-label={backLabel}
          title={backLabel}
          className={`${pillBase} ${pillActive}`}
        >
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            className="shrink-0"
          >
            <path d="M19 12H5" />
            <path d="M12 19l-7-7 7-7" />
          </svg>
          <span>{backLabel}</span>
        </Link>
      ) : (
        <button
          type="button"
          disabled
          aria-label={backLabel}
          title={tr("Aucune page précédente", "No previous page")}
          className={`${pillBase} ${pillDisabled}`}
        >
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            className="shrink-0"
          >
            <path d="M19 12H5" />
            <path d="M12 19l-7-7 7-7" />
          </svg>
          <span className="hidden sm:inline">{backLabel}</span>
        </button>
      )}

      <button
        type="button"
        onClick={handleForwardClick}
        disabled={!canGoForwardHistory}
        aria-label={forwardLabel}
        title={
          canGoForwardHistory
            ? forwardLabel
            : tr("Aucune page suivante", "No forward page")
        }
        className={`${pillBase} ${canGoForwardHistory ? pillActive : pillDisabled}`}
      >
        <span className="hidden sm:inline">{forwardLabel}</span>
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          className="shrink-0"
        >
          <path d="M5 12h14" />
          <path d="M12 5l7 7-7 7" />
        </svg>
      </button>
    </div>
  );
}

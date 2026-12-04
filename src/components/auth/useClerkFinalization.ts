"use client";

import { useCallback, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { finalizeClerkAuthentication } from "@/lib/clerk-auth-finalize";

type FinalizeInput = {
  sessionId?: string | null;
  setActive?: (params: { session: string }) => Promise<unknown>;
  payload?: Record<string, unknown>;
};

export function useClerkFinalization(redirectTo = "/dashboard") {
  const router = useRouter();
  // A second caller (the "already signed in" effect fires as soon as the code
  // form activates the session) shares the run in progress. Answering it
  // `false` made the effect sign the vendor out right after a valid code.
  const inFlightRef = useRef<Promise<boolean> | null>(null);
  const completedRef = useRef(false);
  const [error, setError] = useState("");

  const finalize = useCallback((input: FinalizeInput = {}): Promise<boolean> => {
    if (completedRef.current) return Promise.resolve(true);
    if (inFlightRef.current) return inFlightRef.current;

    setError("");
    const run = (async () => {
      await Promise.resolve(); // let `inFlightRef` be set before `finally` can clear it
      try {
        await finalizeClerkAuthentication({
          ...input,
          redirectTo,
          router,
        });
        completedRef.current = true;
        return true;
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Unable to finish signing in.");
        return false;
      } finally {
        inFlightRef.current = null;
      }
    })();
    inFlightRef.current = run;
    return run;
  }, [redirectTo, router]);

  return { finalize, error, clearError: () => setError("") };
}

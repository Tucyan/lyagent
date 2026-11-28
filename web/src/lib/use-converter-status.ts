import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch } from "./api";

interface ConverterStatus {
  status: "starting" | "ready" | "unavailable";
  device: "auto" | "cpu";
}

export function useConverterStatus() {
  const [converter, setConverter] = useState<ConverterStatus>();
  const [checking, setChecking] = useState(true);
  const currentCheck = useRef<AbortController>(undefined);

  const recheck = useCallback(async () => {
    currentCheck.current?.abort();
    const controller = new AbortController();
    currentCheck.current = controller;
    setChecking(true);
    try {
      const response = await apiFetch("/api/system/runtime", { cache: "no-store", signal: controller.signal });
      const runtime: { converter?: ConverterStatus } | undefined = response.ok ? await response.json() : undefined;
      if (controller.signal.aborted) return undefined;
      setConverter(runtime?.converter);
      return runtime?.converter;
    } catch {
      if (!controller.signal.aborted) setConverter(undefined);
      return undefined;
    } finally {
      if (!controller.signal.aborted) setChecking(false);
    }
  }, []);

  useEffect(() => {
    void recheck();
    return () => currentCheck.current?.abort();
  }, [recheck]);

  return { converter, checking, recheck };
}

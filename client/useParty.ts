import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { PartyAction, PartySnapshot } from "./api";
import { ApiError, asApiError, createSession, getParty, isPartySnapshot, normalizePartyCode, sendAction } from "./api";

export type PartyLoadStatus = "loading" | "ready" | "invalid-code" | "not-member" | "different-party" | "error";
export type RemovedReason = "left" | "kicked" | "expired";
export type PartyActionResult = PartySnapshot | { left: true } | null;

export interface UsePartyResult {
  code: string;
  status: PartyLoadStatus;
  snapshot: PartySnapshot | null;
  currentPartyCode: string | null;
  connected: boolean;
  busy: boolean;
  error: ApiError | null;
  removedReason: RemovedReason | null;
  act(action: PartyAction): Promise<PartyActionResult>;
  retry(): void;
  clearError(): void;
}

interface SocketEvent {
  type: "snapshot";
  snapshot: PartySnapshot;
}

interface PartyGeneration {
  code: string;
  retryNumber: number;
  snapshot: PartySnapshot | null;
  connected: boolean;
  busy: boolean;
  terminal: boolean;
}

const retryDelays = [500, 1_000, 2_000, 4_000, 5_000];

function isSocketEvent(value: unknown): value is SocketEvent | { type: "removed"; reason: RemovedReason } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const event = value as Record<string, unknown>;
  if (event.type === "snapshot") return isPartySnapshot(event.snapshot);
  return event.type === "removed" && ["left", "kicked", "expired"].includes(String(event.reason));
}

export function useParty(rawCode: string): UsePartyResult {
  const normalizedCode = normalizePartyCode(rawCode);
  const code = normalizedCode ?? rawCode.trim().toUpperCase();
  const [status, setStatus] = useState<PartyLoadStatus>(normalizedCode ? "loading" : "invalid-code");
  const [snapshot, setSnapshot] = useState<PartySnapshot | null>(null);
  const [currentPartyCode, setCurrentPartyCode] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [removedReason, setRemovedReason] = useState<RemovedReason | null>(null);
  const [retryNumber, setRetryNumber] = useState(0);
  const generationRef = useRef<PartyGeneration | null>(null);

  const applySnapshot = useCallback((generation: PartyGeneration, next: PartySnapshot) => {
    if (generation.snapshot && next.version < generation.snapshot.version) return;
    generation.snapshot = next;
    setSnapshot(next);
  }, []);

  useLayoutEffect(() => {
    setStatus(normalizedCode ? "loading" : "invalid-code");
    setSnapshot(null);
    setCurrentPartyCode(null);
    setConnected(false);
    setBusy(false);
    setError(null);
    setRemovedReason(null);
    if (!normalizedCode) return;

    const generation: PartyGeneration = {
      code: normalizedCode,
      retryNumber,
      snapshot: null,
      connected: false,
      busy: false,
      terminal: false,
    };
    generationRef.current = generation;
    const isActive = () => generationRef.current === generation && !generation.terminal;
    const requestController = new AbortController();
    const { signal } = requestController;
    let socket: WebSocket | null = null;
    let reconnectTimer: number | undefined;
    let attempts = 0;

    const updateConnection = (value: boolean) => {
      generation.connected = value;
      setConnected(value);
    };
    const remove = (reason: RemovedReason) => {
      generation.terminal = true;
      updateConnection(false);
      setCurrentPartyCode(null);
      setError(null);
      setRemovedReason(reason);
    };
    const scheduleReconnect = () => {
      if (!isActive()) return;
      const delay = retryDelays[Math.min(attempts, retryDelays.length - 1)];
      attempts += 1;
      reconnectTimer = window.setTimeout(connectSocket, delay);
    };

    // The browser does not expose a failed WebSocket handshake's HTTP status.
    // Read membership first; only resume/create the session when it needs reconciliation.
    const reconcile = async () => {
      try {
        await getParty(normalizedCode, signal);
      } catch (cause) {
        if (!isActive()) return;
        const apiError = asApiError(cause);
        if (apiError.code === "KICKED") {
          remove("kicked");
          return;
        }
        if (["NOT_MEMBER", "PARTY_NOT_FOUND", "SESSION_REQUIRED"].includes(apiError.code)) {
          try {
            const session = await createSession(signal);
            if (!isActive()) return;
            const memberCode = normalizePartyCode(session.currentPartyCode ?? "");
            if (memberCode !== normalizedCode) {
              generation.terminal = true;
              generation.snapshot = null;
              setSnapshot(null);
              setCurrentPartyCode(memberCode);
              setError(apiError.code === "PARTY_NOT_FOUND" && !memberCode ? apiError : null);
              setStatus(memberCode ? "different-party" : apiError.code === "PARTY_NOT_FOUND" ? "error" : "not-member");
              return;
            }
          } catch {
            // Session verification can also fail while the connection is unavailable.
          }
        }
      }
      scheduleReconnect();
    };

    function connectSocket() {
      reconnectTimer = undefined;
      if (!isActive()) return;
      const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const socketUrl = `${wsProtocol}//${window.location.host}/ws?code=${encodeURIComponent(generation.code)}`;
      let activeSocket: WebSocket;
      try {
        activeSocket = new WebSocket(socketUrl);
      } catch {
        void reconcile();
        return;
      }
      socket = activeSocket;
      let receivedSnapshot = false;
      activeSocket.onmessage = (message) => {
        if (!isActive() || socket !== activeSocket) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(String(message.data));
        } catch {
          return;
        }
        if (!isSocketEvent(parsed)) return;
        if (parsed.type === "snapshot") {
          applySnapshot(generation, parsed.snapshot);
          if (!receivedSnapshot) {
            receivedSnapshot = true;
            attempts = 0;
            updateConnection(true);
          }
          return;
        }
        remove(parsed.reason);
        activeSocket.close();
      };
      activeSocket.onclose = () => {
        if (socket !== activeSocket) return;
        socket = null;
        if (!isActive()) return;
        updateConnection(false);
        if (receivedSnapshot) scheduleReconnect();
        else void reconcile();
      };
    }

    const bootstrap = async () => {
      if (!isActive()) return;
      try {
        const session = await createSession(signal);
        if (!isActive()) return;
        const memberCode = normalizePartyCode(session.currentPartyCode ?? "");
        setCurrentPartyCode(memberCode);
        if (memberCode && memberCode !== normalizedCode) {
          setStatus("different-party");
          return;
        }
        const initial = await getParty(normalizedCode, signal);
        if (!isActive()) return;
        applySnapshot(generation, initial);
        setStatus("ready");
        connectSocket();
      } catch (cause) {
        if (!isActive()) return;
        const apiError = asApiError(cause);
        if (apiError.code === "KICKED") {
          remove("kicked");
          setStatus("not-member");
          return;
        }
        if (apiError.code === "NOT_MEMBER" || apiError.code === "PARTY_NOT_FOUND") setCurrentPartyCode(null);
        setError(apiError);
        setStatus(apiError.code === "NOT_MEMBER" ? "not-member" : "error");
      }
    };

    queueMicrotask(() => void bootstrap());
    return () => {
      if (generationRef.current === generation) generationRef.current = null;
      requestController.abort();
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer);
      const activeSocket = socket;
      socket = null;
      activeSocket?.close();
    };
  }, [applySnapshot, normalizedCode, retryNumber]);

  const act = useCallback(async (action: PartyAction): Promise<PartyActionResult> => {
    const generation = generationRef.current;
    if (!generation || generation.code !== normalizedCode || generation.retryNumber !== retryNumber) return null;
    const current = generation.snapshot;
    if (!generation.connected || !current || generation.busy) return null;
    generation.busy = true;
    setBusy(true);
    setError(null);
    try {
      const response = await sendAction(generation.code, action, current.phase, current.round?.id ?? null);
      if (generationRef.current !== generation) return null;
      if ("left" in response) return response;
      if (generation.terminal) return null;
      applySnapshot(generation, response.snapshot);
      return response.snapshot;
    } catch (cause) {
      if (generationRef.current !== generation || generation.terminal) return null;
      const apiError = asApiError(cause);
      if (apiError.snapshot) applySnapshot(generation, apiError.snapshot);
      if (apiError.code !== "STALE_ACTION") setError(apiError);
      return null;
    } finally {
      if (generationRef.current === generation) {
        generation.busy = false;
        setBusy(false);
      }
    }
  }, [applySnapshot, normalizedCode, retryNumber]);

  const retry = useCallback(() => {
    if (removedReason) return;
    generationRef.current = null;
    setRetryNumber((number) => number + 1);
  }, [removedReason]);

  const clearError = useCallback(() => setError(null), []);

  return { code, status, snapshot, currentPartyCode, connected, busy, error, removedReason, act, retry, clearError };
}

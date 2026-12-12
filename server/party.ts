import { createHash, randomBytes, randomInt as cryptoRandomInt, randomUUID } from "node:crypto";
import {
  COLOR_PALETTE,
  MAX_PLAYERS,
  type ActionRequest,
  type AppEdition,
  type GameLanguage,
  type PartyAction,
  type PartySnapshot,
  type QuestionPair,
  type QuestionTopicId,
  type SafetyReportKind,
} from "../shared/protocol";
import type { PartyState, PlayerState, RoundState } from "./model";
import { PartyStore, type SafetyReportRecord } from "./store";
import { projectParty } from "./view";
import { getPlayQuestionPairs } from "./questionsPlay";

const SESSION_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const RECONNECTION_GRACE_MS = 60 * 1000;
const PARTY_INACTIVITY_MS = 24 * 60 * 60 * 1000;
const SAFETY_REPORT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const REMOVED_SOCKET_CLOSE_DELAY_MS = 1_000;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const ACTIVE_ROUND_PHASES = new Set<PartyState["phase"]>(["answering", "answers", "question", "voting"]);

export type ApiErrorCode =
  | "VALIDATION_ERROR" | "SESSION_REQUIRED" | "TERMS_REQUIRED" | "NOT_MEMBER" | "FORBIDDEN" | "KICKED"
  | "PARTY_NOT_FOUND" | "PARTY_FULL" | "PARTY_IN_PROGRESS" | "ALREADY_IN_PARTY"
  | "COLOR_TAKEN" | "STALE_ACTION" | "RATE_LIMITED" | "NO_QUESTIONS" | "NOT_READY"
  | "INVALID_VOTE" | "UNAUTHORIZED" | "DUPLICATE_SUGGESTION" | "NOT_FOUND" | "REPORT_NOT_AVAILABLE"
  | "PLAY_CUSTOM_QUESTIONS_DISABLED" | "PLAY_SPICY_DISABLED" | "PLAY_LANGUAGE_UNAVAILABLE" | "PLAY_SUGGESTIONS_DISABLED"
  | "INTERNAL_ERROR";

export class PartyError extends Error {
  constructor(
    readonly code: ApiErrorCode,
    readonly status: number,
    message: string,
    readonly snapshot?: PartySnapshot,
  ) {
    super(message);
    this.name = "PartyError";
  }
}

type MembershipPartyAction =
  | Extract<PartyAction, { type: "set_color" }>
  | Extract<PartyAction, { type: "set_settings" }>
  | Extract<PartyAction, { type: "set_room_name" }>
  | Extract<PartyAction, { type: "kick" }>
  | Extract<PartyAction, { type: "leave" }>;
export type DeferredPartyAction = Exclude<PartyAction, MembershipPartyAction>;
export type DeferredActionRequest = Omit<ActionRequest, "action"> & { action: DeferredPartyAction };

export interface PartyActionContext {
  now: number;
  randomInt: (maxExclusive: number) => number;
  connectedIds: ReadonlySet<string>;
  questionPairs?: (spicyMode: boolean, language: GameLanguage, enabledTopics?: readonly QuestionTopicId[]) => readonly QuestionPair[];
  isPlayEdition?: boolean;
}

export type PartyActionHandler = (
  state: PartyState,
  actorId: string,
  request: DeferredActionRequest,
  context: PartyActionContext,
) => void;
export type PhaseDeadlineHandler = (state: PartyState, context: PartyActionContext) => boolean;

export interface PartySocketIdentity {
  partyId: string;
  playerId: string;
  sessionHash: string;
}

export interface PartySocket {
  send(message: string): unknown;
  close(code?: number, reason?: string): unknown;
}

export interface SessionInfo {
  token: string;
  currentPartyCode: string | null;
  acceptedTermsVersion: string | null;
}

interface PartySocketEvent {
  type: "snapshot";
  snapshot: PartySnapshot;
}

interface RemovedSocketEvent {
  type: "removed";
  reason: "left" | "kicked" | "expired";
}

function apiError(code: ApiErrorCode, status: number, message: string, snapshot?: PartySnapshot): PartyError {
  return new PartyError(code, status, message, snapshot);
}

export function matchesActionStage(state: PartyState, request: ActionRequest): boolean {
  return request.roundId === (state.round?.id ?? null) && (
    request.expectedPhase === state.phase
    // Two players may continue from the revealed question before either receives the voting update.
    || (state.settings.playMode === "same_room"
      && request.expectedPhase === "question"
      && state.phase === "voting"
      && request.action.type === "set_ready"
      && request.action.ready)
  );
}

function phaseWakeAt(
  party: Pick<PartyState, "phase" | "settings"> & {
    round: Pick<RoundState, "questionRevealAt" | "voteDeadlineAt"> | null;
  },
): number | null {
  if (party.phase === "voting") return party.round?.voteDeadlineAt ?? null;
  if (party.phase === "answers" && party.settings.playMode === "same_room") {
    return party.round?.questionRevealAt ?? null;
  }
  return null;
}

export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function normalizePartyCode(input: string): string {
  const code = input.trim().replace(/[\s-]/g, "").toUpperCase();
  if (!/^[A-HJ-NP-Z2-9]{6}$/.test(code)) {
    throw apiError("VALIDATION_ERROR", 400, "Enter a valid six-character party code.");
  }
  return code;
}

export function normalizePlayerName(input: string): string {
  const name = input.trim();
  const characterCount = Array.from(name).length;
  if (characterCount < 1 || characterCount > 20) {
    throw apiError("VALIDATION_ERROR", 400, "Name must be between 1 and 20 characters.");
  }
  return name;
}

export function normalizeRoomName(input?: string): string | undefined {
  if (input === undefined) return undefined;
  const trimmed = input.trim();
  if (!trimmed) return undefined;
  if (Array.from(trimmed).length > 32) {
    throw apiError("VALIDATION_ERROR", 400, "Room name must be 32 characters or fewer.");
  }
  return trimmed;
}

function isCodeUniqueCollision(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed: parties\.code/.test(error.message);
}

function isTokenUniqueCollision(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed: sessions\.token_hash/.test(error.message);
}

function sessionRequired(): PartyError {
  return apiError("SESSION_REQUIRED", 401, "Create or resume a guest session first.");
}

function partyNotFound(): PartyError {
  return apiError("PARTY_NOT_FOUND", 404, "Party not found.");
}

function internalMembershipError(): Error {
  return new Error("Party membership index does not match the persisted party state");
}

function playerDeparture(state: PartyState, playerId: string, now: number, updateActivity = true): PlayerState {
  const player = state.players.find((candidate) => candidate.id === playerId);
  if (!player) throw new Error("Cannot remove a player who is not in the party");

  state.players = state.players.filter((candidate) => candidate.id !== playerId);
  if (state.phase === "results" && state.round) {
    // A real membership change clears consent so leaving cannot silently start a round; reconnects preserve it.
    state.round.nextRoundVoterIds = [];
  }
  if (ACTIVE_ROUND_PHASES.has(state.phase)) {
    state.phase = "lobby";
    state.round = null;
    state.notice = { type: "round_cancelled", playerName: player.name, playerId: player.id };
  }

  if (state.hostId === player.id && state.players.length > 0) {
    const nextHost = [...state.players].sort((left, right) => {
      if (left.connected !== right.connected) return left.connected ? -1 : 1;
      const joinedOrder = left.joinedAt - right.joinedAt;
      if (joinedOrder !== 0) return joinedOrder;
      return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
    })[0]!;
    state.hostId = nextHost.id;
  }

  state.version += 1;
  if (updateActivity) state.updatedAt = now;
  return player;
}

export class PartyService {
  private readonly sockets = new Map<string, Map<string, Set<PartySocket>>>();
  private gameActionHandler: PartyActionHandler | null = null;
  private deadlineHandler: PhaseDeadlineHandler | null = null;
  private deadlineWake: { deadlineAt: number; timer: ReturnType<typeof setTimeout> } | null = null;
  private isStopping = false;
  private isMaintaining = false;
  private lastReportCleanupAt = 0;

  constructor(
    readonly store: PartyStore,
    private readonly now: () => number = Date.now,
    private readonly randomInt: (maxExclusive: number) => number = cryptoRandomInt,
    readonly edition: AppEdition = "web",
  ) {
    this.recoverPersistedParties();
  }

  setGameActionHandler(handler: PartyActionHandler | null): void {
    this.gameActionHandler = handler;
  }

  setDeadlineHandler(handler: PhaseDeadlineHandler | null): void {
    this.deadlineHandler = handler;
    if (handler) this.maintenance();
  }

  stop(): void {
    this.isStopping = true;
    this.scheduleDeadlineWake(null);
  }

  createSession(): SessionInfo {
    this.maintenance();
    const now = this.now();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const token = randomBytes(32).toString("base64url");
      const tokenHash = hashSessionToken(token);
      try {
        this.store.transaction(() => {
          this.store.insertSession(tokenHash, now + SESSION_LIFETIME_MS);
        });
        return { token, currentPartyCode: null, acceptedTermsVersion: null };
      } catch (error) {
        if (isTokenUniqueCollision(error)) continue;
        throw error;
      }
    }
    throw new Error("Unable to generate a unique guest session token");
  }

  resumeSession(token: string): SessionInfo | null {
    this.maintenance();
    const tokenHash = hashSessionToken(token);
    const now = this.now();
    return this.store.transaction(() => {
      const session = this.store.getSession(tokenHash);
      if (!session || session.expiresAt <= now) return null;
      this.store.putSession(tokenHash, now + SESSION_LIFETIME_MS);
      return { token, currentPartyCode: this.currentPartyCode(tokenHash), acceptedTermsVersion: session.acceptedTermsVersion };
    });
  }
  hasSession(tokenHash: string): boolean {
    this.maintenance();
    const session = this.store.getSession(tokenHash);
    return Boolean(session && session.expiresAt > this.now());
  }
  acceptTerms(sessionHash: string, version: string): void {
    const now = this.now();
    this.store.transaction(() => {
      const session = this.store.getSession(sessionHash);
      if (!session || session.expiresAt <= now) throw sessionRequired();
      this.store.setAcceptedTermsVersion(sessionHash, version);
    });
  }

  hasAcceptedTerms(sessionHash: string, version: string): boolean {
    const session = this.store.getSession(sessionHash);
    return Boolean(session && session.expiresAt > this.now() && session.acceptedTermsVersion === version);
  }


  listPublicParties(viewerSessionHash?: string): Array<{ code: string; roomName?: string; hostName: string; playerCount: number; maxPlayers: number }> {
    this.maintenance();
    return this.store.listParties().flatMap((state) => {
      if (state.settings.visibility !== "public" || state.phase !== "lobby" || state.players.length >= MAX_PLAYERS) return [];
      const host = state.players.find((player) => player.id === state.hostId);
      if (!host || !this.connectedIds(state.id).has(host.id)) return [];
      if (viewerSessionHash && this.store.hasBlockEitherDirection(viewerSessionHash, host.sessionHash)) return [];
      return [{ code: state.code, ...(state.roomName ? { roomName: state.roomName } : {}), hostName: host.name, playerCount: state.players.length, maxPlayers: MAX_PLAYERS }];
    });
  }

  createParty(sessionHash: string, rawName: string, visibility: "private" | "public", language?: GameLanguage, rawRoomName?: string): PartySnapshot {
    const name = normalizePlayerName(rawName);
    const roomName = normalizeRoomName(rawRoomName);
    this.maintenance();
    const now = this.now();

    for (let attempt = 0; attempt < 32; attempt += 1) {
      try {
        const outcome = this.store.transaction(() => {
          this.requireSession(sessionHash, now);
          if (this.store.getMembership(sessionHash)) {
            throw apiError("ALREADY_IN_PARTY", 409, "You are already in a party. Return to it or leave first.");
          }
          const code = this.generateCode();
          if (this.store.getPartyByCode(code)) return { collision: true as const };
          const playerId = randomUUID();
          const player: PlayerState = {
            id: playerId,
            sessionHash,
            name,
            colorId: COLOR_PALETTE[0]!.id,
            joinedAt: now,
            connected: false,
            disconnectedAt: now,
            score: 0,
          };
          const state: PartyState = {
            id: randomUUID(),
            code,
            ...(roomName ? { roomName } : {}),
            version: 1,
            createdAt: now,
            updatedAt: now,
            hostId: playerId,
            phase: "lobby",
            settings: {
              visibility,
              questionRevealMode: "auto",
              questionSource: "builtin",
              spicyMode: false,
              answerTimeSeconds: 60,
              roundCount: 5,
              ...(this.edition === "play" ? { language: "en" as const } : language ? { language } : {}),
            },
            players: [player],
            customQuestions: [],
            usedQuestionIds: [],
            usedNormalQuestions: [],
            lastRoundNumber: 0,
            round: null,
            bannedSessionHashes: [],
            notice: null,
          };
          this.store.saveParty(state);
          this.store.recordParticipation(sessionHash, state.id, playerId);
          this.store.putMembership(sessionHash, state.id, playerId);
          return { collision: false as const, partyId: state.id, snapshot: this.snapshot(state, playerId, this.connectedIds(state.id)) };
        });
        if (outcome.collision) continue;
        this.broadcast(outcome.partyId);
        return outcome.snapshot;
      } catch (error) {
        if (isCodeUniqueCollision(error)) continue;
        throw error;
      }
    }
    throw new Error("Unable to allocate a unique party code");
  }

  joinParty(rawCode: string, sessionHash: string, rawName: string): PartySnapshot {
    const code = normalizePartyCode(rawCode);
    const name = normalizePlayerName(rawName);
    this.maintenance();
    const now = this.now();
    const outcome = this.store.transaction(() => {
      this.requireSession(sessionHash, now);
      const state = this.store.getPartyByCode(code);
      if (!state) throw partyNotFound();

      const membership = this.store.getMembership(sessionHash);
      if (membership) {
        if (membership.partyId !== state.id) {
          throw apiError("ALREADY_IN_PARTY", 409, "You are already in another party. Return to it or leave first.");
        }
        const player = state.players.find((candidate) => candidate.id === membership.playerId && candidate.sessionHash === sessionHash);
        if (!player) throw internalMembershipError();
        return { changed: false as const, partyId: state.id, snapshot: this.snapshot(state, player.id, this.connectedIds(state.id)) };
      }

      if (state.bannedSessionHashes.includes(sessionHash)) {
        throw apiError("KICKED", 403, "You were removed from this party.");
      }
      if (state.players.some((player) => player.sessionHash === sessionHash)) throw internalMembershipError();
      if (state.players.some((player) => this.store.hasBlockEitherDirection(sessionHash, player.sessionHash))) throw partyNotFound();
      if (state.phase !== "lobby") throw apiError("PARTY_IN_PROGRESS", 409, "This party is already in progress.");
      if (state.players.length >= MAX_PLAYERS) throw apiError("PARTY_FULL", 409, "This party is full.");

      const occupied = new Set(state.players.map((player) => player.colorId));
      const color = COLOR_PALETTE.find((candidate) => !occupied.has(candidate.id));
      if (!color) throw apiError("PARTY_FULL", 409, "This party has no available player colours.");
      const playerId = randomUUID();
      const player: PlayerState = {
        id: playerId,
        sessionHash,
        name,
        colorId: color.id,
        joinedAt: now,
        connected: false,
        disconnectedAt: now,
        score: 0,
      };
      state.players.push(player);
      state.version += 1;
      state.updatedAt = now;
      this.store.putMembership(sessionHash, state.id, playerId);
      this.store.saveParty(state);
      this.store.recordParticipation(sessionHash, state.id, playerId);
      return { changed: true as const, partyId: state.id, snapshot: this.snapshot(state, playerId, this.connectedIds(state.id)) };
    });

    if (outcome.changed) this.broadcast(outcome.partyId);
    return outcome.snapshot;
  }

  getPartySnapshot(rawCode: string, sessionHash: string): PartySnapshot {
    const code = normalizePartyCode(rawCode);
    this.maintenance();
    const now = this.now();
    return this.store.transaction(() => {
      this.requireSession(sessionHash, now);
      const state = this.store.getPartyByCode(code);
      if (!state) throw partyNotFound();
      const player = this.requireMember(state, sessionHash);
      return this.snapshot(state, player.id, this.connectedIds(state.id));
    });
  }

  createSafetyReport(
    rawCode: string,
    reporterSessionHash: string,
    playerId: string,
    kind: SafetyReportKind,
  ): void {
    if (this.edition !== "play") throw apiError("FORBIDDEN", 403, "Safety reports are only available in Play.");
    const code = normalizePartyCode(rawCode);
    this.maintenance();
    const now = this.now();
    this.store.transaction(() => {
      this.requireSession(reporterSessionHash, now);
      const state = this.store.getPartyByCode(code);
      if (!state) throw partyNotFound();
      const reporter = this.requireMember(state, reporterSessionHash);
      const host = state.players.find((player) => player.id === state.hostId);
      if (!host) throw internalMembershipError();

      let target = host;
      let targetSessionHash: string | null = host.sessionHash;
      let targetPlayerId: string | null = null;
      let text: string;
      if (kind === "room") {
        text = `Room: ${state.roomName ?? state.code}; phase: ${state.phase}.`;
      } else {
        target = state.players.find((player) => player.id === playerId)!;
        if (!target || target.id === reporter.id) {
          throw apiError("REPORT_NOT_AVAILABLE", 403, "Choose another current player in this room.");
        }
        targetSessionHash = target.sessionHash;
        targetPlayerId = target.id;
        if (kind === "player") {
          text = `Player reported from room ${state.code}.`;
        } else {
          const projection = projectParty(state, reporter.id, this.connectedIds(state.id));
          const answer = projection.round?.answers?.[target.id];
          if (answer === undefined) {
            throw apiError("REPORT_NOT_AVAILABLE", 403, "That answer is not visible to you yet.");
          }
          text = answer;
        }
      }

      this.store.createReport({
        id: randomUUID(),
        kind,
        reporterSessionHash,
        targetSessionHash,
        targetPlayerId,
        partyId: state.id,
        playerName: target.name,
        text,
        createdAt: now,
        status: "pending",
      });
    });
  }

  applyAction(rawCode: string, sessionHash: string, request: ActionRequest): { left: true } | { snapshot: PartySnapshot } {
    const code = normalizePartyCode(rawCode);
    const now = this.now();
    this.maintenance(now);
    const outcome = this.store.transaction(() => {
      this.requireSession(sessionHash, now);
      const state = this.store.getPartyByCode(code);
      if (!state) throw partyNotFound();
      const action = request.action;
      if (this.edition === "play") {
        if (action.type === "add_question" || action.type === "edit_question" || action.type === "delete_question") {
          throw apiError("PLAY_CUSTOM_QUESTIONS_DISABLED", 403, "Host-written question pairs are disabled in Play.");
        }
        if (action.type === "set_settings") {
          if (action.settings.questionSource !== "builtin") {
            throw apiError("PLAY_CUSTOM_QUESTIONS_DISABLED", 403, "Only built-in questions are available in Play.");
          }
          if (action.settings.spicyMode) {
            throw apiError("PLAY_SPICY_DISABLED", 403, "Spicy questions are not available in Play.");
          }
          if (action.settings.language && action.settings.language !== "en") {
            throw apiError("PLAY_LANGUAGE_UNAVAILABLE", 403, "Play prompts are currently available in English.");
          }
        }
      }
      let actor: PlayerState;

      if (action.type === "leave" || action.type === "kick") {
        actor = this.requireMember(state, sessionHash);
      } else {
        if (!matchesActionStage(state, request)) {
          const membership = this.store.getMembership(sessionHash);
          if (membership?.partyId === state.id) {
            const currentMember = state.players.find((player) =>
              player.id === membership.playerId && player.sessionHash === sessionHash,
            );
            if (!currentMember) throw internalMembershipError();
            throw apiError(
              "STALE_ACTION",
              409,
              "This action is out of date. Refresh the party and try again.",
              this.snapshot(state, currentMember.id, this.connectedIds(state.id)),
            );
          }
          this.requireMember(state, sessionHash);
        }
        actor = this.requireMember(state, sessionHash);
      }
      if (action.type === "leave") {
        this.assertMembershipRow(state, actor);
        this.store.deleteMembership(actor.sessionHash);
        const removed = playerDeparture(state, actor.id, now);
        const deleted = state.players.length === 0;
        if (deleted) this.store.deleteParty(state.id);
        else this.store.saveParty(state);
        return { kind: "removed" as const, partyId: state.id, playerId: removed.id, reason: "left" as const, deleted };
      }

      if (action.type === "kick") {
        if (actor.id !== state.hostId) throw apiError("FORBIDDEN", 403, "Only the host can remove another player.");
        if (action.playerId === actor.id) throw apiError("FORBIDDEN", 403, "The host must leave instead of removing themselves.");
        const target = state.players.find((player) => player.id === action.playerId);
        if (!target) throw apiError("VALIDATION_ERROR", 400, "That player is not in this party.");
        this.assertMembershipRow(state, target);
        if (!state.bannedSessionHashes.includes(target.sessionHash)) state.bannedSessionHashes.push(target.sessionHash);
        this.store.deleteMembership(target.sessionHash);
        const removed = playerDeparture(state, target.id, now);
        const deleted = state.players.length === 0;
        if (deleted) this.store.deleteParty(state.id);
        else this.store.saveParty(state);
        return { kind: "removed" as const, partyId: state.id, playerId: removed.id, reason: "kicked" as const, deleted, snapshot: this.snapshot(state, actor.id, this.connectedIds(state.id)) };
      }

      if (action.type === "set_color") {
        if (state.phase !== "lobby") throw apiError("FORBIDDEN", 403, "Colours can only be changed in the lobby.");
        const taken = state.players.some((player) => player.id !== actor.id && player.colorId === action.colorId);
        if (taken) throw apiError("COLOR_TAKEN", 409, "That colour is already taken.");
        if (actor.colorId !== action.colorId) {
          actor.colorId = action.colorId;
          state.version += 1;
          state.updatedAt = now;
          this.store.saveParty(state);
          return { kind: "changed" as const, partyId: state.id, snapshot: this.snapshot(state, actor.id, this.connectedIds(state.id)) };
        }
        return { kind: "unchanged" as const, partyId: state.id, snapshot: this.snapshot(state, actor.id, this.connectedIds(state.id)) };
      }

      if (action.type === "set_room_name") {
        if (actor.id !== state.hostId) throw apiError("FORBIDDEN", 403, "Only the host can change the room name.");
        if (state.phase !== "lobby") throw apiError("FORBIDDEN", 403, "Room name can only be changed in the lobby.");
        const nextRoomName = normalizeRoomName(action.roomName);
        if ((state.roomName ?? undefined) !== nextRoomName) {
          if (nextRoomName) state.roomName = nextRoomName;
          else delete state.roomName;
          state.version += 1;
          state.updatedAt = now;
          this.store.saveParty(state);
          return { kind: "changed" as const, partyId: state.id, snapshot: this.snapshot(state, actor.id, this.connectedIds(state.id)) };
        }
        return { kind: "unchanged" as const, partyId: state.id, snapshot: this.snapshot(state, actor.id, this.connectedIds(state.id)) };
      }

      if (action.type === "set_settings") {
        if (actor.id !== state.hostId) throw apiError("FORBIDDEN", 403, "Only the host can change party settings.");
        if (state.phase !== "lobby") throw apiError("FORBIDDEN", 403, "Settings can only be changed in the lobby.");
        const topicsChanged = JSON.stringify(state.settings.enabledTopics ?? null) !== JSON.stringify(action.settings.enabledTopics ?? null);
        const settingsChanged = state.settings.visibility !== action.settings.visibility
          || (state.settings.playMode ?? "online") !== (action.settings.playMode ?? "online")
          || state.settings.questionRevealMode !== action.settings.questionRevealMode
          || state.settings.questionSource !== action.settings.questionSource
          || (state.settings.spicyMode ?? false) !== (action.settings.spicyMode ?? false)
          || (state.settings.language ?? "en") !== (action.settings.language ?? "en")
          || (state.settings.answerTimeSeconds ?? 60) !== (action.settings.answerTimeSeconds ?? 60)
          || (state.settings.roundCount ?? 5) !== (action.settings.roundCount ?? 5)
          || topicsChanged;
        if (settingsChanged) {
          const sourceChanged = state.settings.questionSource !== action.settings.questionSource;
          state.settings = {
            ...action.settings,
            ...(this.edition === "play" ? { language: "en" as const } : {}),
          };
          if (sourceChanged || topicsChanged) {
            state.usedQuestionIds = [];
            state.usedNormalQuestions = [];
          }
          state.version += 1;
          state.updatedAt = now;
          this.store.saveParty(state);
          return { kind: "changed" as const, partyId: state.id, snapshot: this.snapshot(state, actor.id, this.connectedIds(state.id)) };
        }
        return { kind: "unchanged" as const, partyId: state.id, snapshot: this.snapshot(state, actor.id, this.connectedIds(state.id)) };
      }

      if (!this.gameActionHandler) throw apiError("FORBIDDEN", 403, "That party action is not available yet.");
      const deferredRequest: DeferredActionRequest = { expectedPhase: request.expectedPhase, roundId: request.roundId, action };
      this.gameActionHandler(state, actor.id, deferredRequest, this.context(state.id, now));
      state.version += 1;
      state.updatedAt = now;
      this.store.saveParty(state);
      const kind = action.type === "save_draft" ? ("unchanged" as const) : ("changed" as const);
      return { kind, partyId: state.id, snapshot: this.snapshot(state, actor.id, this.connectedIds(state.id)) };
    });

    if (outcome.kind === "removed") {
      this.removePlayerSockets(outcome.partyId, outcome.playerId, outcome.reason);
      if (!outcome.deleted) this.broadcast(outcome.partyId);
      if (outcome.reason === "left") return { left: true };
      if (outcome.snapshot) return { snapshot: outcome.snapshot };
      throw new Error("A kick removed the acting host");
    }
    const deadlineAt = phaseWakeAt(outcome.snapshot);
    if (deadlineAt !== null && (!this.deadlineWake || deadlineAt < this.deadlineWake.deadlineAt)) {
      this.scheduleDeadlineWake(deadlineAt);
    }
    if (outcome.kind === "changed") this.broadcast(outcome.partyId);
    return { snapshot: outcome.snapshot };
  }

  listBlocks(sessionHash: string): Array<{ id: string; playerName: string }> {
    if (!this.hasSession(sessionHash)) throw sessionRequired();
    return this.store.listBlocks(sessionHash);
  }

  removeBlock(sessionHash: string, id: string): void {
    if (!this.hasSession(sessionHash)) throw sessionRequired();
    if (!this.store.deleteBlock(sessionHash, id)) {
      throw apiError("NOT_FOUND", 404, "Block not found.");
    }
  }

  blockPlayer(rawCode: string, sessionHash: string, targetPlayerId: string): { left: true } {
    const code = normalizePartyCode(rawCode);
    this.maintenance();
    const now = this.now();
    const outcome = this.store.transaction(() => {
      this.requireSession(sessionHash, now);
      const state = this.store.getPartyByCode(code);
      if (!state) throw partyNotFound();
      const blocker = this.requireMember(state, sessionHash);
      const target = state.players.find((player) => player.id === targetPlayerId);
      if (!target || target.id === blocker.id) {
        throw apiError("VALIDATION_ERROR", 400, "Choose another current player in this party.");
      }
      this.assertMembershipRow(state, blocker);
      this.store.createBlock(randomUUID(), sessionHash, target.sessionHash, target.name, now);
      this.store.deleteMembership(sessionHash);
      const removed = playerDeparture(state, blocker.id, now);
      const deleted = state.players.length === 0;
      if (deleted) this.store.deleteParty(state.id);
      else this.store.saveParty(state);
      return { partyId: state.id, playerId: removed.id, deleted };
    });

    this.removePlayerSockets(outcome.partyId, outcome.playerId, "left");
    if (outcome.deleted) this.removePartySockets(outcome.partyId, "expired");
    else this.broadcast(outcome.partyId);
    return { left: true };
  }

  moderateReportAction(report: SafetyReportRecord, action: "remove_player" | "ban_player" | "remove_room"): void {
    if (action === "remove_room") {
      if (report.kind !== "room") throw apiError("VALIDATION_ERROR", 400, "Room removal requires a room report.");
      const partyId = this.store.transaction(() => {
        const state = this.store.getPartyById(report.partyId);
        if (!state) throw apiError("NOT_FOUND", 404, "Reported room is no longer available.");
        this.store.deleteParty(state.id);
        return state.id;
      });
      this.removePartySockets(partyId, "expired");
      return;
    }

    if (report.kind === "room" || !report.targetPlayerId || !report.targetSessionHash) {
      throw apiError("VALIDATION_ERROR", 400, "Player removal requires a player or answer report.");
    }
    const now = this.now();
    const outcome = this.store.transaction(() => {
      const state = this.store.getPartyById(report.partyId);
      if (!state) throw apiError("NOT_FOUND", 404, "Reported room is no longer available.");
      const target = state.players.find((player) =>
        player.id === report.targetPlayerId && player.sessionHash === report.targetSessionHash,
      );
      if (!target) throw apiError("NOT_FOUND", 404, "Reported player is no longer in that room.");
      this.assertMembershipRow(state, target);
      if (action === "ban_player" && !state.bannedSessionHashes.includes(target.sessionHash)) {
        state.bannedSessionHashes.push(target.sessionHash);
      }
      this.store.deleteMembership(target.sessionHash);
      const removed = playerDeparture(state, target.id, now);
      const deleted = state.players.length === 0;
      if (deleted) this.store.deleteParty(state.id);
      else this.store.saveParty(state);
      return { partyId: state.id, playerId: removed.id, deleted };
    });
    this.removePlayerSockets(outcome.partyId, outcome.playerId, "kicked");
    if (outcome.deleted) this.removePartySockets(outcome.partyId, "expired");
    else this.broadcast(outcome.partyId);
  }

  deleteGuestSession(sessionHash: string): void {
    const now = this.now();
    const outcome = this.store.transaction(() => {
      if (!this.store.getSession(sessionHash)) return { removedPlayers: [], changedPartyIds: [], deletedPartyIds: [] };
      const links = this.store.listParticipationForSession(sessionHash);
      const linkedPlayerIds = new Map<string, Set<string>>();
      for (const link of links) {
        const playerIds = linkedPlayerIds.get(link.partyId) ?? new Set<string>();
        playerIds.add(link.playerId);
        linkedPlayerIds.set(link.partyId, playerIds);
      }

      const removedPlayers: Array<{ partyId: string; playerId: string }> = [];
      const changedPartyIds: string[] = [];
      const deletedPartyIds: string[] = [];
      for (const state of this.store.listParties()) {
        let changed = false;
        let playerDepartureChanged = false;
        const playerIds = linkedPlayerIds.get(state.id) ?? new Set<string>();
        const currentPlayer = state.players.find((player) => player.sessionHash === sessionHash);
        if (currentPlayer) {
          this.assertMembershipRow(state, currentPlayer);
          playerIds.add(currentPlayer.id);
          this.store.deleteMembership(sessionHash);
          const removed = playerDeparture(state, currentPlayer.id, now);
          removedPlayers.push({ partyId: state.id, playerId: removed.id });
          state.notice = null;
          changed = true;
          playerDepartureChanged = true;
        }

        if (state.round && this.scrubDeletedPlayersFromRound(state.round, playerIds)) changed = true;
        if (state.notice?.playerId && playerIds.has(state.notice.playerId)) {
          state.notice = null;
          changed = true;
        }
        if (state.bannedSessionHashes.includes(sessionHash)) {
          state.bannedSessionHashes = state.bannedSessionHashes.filter((hash) => hash !== sessionHash);
          changed = true;
        }
        if (!changed) continue;
        if (!playerDepartureChanged) {
          state.version += 1;
          state.updatedAt = now;
        }

        if (state.players.length === 0) {
          this.store.deleteParty(state.id);
          deletedPartyIds.push(state.id);
        } else {
          this.store.saveParty(state);
          changedPartyIds.push(state.id);
        }
      }
      this.store.deleteMembership(sessionHash);
      this.store.deleteSuggestionsForSession(sessionHash);
      this.store.deleteSession(sessionHash);
      return { removedPlayers, changedPartyIds, deletedPartyIds };
    });

    const deleted = new Set(outcome.deletedPartyIds);
    for (const { partyId, playerId } of outcome.removedPlayers) {
      if (!deleted.has(partyId)) this.removePlayerSockets(partyId, playerId, "left");
    }
    for (const partyId of outcome.deletedPartyIds) this.removePartySockets(partyId, "expired");
    for (const partyId of outcome.changedPartyIds) this.broadcast(partyId);
  }

  async localizeRoundQuestions(
    rawCode: string,
    roundId: string,
    viewerId: string,
    translate: (text: string, lang: GameLanguage) => Promise<string>,
  ): Promise<PartySnapshot | null> {
    const code = normalizePartyCode(rawCode);
    const initial = this.store.getPartyByCode(code);
    if (!initial || !initial.round || initial.round.id !== roundId) return null;
    const lang = initial.settings.language ?? "en";
    if (lang === "en") return null;

    const [normalQuestion, impostorQuestion] = await Promise.all([
      translate(initial.round.normalQuestion, lang),
      translate(initial.round.impostorQuestion, lang),
    ]);

    const outcome = this.store.transaction(() => {
      const state = this.store.getPartyByCode(code);
      if (!state || !state.round || state.round.id !== roundId) return null;
      if (state.round.normalQuestion === normalQuestion && state.round.impostorQuestion === impostorQuestion) {
        return null;
      }
      state.round.normalQuestion = normalQuestion;
      state.round.impostorQuestion = impostorQuestion;
      state.version += 1;
      state.updatedAt = this.now();
      this.store.saveParty(state);
      return {
        partyId: state.id,
        snapshot: state.players.some((player) => player.id === viewerId)
          ? this.snapshot(state, viewerId, this.connectedIds(state.id))
          : null,
      };
    });

    if (!outcome) return null;
    this.broadcast(outcome.partyId);
    return outcome.snapshot;
  }

  authorizeSocket(rawCode: string, sessionHash: string): PartySocketIdentity {
    const code = normalizePartyCode(rawCode);
    this.maintenance();
    const now = this.now();
    return this.store.transaction(() => {
      this.requireSession(sessionHash, now);
      const state = this.store.getPartyByCode(code);
      if (!state) throw partyNotFound();
      const player = this.requireMember(state, sessionHash);
      return { partyId: state.id, playerId: player.id, sessionHash };
    });
  }

  socketOpened(identity: PartySocketIdentity, socket: PartySocket): void {
    if (this.isStopping) {
      socket.close(1001, "Server shutting down");
      return;
    }
    this.maintenance();
    const now = this.now();
    const outcome = this.store.transaction(() => {
      const state = this.store.getPartyById(identity.partyId);
      if (!state) return { accepted: false as const, reason: "expired" as const };
      const session = this.store.getSession(identity.sessionHash);
      if (!session || session.expiresAt <= now) return { accepted: false as const, reason: "expired" as const };
      const membership = this.store.getMembership(identity.sessionHash);
      if (!membership || membership.partyId !== state.id || membership.playerId !== identity.playerId) {
        const reason = state.bannedSessionHashes.includes(identity.sessionHash) ? "kicked" as const : "left" as const;
        return { accepted: false as const, reason };
      }
      const player = state.players.find((candidate) => candidate.id === identity.playerId && candidate.sessionHash === identity.sessionHash);
      if (!player) throw internalMembershipError();
      const changed = !player.connected || player.disconnectedAt !== null;
      if (changed) {
        player.connected = true;
        player.disconnectedAt = null;
        state.version += 1;
        this.store.saveParty(state);
      }
      return { accepted: true as const, changed, state };
    });

    if (!outcome.accepted) {
      this.sendRemoved(socket, outcome.reason);
      socket.close(1008, "Membership is no longer active");
      return;
    }
    this.addSocket(identity.partyId, identity.playerId, socket);
    if (outcome.changed) this.broadcast(identity.partyId);
    else this.sendSnapshot(socket, outcome.state, identity.playerId);
  }

  socketClosed(identity: PartySocketIdentity, socket: PartySocket): void {
    if (this.isStopping) return;
    const playerSockets = this.getSocketSet(identity.partyId, identity.playerId);
    if (!playerSockets || !playerSockets.delete(socket)) return;
    if (playerSockets.size > 0) return;
    this.deleteSocketSet(identity.partyId, identity.playerId);

    const now = this.now();
    const changed = this.store.transaction(() => {
      const state = this.store.getPartyById(identity.partyId);
      if (!state) return false;
      const player = state.players.find((candidate) => candidate.id === identity.playerId && candidate.sessionHash === identity.sessionHash);
      if (!player || !player.connected) return false;
      player.connected = false;
      player.disconnectedAt = now;
      state.version += 1;
      this.store.saveParty(state);
      return true;
    });
    if (changed) this.broadcast(identity.partyId);
  }

  maintenance(now = this.now()): void {
    if (this.isStopping || this.isMaintaining) return;
    this.isMaintaining = true;
    try {
      this.runMaintenance(now, this.store.listParties());
    } finally {
      this.isMaintaining = false;
    }
  }

  private runMaintenance(now: number, parties: PartyState[]): void {
    if (now - this.lastReportCleanupAt >= 60_000) {
      this.store.deleteExpiredReports(now - SAFETY_REPORT_RETENTION_MS);
      this.lastReportCleanupAt = now;
    }
    const partiesById = new Map<string, PartyState>(parties.map((state) => [state.id, state]));
    this.removeExpiredSessions(now, partiesById);
    this.removeExpiredMembers(now, partiesById);
    this.pruneInactiveParties(now, partiesById);
    this.advanceDeadlines(now, partiesById);
  }

  private recoverPersistedParties(): void {
    const now = this.now();
    const parties = this.store.listParties();
    for (const state of parties) {
      this.store.transaction(() => {
        if (this.store.listMembershipsForParty(state.id).length !== state.players.length) throw internalMembershipError();
        for (const player of state.players) this.assertMembershipRow(state, player);
        for (const player of state.players) {
          player.connected = false;
          player.disconnectedAt = now;
        }
        state.version += 1;
        this.store.saveParty(state);
      });
    }
    this.runMaintenance(now, parties);
  }

  private removeExpiredSessions(now: number, partiesById: Map<string, PartyState>): void {
    for (const candidate of this.store.listExpiredSessions(now)) {
      const outcome = this.store.transaction(() => {
        const session = this.store.getSession(candidate.tokenHash);
        if (!session || session.expiresAt > now) return null;
        const membership = this.store.getMembership(candidate.tokenHash);
        if (!membership) {
          this.store.deleteSession(candidate.tokenHash);
          return null;
        }

        const state = partiesById.get(membership.partyId);
        if (!state) throw internalMembershipError();
        const player = state.players.find((person) => person.id === membership.playerId && person.sessionHash === candidate.tokenHash);
        if (!player) throw internalMembershipError();
        this.assertMembershipRow(state, player);
        this.store.deleteMembership(candidate.tokenHash);
        const removed = playerDeparture(state, player.id, now, false);
        const deleted = state.players.length === 0;
        if (deleted) this.store.deleteParty(state.id);
        else this.store.saveParty(state);
        this.store.deleteSession(candidate.tokenHash);
        return { partyId: state.id, playerId: removed.id, deleted };
      });
      if (!outcome) continue;
      if (outcome.deleted) partiesById.delete(outcome.partyId);
      this.removePlayerSockets(outcome.partyId, outcome.playerId, "expired");
      if (outcome.deleted) this.removePartySockets(outcome.partyId, "expired");
      else this.broadcast(outcome.partyId);
    }
  }

  private removeExpiredMembers(now: number, partiesById: Map<string, PartyState>): void {
    for (const state of partiesById.values()) {
      const outcome = this.store.transaction(() => {
        const expired = state.players.filter((player) =>
          !player.connected && player.disconnectedAt !== null && now - player.disconnectedAt >= RECONNECTION_GRACE_MS,
        );
        if (expired.length === 0) return null;
        for (const player of expired) {
          this.assertMembershipRow(state, player);
          this.store.deleteMembership(player.sessionHash);
          playerDeparture(state, player.id, now, false);
        }
        const deleted = state.players.length === 0;
        if (deleted) this.store.deleteParty(state.id);
        else this.store.saveParty(state);
        return { partyId: state.id, playerIds: expired.map((player) => player.id), deleted };
      });
      if (!outcome) continue;
      if (outcome.deleted) {
        partiesById.delete(outcome.partyId);
        this.removePartySockets(outcome.partyId, "expired");
      } else {
        for (const playerId of outcome.playerIds) this.removePlayerSockets(outcome.partyId, playerId, "expired");
        this.broadcast(outcome.partyId);
      }
    }
  }

  private pruneInactiveParties(now: number, partiesById: Map<string, PartyState>): void {
    for (const state of partiesById.values()) {
      const deleted = this.store.transaction(() => {
        if (now - state.updatedAt < PARTY_INACTIVITY_MS) return false;
        this.store.deleteParty(state.id);
        return true;
      });
      if (deleted) {
        partiesById.delete(state.id);
        this.removePartySockets(state.id, "expired");
      }
    }
  }

  private advanceDeadlines(now: number, partiesById: Map<string, PartyState>): void {
    if (!this.deadlineHandler || this.isStopping) return;
    let nextDeadlineAt: number | null = null;
    for (const state of partiesById.values()) {
      const changed = this.store.transaction(() => {
        if (!this.deadlineHandler) return false;
        if (!this.deadlineHandler(state, this.context(state.id, now))) return false;
        state.version += 1;
        state.updatedAt = now;
        this.store.saveParty(state);
        return true;
      });
      if (changed) this.broadcast(state.id);
      const deadlineAt = phaseWakeAt(state);
      if (deadlineAt !== null && (nextDeadlineAt === null || deadlineAt < nextDeadlineAt)) {
        nextDeadlineAt = deadlineAt;
      }
    }
    this.scheduleDeadlineWake(nextDeadlineAt);
  }

  private scheduleDeadlineWake(deadlineAt: number | null): void {
    if ((this.deadlineWake?.deadlineAt ?? null) === deadlineAt) return;
    if (this.deadlineWake) clearTimeout(this.deadlineWake.timer);
    this.deadlineWake = null;
    if (deadlineAt === null) return;
    const timer = setTimeout(() => {
      this.deadlineWake = null;
      try { this.maintenance(); }
      catch { console.error("Party maintenance failed"); }
    }, Math.max(0, deadlineAt - this.now()));
    this.deadlineWake = { deadlineAt, timer };
  }

  private generateCode(): string {
    let code = "";
    for (let index = 0; index < 6; index += 1) {
      const selection = this.randomInt(CODE_ALPHABET.length);
      if (!Number.isInteger(selection) || selection < 0 || selection >= CODE_ALPHABET.length) {
        throw new Error("randomInt returned a value outside its requested range");
      }
      code += CODE_ALPHABET[selection];
    }
    return code;
  }

  private requireSession(sessionHash: string, now: number): void {
    const session = this.store.getSession(sessionHash);
    if (!session || session.expiresAt <= now) throw sessionRequired();
  }

  private currentPartyCode(sessionHash: string): string | null {
    const membership = this.store.getMembership(sessionHash);
    if (!membership) return null;
    const state = this.store.getPartyById(membership.partyId);
    if (!state) throw internalMembershipError();
    const player = state.players.find((candidate) => candidate.id === membership.playerId && candidate.sessionHash === sessionHash);
    if (!player) throw internalMembershipError();
    return state.code;
  }

  private requireMember(state: PartyState, sessionHash: string): PlayerState {
    const membership = this.store.getMembership(sessionHash);
    if (!membership || membership.partyId !== state.id) {
      if (state.bannedSessionHashes.includes(sessionHash)) throw apiError("KICKED", 403, "You were removed from this party.");
      throw apiError("NOT_MEMBER", 403, "You are not a member of this party.");
    }
    const player = state.players.find((candidate) => candidate.id === membership.playerId && candidate.sessionHash === sessionHash);
    if (!player) throw internalMembershipError();
    return player;
  }

  private assertMembershipRow(state: PartyState, player: PlayerState): void {
    const membership = this.store.getMembership(player.sessionHash);
    if (!membership || membership.partyId !== state.id || membership.playerId !== player.id) throw internalMembershipError();
  }

  private scrubDeletedPlayersFromRound(round: NonNullable<PartyState["round"]>, playerIds: ReadonlySet<string>): boolean {
    const redacted = round.participants.filter((participant) => playerIds.has(participant.id));
    if (redacted.length === 0) return false;
    const replacementIds = new Map(redacted.map((participant) => [participant.id, randomUUID()]));
    round.participants = round.participants.map((participant) => replacementIds.has(participant.id)
      ? { ...participant, id: replacementIds.get(participant.id)!, name: "Former guest", colorId: "coral" }
      : participant);
    if (replacementIds.has(round.impostorId)) round.impostorId = replacementIds.get(round.impostorId)!;
    for (const id of replacementIds.keys()) {
      delete round.answers[id];
      delete round.votes[id];
      if (round.roundPoints) delete round.roundPoints[id];
    }
    for (const [voterId, targetId] of Object.entries(round.votes)) {
      if (replacementIds.has(targetId)) delete round.votes[voterId];
    }
    round.readyPlayerIds = round.readyPlayerIds.filter((id) => !replacementIds.has(id));
    if (round.rerollVoterIds) round.rerollVoterIds = round.rerollVoterIds.filter((id) => !replacementIds.has(id));
    if (round.nextRoundVoterIds) round.nextRoundVoterIds = round.nextRoundVoterIds.filter((id) => !replacementIds.has(id));
    return true;
  }

  private snapshot(state: PartyState, viewerId: string, connectedIds: ReadonlySet<string>): PartySnapshot {
    const snapshot = projectParty(state, viewerId, connectedIds);
    if (snapshot.phase === "voting" && snapshot.round?.voteDeadlineAt != null) {
      snapshot.round.voteTimeRemainingMs = Math.max(0, snapshot.round.voteDeadlineAt - this.now());
    }
    if (this.edition === "play") delete snapshot.customQuestions;
    return snapshot;
  }

  private context(partyId: string, now: number): PartyActionContext {
    return {
      now,
      randomInt: this.randomInt,
      connectedIds: this.connectedIds(partyId),
      ...(this.edition === "play" ? {
        isPlayEdition: true,
        questionPairs: (_spicyMode, _language, enabledTopics) => getPlayQuestionPairs(enabledTopics),
      } : {}),
    };
  }

  private connectedIds(partyId: string): ReadonlySet<string> {
    return new Set(this.sockets.get(partyId)?.keys() ?? []);
  }

  private getSocketSet(partyId: string, playerId: string): Set<PartySocket> | undefined {
    return this.sockets.get(partyId)?.get(playerId);
  }

  private addSocket(partyId: string, playerId: string, socket: PartySocket): void {
    let players = this.sockets.get(partyId);
    if (!players) {
      players = new Map();
      this.sockets.set(partyId, players);
    }
    let playerSockets = players.get(playerId);
    if (!playerSockets) {
      playerSockets = new Set();
      players.set(playerId, playerSockets);
    }
    playerSockets.add(socket);
  }

  private deleteSocketSet(partyId: string, playerId: string): void {
    const players = this.sockets.get(partyId);
    players?.delete(playerId);
    if (players?.size === 0) this.sockets.delete(partyId);
  }

  private removePlayerSockets(partyId: string, playerId: string, reason: RemovedSocketEvent["reason"]): void {
    const playerSockets = this.getSocketSet(partyId, playerId);
    if (!playerSockets) return;
    this.deleteSocketSet(partyId, playerId);
    for (const socket of playerSockets) {
      this.notifyRemoved(socket, reason);
    }
  }

  private removePartySockets(partyId: string, reason: RemovedSocketEvent["reason"]): void {
    const players = this.sockets.get(partyId);
    if (!players) return;
    this.sockets.delete(partyId);
    for (const playerSockets of players.values()) {
      for (const socket of playerSockets) {
        this.notifyRemoved(socket, reason);
      }
    }
  }

  private notifyRemoved(socket: PartySocket, reason: RemovedSocketEvent["reason"]): void {
    this.sendRemoved(socket, reason);
    setTimeout(() => socket.close(1000, reason), REMOVED_SOCKET_CLOSE_DELAY_MS);
  }

  private sendRemoved(socket: PartySocket, reason: RemovedSocketEvent["reason"]): void {
    const event: RemovedSocketEvent = { type: "removed", reason };
    try { socket.send(JSON.stringify(event)); } catch { socket.close(1011, "Unable to send party event"); }
  }

  private sendSnapshot(socket: PartySocket, state: PartyState, viewerId: string): void {
    const event: PartySocketEvent = { type: "snapshot", snapshot: this.snapshot(state, viewerId, this.connectedIds(state.id)) };
    try { socket.send(JSON.stringify(event)); } catch { socket.close(1011, "Unable to send party snapshot"); }
  }

  private broadcast(partyId: string): void {
    if (this.isStopping) return;
    const players = this.sockets.get(partyId);
    if (!players || players.size === 0) return;
    const state = this.store.getPartyById(partyId);
    if (!state) return;
    const connected = this.connectedIds(partyId);
    for (const [playerId, sockets] of players) {
      const event: PartySocketEvent = { type: "snapshot", snapshot: this.snapshot(state, playerId, connected) };
      const serialized = JSON.stringify(event);
      for (const socket of sockets) {
        try { socket.send(serialized); } catch { socket.close(1011, "Unable to send party snapshot"); }
      }
    }
  }
}

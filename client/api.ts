import { z } from "zod";
import {
  ActionRequestSchema,
  APP_EDITION_SCHEMA,
  ColorIdSchema,
  MAX_PLAYERS,
  PartySettingsSchema,
  PhaseSchema,
  QuestionPairSchema,
  SafetyReportKindSchema,
  SafetyReportStatusSchema,
  type ActionRequest,
  type CreateSuggestionBody,
  type GameLanguage,
  type PartyAction,
  type PartySettings,
  type PartySnapshot,
  type Phase,
  type SafetyReportKind,
  type SafetyReportStatus,
  type UpdateSafetyReportBody,
} from "../shared/protocol";

const AppConfigSchema = z.object({
  edition: APP_EDITION_SCHEMA,
  termsVersion: z.string().min(1),
  privacyContactEmail: z.email().optional(),
});
const OkResponseSchema = z.object({ ok: z.literal(true) });
const ReportsSchema = z.object({ reports: z.array(z.object({
  id: z.string(),
  kind: SafetyReportKindSchema,
  playerName: z.string(),
  text: z.string(),
  createdAt: z.number(),
  status: SafetyReportStatusSchema,
})) });
const BlocksSchema = z.object({ blocks: z.array(z.object({ id: z.string(), playerName: z.string() })) });

export type AppConfig = z.infer<typeof AppConfigSchema>;
export type ReportKind = SafetyReportKind;
export type ReportStatus = SafetyReportStatus;
export type ModerationReport = z.infer<typeof ReportsSchema>["reports"][number];
export type GuestBlock = z.infer<typeof BlocksSchema>["blocks"][number];
export type ModerationAction = NonNullable<UpdateSafetyReportBody["action"]>;

export interface SessionResponse {
  currentPartyCode: string | null;
  acceptedTermsVersion?: string | null;
}

export interface PublicParty {
  code: string;
  roomName?: string;
  hostName: string;
  playerCount: number;
  maxPlayers: typeof MAX_PLAYERS;
}

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly snapshot?: PartySnapshot,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

const partyCodes = /^[A-HJ-NP-Z2-9]{6}$/;

export function normalizePartyCode(value: string): string | null {
  const code = value.trim().toUpperCase().replace(/[\s-]+/g, "");
  return partyCodes.test(code) ? code : null;
}

const PlayerSnapshotSchema = z.object({
  id: z.string(),
  name: z.string(),
  colorId: ColorIdSchema,
  connected: z.boolean(),
  hasAnswered: z.boolean(),
  isReady: z.boolean(),
  hasVoted: z.boolean(),
  score: z.number().int().nonnegative(),
}).strict();
const RoundParticipantSchema = z.object({ id: z.string(), name: z.string(), colorId: ColorIdSchema }).strict();
const RoundSnapshotSchema = z.object({
  id: z.string(),
  number: z.number().int(),
  matchRound: z.number().int(),
  totalRounds: z.number().int(),
  isSpicy: z.boolean(),
  canVote: z.boolean(),
  participants: z.array(RoundParticipantSchema),
  privateQuestion: z.string(),
  myAnswer: z.string().nullable(),
  myVote: z.string().nullable(),
  answerDeadlineAt: z.number().nullable(),
  questionRevealAt: z.number().nullable(),
  voteDeadlineAt: z.number().nullable(),
  voteTimeRemainingMs: z.number().nonnegative().optional(),
  rerollVotes: z.number().int().nonnegative(),
  rerollThreshold: z.number().int().positive(),
  myRerollVote: z.boolean(),
  nextRoundVotes: z.number().int().nonnegative(),
  nextRoundThreshold: z.number().int().positive(),
  myNextRoundVote: z.boolean(),
  answers: z.record(z.string(), z.string()).optional(),
  normalQuestion: z.string().optional(),
  impostorQuestion: z.string().optional(),
  impostorId: z.string().optional(),
  votes: z.record(z.string(), z.string()).optional(),
  roundPoints: z.record(z.string(), z.number().int().nonnegative()).optional(),
}).strict();
const PartySnapshotSchema = z.object({
  code: z.string(),
  roomName: z.string().optional(),
  version: z.number().int().nonnegative(),
  phase: PhaseSchema,
  hostId: z.string(),
  selfId: z.string(),
  settings: PartySettingsSchema,
  players: z.array(PlayerSnapshotSchema),
  round: RoundSnapshotSchema.nullable(),
  notice: z.object({ type: z.literal("round_cancelled"), playerName: z.string() }).strict().nullable(),
  customQuestions: z.array(QuestionPairSchema).optional(),
}).strict();
const SnapshotResponseSchema = z.object({ snapshot: PartySnapshotSchema }).strict();
const ErrorResponseSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }).strict(),
  snapshot: PartySnapshotSchema.optional(),
}).strict();
const SessionResponseSchema = z.object({
  currentPartyCode: z.string().nullable(),
  acceptedTermsVersion: z.string().nullable().optional(),
}).strict();
const PublicPartyListSchema = z.object({
  parties: z.array(z.object({
    code: z.string(),
    roomName: z.string().optional(),
    hostName: z.string(),
    playerCount: z.number().int().nonnegative(),
    maxPlayers: z.literal(MAX_PLAYERS),
  }).strict()),
}).strict();

export function isPartySnapshot(value: unknown): value is PartySnapshot {
  return PartySnapshotSchema.safeParse(value).success;
}

function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  return new ApiError("NETWORK_ERROR", "Unable to reach the party server. Check your connection and try again.", 0);
}

async function request(path: string, init?: Omit<RequestInit, "headers"> & { headers?: Record<string, string> }): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(path, {
      credentials: "same-origin",
      ...init,
      headers: {
        Accept: "application/json",
        ...(init?.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...init?.headers,
      },
    });
  } catch (error) {
    throw toApiError(error);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new ApiError("INTERNAL_ERROR", "The server returned an unreadable response.", response.status);
  }

  if (!response.ok) {
    const parsed = ErrorResponseSchema.safeParse(payload);
    if (!parsed.success) throw new ApiError("INTERNAL_ERROR", "The server returned an invalid error response.", response.status);
    throw new ApiError(parsed.data.error.code, parsed.data.error.message, response.status, parsed.data.snapshot);
  }
  return payload;
}

function readResponse<T>(schema: z.ZodType<T>, payload: unknown): T {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) throw new ApiError("INTERNAL_ERROR", "The server returned an invalid response.", 500);
  return parsed.data;
}

export async function getAppConfig(signal?: AbortSignal): Promise<AppConfig> {
  return readResponse(AppConfigSchema, await request("/api/app-config", { signal }));
}

export async function acceptTerms(version: string): Promise<void> {
  readResponse(OkResponseSchema, await request("/api/terms", { method: "POST", body: JSON.stringify({ version }) }));
}

export async function deleteSession(): Promise<void> {
  readResponse(OkResponseSchema, await request("/api/session", { method: "DELETE" }));
}

export async function reportContent(code: string, kind: ReportKind, playerId: string): Promise<void> {
  readResponse(OkResponseSchema, await request(`/api/parties/${encodeURIComponent(code)}/reports`, {
    method: "POST",
    body: JSON.stringify({ playerId, kind }),
  }));
}

export async function blockPlayer(code: string, playerId: string): Promise<void> {
  readResponse(LeftResponseSchema, await request(`/api/parties/${encodeURIComponent(code)}/blocks`, {
    method: "POST",
    body: JSON.stringify({ playerId }),
  }));
}

export async function listReports(token: string, status: ReportStatus | "all"): Promise<ModerationReport[]> {
  const query = status === "all" ? "" : `?status=${status}`;
  const payload = await request(`/api/admin/reports${query}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return readResponse(ReportsSchema, payload).reports;
}

export async function updateReport(
  token: string,
  id: string,
  status: Exclude<ReportStatus, "pending">,
  action?: ModerationAction,
): Promise<void> {
  readResponse(OkResponseSchema, await request(`/api/admin/reports/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ status, action }),
  }));
}

export async function listBlocks(): Promise<GuestBlock[]> {
  return readResponse(BlocksSchema, await request("/api/blocks")).blocks;
}

export async function unblockGuest(id: string): Promise<void> {
  readResponse(OkResponseSchema, await request(`/api/blocks/${encodeURIComponent(id)}`, { method: "DELETE" }));
}

function requireSnapshot(payload: unknown): PartySnapshot {
  const parsed = SnapshotResponseSchema.safeParse(payload);
  if (parsed.success) return parsed.data.snapshot;
  throw new ApiError("INTERNAL_ERROR", "The server returned an invalid party snapshot.", 500);
}

export async function createSession(signal?: AbortSignal): Promise<SessionResponse> {
  const payload = await request("/api/session", {
    method: "POST",
    signal,
    body: JSON.stringify({}),
  });
  const parsed = SessionResponseSchema.safeParse(payload);
  if (!parsed.success) throw new ApiError("INTERNAL_ERROR", "The server returned an invalid guest session.", 500);
  return parsed.data;
}

const SuggestionResponseSchema = z.object({ ok: z.literal(true), id: z.string() }).strict();

export async function submitQuestionSuggestion(suggestion: CreateSuggestionBody): Promise<void> {
  const payload = await request("/api/suggestions", { method: "POST", body: JSON.stringify(suggestion) });
  if (!SuggestionResponseSchema.safeParse(payload).success) {
    throw new ApiError("INTERNAL_ERROR", "The server returned an invalid suggestion response.", 500);
  }
}

export async function listParties(): Promise<PublicParty[]> {
  const payload = await request("/api/parties");
  const parsed = PublicPartyListSchema.safeParse(payload);
  if (!parsed.success) throw new ApiError("INTERNAL_ERROR", "The server returned an invalid party list.", 500);
  return parsed.data.parties;
}

export async function createParty(name: string, visibility: "private" | "public", language?: GameLanguage, roomName?: string): Promise<PartySnapshot> {
  const trimmedRoom = roomName?.trim();
  const payload = await request("/api/parties", {
    method: "POST",
    body: JSON.stringify({
      name,
      visibility,
      ...(language ? { language } : {}),
      ...(trimmedRoom ? { roomName: trimmedRoom } : {}),
    }),
  });
  return requireSnapshot(payload);
}

export async function joinParty(code: string, name: string): Promise<PartySnapshot> {
  const normalizedCode = normalizePartyCode(code);
  if (!normalizedCode) throw new ApiError("VALIDATION_ERROR", "Enter a valid six-character party code.", 400);
  const payload = await request(`/api/parties/${normalizedCode}/join`, {
    method: "POST",
    body: JSON.stringify({ name }),
  });
  return requireSnapshot(payload);
}

export async function getParty(code: string, signal?: AbortSignal): Promise<PartySnapshot> {
  const normalizedCode = normalizePartyCode(code);
  if (!normalizedCode) throw new ApiError("VALIDATION_ERROR", "Enter a valid six-character party code.", 400);
  const payload = await request(`/api/parties/${normalizedCode}`, { signal });
  return requireSnapshot(payload);
}

const LeftResponseSchema = z.object({ left: z.literal(true) }).strict();

export async function sendAction(code: string, action: PartyAction, phase: Phase, roundId: string | null): Promise<{ snapshot: PartySnapshot } | { left: true }> {
  const normalizedCode = normalizePartyCode(code);
  if (!normalizedCode) throw new ApiError("VALIDATION_ERROR", "Enter a valid six-character party code.", 400);
  const parsedRequest = ActionRequestSchema.safeParse({ expectedPhase: phase, roundId, action });
  if (!parsedRequest.success) throw new ApiError("VALIDATION_ERROR", "This party action is not valid.", 400);
  const requestBody: ActionRequest = parsedRequest.data;
  const payload = await request(`/api/parties/${normalizedCode}/actions`, {
    method: "POST",
    body: JSON.stringify(requestBody),
  });
  if (LeftResponseSchema.safeParse(payload).success) return { left: true };
  return { snapshot: requireSnapshot(payload) };
}

export function describeApiError(error: unknown): string {
  if (error instanceof ApiError) return `${error.message} (${error.code})`;
  if (error instanceof Error) return error.message;
  return "Something went wrong. Please try again.";
}

export function asApiError(error: unknown): ApiError {
  return toApiError(error);
}

export type { PartyAction, PartySettings, PartySnapshot };

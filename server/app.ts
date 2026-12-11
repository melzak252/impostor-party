import index from "../client/index.html";
import { createHash, randomInt as cryptoRandomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, access } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import {
  AcceptTermsBodySchema,
  ActionRequestSchema,
  APP_VERSION,
  CreateBlockBodySchema,
  CreateSafetyReportBodySchema,
  CreateSuggestionBodySchema,
  GameLanguageSchema,
  normalizeSuggestionText,
  SafetyReportStatusSchema,
  SUGGESTION_MAX_LENGTH,
  SUGGESTION_MIN_LENGTH,
  SuggestionStatusSchema,
  TERMS_VERSION,
  type AppEdition,
  UpdateSafetyReportBodySchema,
  UpdateSuggestionStatusSchema,
} from "../shared/protocol";
import { PartyError, PartyService, hashSessionToken } from "./party";
import type { PartySocketIdentity } from "./party";
import { PartyStore } from "./store";
import { advanceGameDeadline, applyGameAction } from "./game";
import { getQuestionCatalog, setApprovedSuggestions } from "./questions";
import { getPlayQuestionCatalog } from "./questionsPlay";
import { translateText } from "./translate";

const MAX_REQUEST_BYTES = 16 * 1024;
const COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const AUDIO_ASSETS: Record<string, true> = {
  "draw.ogg": true,
  "flip.ogg": true,
  "question.ogg": true,
  "vote.ogg": true,
  "results.ogg": true,
  "lobby.ogg": true,
};

const EmptyBodySchema = z.object({}).strict();
const CreatePartyBodySchema = z.object({
  name: z.string(),
  visibility: z.enum(["private", "public"]),
  language: GameLanguageSchema.optional(),
  roomName: z.string().optional(),
}).strict();
const JoinPartyBodySchema = z.object({ name: z.string() }).strict();
const QuestionReviewBodySchema = z.object({
  action: z.enum(["edit", "delete", "clear"]),
  note: z.string().max(500),
  text: z.string().max(300),
}).strict();

interface QuestionReviewEntry {
  action: "edit" | "delete";
  note: string;
  text: string;
  updatedAt: number;
}

export interface AppOptions {
  port: number;
  hostname: string;
  dbPath: string;
  edition?: AppEdition;
  appOrigin?: string;
  webAppOrigin?: string;
  allowSameHostOrigin?: boolean;
  adminToken?: string;
  privacyContactEmail?: string;
  production?: boolean;
  now?: () => number;
  randomInt?: (maxExclusive: number) => number;
}

class RequestRateLimiter {
  private readonly requests = new Map<string, { windowMs: number; timestamps: number[] }>();
  private operations = 0;

  consume(scope: string, address: string, limit: number, windowMs: number, now: number): boolean {
    const key = `${scope}\u0000${address}`;
    const bucket = this.requests.get(key) ?? { windowMs, timestamps: [] };
    const cutoff = now - bucket.windowMs;
    while (bucket.timestamps.length > 0 && bucket.timestamps[0]! <= cutoff) bucket.timestamps.shift();
    if (bucket.timestamps.length >= limit) {
      this.requests.set(key, bucket);
      return false;
    }
    bucket.timestamps.push(now);
    this.requests.set(key, bucket);
    this.operations += 1;
    if (this.operations % 256 === 0) this.removeExpired(now);
    return true;
  }

  private removeExpired(now: number): void {
    for (const [key, bucket] of this.requests) {
      const cutoff = now - bucket.windowMs;
      while (bucket.timestamps.length > 0 && bucket.timestamps[0]! <= cutoff) bucket.timestamps.shift();
      if (bucket.timestamps.length === 0) this.requests.delete(key);
    }
  }
}

function apiResponse(body: unknown, status = 200, headers?: HeadersInit): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Content-Type", "application/json; charset=utf-8");
  responseHeaders.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(body), { status, headers: responseHeaders });
}

function apiErrorResponse(error: unknown): Response {
  if (error instanceof PartyError) {
    const body: { error: { code: string; message: string }; snapshot?: unknown } = {
      error: { code: error.code, message: error.message },
    };
    if (error.snapshot) body.snapshot = error.snapshot;
    return apiResponse(body, error.status);
  }
  return apiResponse({ error: { code: "INTERNAL_ERROR", message: "An unexpected server error occurred." } }, 500);
}

function validationError(): PartyError {
  return new PartyError("VALIDATION_ERROR", 400, "The request body is invalid.");
}

function rateLimitError(): PartyError {
  return new PartyError("RATE_LIMITED", 429, "Too many requests. Try again shortly.");
}

function sha256Bytes(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function requireAdminAuth(request: Request, adminToken: string | undefined): void {
  if (!adminToken) {
    throw new PartyError("FORBIDDEN", 403, "Admin moderation is not configured.");
  }
  const authHeader = request.headers.get("authorization");
  const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const headerToken = request.headers.get("x-admin-token")?.trim() ?? "";
  const candidate = bearer || headerToken;
  if (!candidate || !timingSafeEqual(sha256Bytes(candidate), sha256Bytes(adminToken))) {
    throw new PartyError("UNAUTHORIZED", 401, "Invalid or missing admin token.");
  }
}

async function readJsonBody(request: Request): Promise<unknown> {
  const mediaType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") throw validationError();
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    if (!/^\d+$/.test(contentLength) || Number(contentLength) > MAX_REQUEST_BYTES) throw validationError();
  }
  if (!request.body) throw validationError();

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength > MAX_REQUEST_BYTES) {
        await reader.cancel().catch(() => {});
        throw validationError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return parsed;
  } catch {
    throw validationError();
  }
}

function parseBody<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw validationError();
  return result.data;
}

function isAllowedOrigin(request: Request, appOrigin: string | undefined, allowSameHostOrigin: boolean): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  if (appOrigin && origin === appOrigin) return true;
  if (!allowSameHostOrigin) return false;
  const host = request.headers.get("host");
  if (!host) return false;
  try {
    const parsed = new URL(origin);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.origin === origin && parsed.host === host;
  } catch {
    return false;
  }
}

function requireOrigin(request: Request, appOrigin: string | undefined, allowSameHostOrigin: boolean): void {
  if (!isAllowedOrigin(request, appOrigin, allowSameHostOrigin)) {
    throw new PartyError("FORBIDDEN", 403, "This request must come from the configured application origin.");
  }
}

function sessionTokenFromCookie(request: Request): string | null {
  const cookieHeader = request.headers.get("cookie");
  if (!cookieHeader) return null;
  let token: string | null = null;
  for (const entry of cookieHeader.split(";")) {
    const separator = entry.indexOf("=");
    if (separator < 0 || entry.slice(0, separator).trim() !== "impostor_session") continue;
    if (token !== null) return null;
    const value = entry.slice(separator + 1).trim();
    if (!SESSION_TOKEN_PATTERN.test(value)) return null;
    token = value;
  }
  return token;
}

function sessionCookie(token: string, secure: boolean): string {
  const securePart = secure ? "; Secure" : "";
  return `impostor_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${COOKIE_MAX_AGE_SECONDS}${securePart}`;
}

function decodePartyCode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw validationError();
  }
}

function peerAddress(server: Bun.Server<PartySocketIdentity>, request: Request): string {
  return server.requestIP(request)?.address ?? "unknown";
}

export async function createApp(options: AppOptions): Promise<{ url: string; close(): Promise<void> }> {
  const edition = options.edition ?? "web";
  if (edition !== "web" && edition !== "play") throw new Error("APP_EDITION must be exactly 'web' or 'play'.");
  const production = options.production ?? process.env.NODE_ENV === "production";
  const adminToken = options.adminToken?.trim() || undefined;
  let privacyContactEmail: string | undefined;
  const configuredPrivacyEmail = options.privacyContactEmail?.trim();
  if (configuredPrivacyEmail) {
    const result = z.string().email().max(254).safeParse(configuredPrivacyEmail);
    if (!result.success) throw new Error("PRIVACY_CONTACT_EMAIL must be a valid email address.");
    privacyContactEmail = result.data;
  }
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) throw new Error("PORT must be an integer from 0 through 65535");
  if (!options.hostname.trim()) throw new Error("HOST must not be empty");
  if (!options.dbPath.trim()) throw new Error("DATABASE_PATH must not be empty");

  let parsedAppOrigin: URL | undefined;
  if (options.appOrigin) {
    try { parsedAppOrigin = new URL(options.appOrigin); } catch { throw new Error("APP_ORIGIN must be a valid absolute HTTP(S) origin"); }
    if (!(["http:", "https:"].includes(parsedAppOrigin.protocol)) || parsedAppOrigin.origin !== options.appOrigin.replace(/\/$/, "")) {
      throw new Error("APP_ORIGIN must be a valid HTTP(S) origin without a path");
    }
  }
  if (edition === "play" && production) {
    if (!adminToken) throw new Error("ADMIN_TOKEN is required for Play production moderation.");
    if (!privacyContactEmail) throw new Error("PRIVACY_CONTACT_EMAIL is required for Play production.");
    if (!parsedAppOrigin || parsedAppOrigin.protocol !== "https:") {
      throw new Error("APP_ORIGIN must be HTTPS for Play production.");
    }
    if (!options.webAppOrigin) throw new Error("WEB_APP_ORIGIN is required to verify a separate Play origin.");
    let webOrigin: URL;
    try { webOrigin = new URL(options.webAppOrigin); } catch { throw new Error("WEB_APP_ORIGIN must be a valid absolute HTTPS origin"); }
    if (webOrigin.protocol !== "https:" || webOrigin.origin !== options.webAppOrigin.replace(/\/$/, "")) {
      throw new Error("WEB_APP_ORIGIN must be a valid HTTPS origin without a path");
    }
    if (webOrigin.origin === parsedAppOrigin.origin) throw new Error("Play and web must use a different origin.");
  }
  if (options.dbPath !== ":memory:") await mkdir(dirname(options.dbPath), { recursive: true });

  let openedStore: PartyStore | undefined;
  try {
    openedStore = new PartyStore(options.dbPath, edition);
    await access(options.dbPath === ":memory:" ? "." : options.dbPath);
  } catch (error) {
    openedStore?.close();
    throw new Error(`Unable to open database at ${options.dbPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!openedStore) throw new Error("Unable to open the party database");
  const store = openedStore;

  let parties: PartyService;
  try {
    parties = new PartyService(store, options.now ?? Date.now, options.randomInt ?? cryptoRandomInt, edition);
  } catch (error) {
    store.close();
    throw error;
  }
  parties.setGameActionHandler(applyGameAction);
  parties.setDeadlineHandler(advanceGameDeadline);
  if (edition === "web") setApprovedSuggestions(store.listSuggestions("approved"));
  const now = options.now ?? Date.now;
  const rateLimiter = new RequestRateLimiter();
  const requireTerms = (sessionHash: string): void => {
    if (edition === "play" && !parties.hasAcceptedTerms(sessionHash, TERMS_VERSION)) {
      throw new PartyError("TERMS_REQUIRED", 403, "Accept the current terms before continuing.");
    }
  };
  const sessionPayload = (currentPartyCode: string | null, acceptedTermsVersion: string | null) =>
    edition === "play" ? { currentPartyCode, acceptedTermsVersion } : { currentPartyCode };
  let stopping = false;
  let appOrigin = parsedAppOrigin?.origin;
  const allowSameHostOrigin = Boolean(options.allowSameHostOrigin);
  const routes = production ? {} : {
    "/": index,
    "/join/:code": index,
    "/party/:code": index,
    "/questions": index,
    "/suggest": index,
    "/practice": index,
    "/privacy": index,
    "/terms": index,
    "/support": index,
    "/admin/reports": index,
  };

  let server: Bun.Server<PartySocketIdentity>;
  try {
    server = Bun.serve<PartySocketIdentity>({
      port: options.port,
      hostname: options.hostname,
      development: !production,
      routes,
      websocket: {
        maxPayloadLength: 4 * 1024,
        idleTimeout: 60,
        open(socket) {
          try { parties.socketOpened(socket.data, socket); }
          catch {
            socket.close(1011, "Unable to open party connection");
          }
        },
        message(socket) {
          socket.close(1008, "Send party actions over HTTP");
        },
        close(socket) {
          parties.socketClosed(socket.data, socket);
        },
      },
      async fetch(request, server) {
        if (stopping) return new Response("Server shutting down", { status: 503 });
        const url = new URL(request.url);
        const path = url.pathname;
        if (path.startsWith("/audio/")) {
          const audioName = path.slice("/audio/".length);
          if (request.method !== "GET" || !AUDIO_ASSETS[audioName]) {
            return new Response("Not found", { status: 404 });
          }
          const audioDirectory = production
            ? join(process.cwd(), "audio")
            : join(process.cwd(), "client", "audio");
          const audioFile = Bun.file(join(audioDirectory, audioName));
          if (!(await audioFile.exists())) return new Response("Not found", { status: 404 });
          return new Response(audioFile, {
            headers: {
              "Content-Type": "audio/ogg",
              "Cache-Control": "public, max-age=86400",
              "X-Content-Type-Options": "nosniff",
            },
          });
        }
        if (
          production
          && request.method === "GET"
          && (path === "/" || path === "/questions" || path === "/suggest" || path === "/practice" || path === "/privacy" || path === "/terms" || path === "/support" || path === "/admin/reports" || /^\/(?:join|party)\/[^/]+$/.test(path))
        ) {
          const html = Bun.file(join(process.cwd(), "index.html"));
          if (await html.exists()) return new Response(html);
        }

        try {
          if (path === "/healthz" && request.method === "GET") {
            return new Response("ok", { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8" } });
          }

          if (path === "/api/version" && request.method === "GET") {
            return apiResponse({ version: APP_VERSION });
          }

          if (path === "/api/app-config" && request.method === "GET") {
            const config: { edition: AppEdition; termsVersion: string; privacyContactEmail?: string } = {
              edition,
              termsVersion: TERMS_VERSION,
            };
            if (privacyContactEmail) config.privacyContactEmail = privacyContactEmail;
            return apiResponse(config);
          }

          if (path === "/api/questions" && request.method === "GET") {
            return apiResponse(edition === "play" ? getPlayQuestionCatalog() : getQuestionCatalog());
          }

          const devReviewsEnabled = !production && edition === "web";
          const reviewsFilePath = join(dirname(options.dbPath), "question-reviews.json");
          if (path === "/api/dev/question-reviews" && request.method === "GET") {
            if (!devReviewsEnabled) return apiResponse({ enabled: false, reviews: {} });
            const file = Bun.file(reviewsFilePath);
            const reviews = (await file.exists())
              ? (await file.json() as Record<string, QuestionReviewEntry>)
              : {};
            return apiResponse({ enabled: true, reviews });
          }

          const devReviewMatch = /^\/api\/dev\/question-reviews\/([A-Za-z0-9_.:-]+)$/.exec(path);
          if (devReviewMatch && request.method === "PUT") {
            if (!devReviewsEnabled) throw new PartyError("FORBIDDEN", 403, "Review mode is only available in development.");
            requireOrigin(request, appOrigin, allowSameHostOrigin);
            const body = parseBody(QuestionReviewBodySchema, await readJsonBody(request));
            const file = Bun.file(reviewsFilePath);
            const reviews: Record<string, QuestionReviewEntry> = (await file.exists())
              ? (await file.json() as Record<string, QuestionReviewEntry>)
              : {};
            const qid = decodeURIComponent(devReviewMatch[1]!);
            if (body.action === "clear") {
              delete reviews[qid];
            } else {
              reviews[qid] = {
                action: body.action,
                note: body.note.trim(),
                text: body.text,
                updatedAt: now(),
              };
            }
            await mkdir(dirname(reviewsFilePath), { recursive: true });
            await Bun.write(reviewsFilePath, JSON.stringify(reviews, null, 2));
            return apiResponse({ enabled: true, reviews });
          }

          if (path === "/api/suggestions" && request.method === "POST") {
            if (edition === "play") throw new PartyError("PLAY_SUGGESTIONS_DISABLED", 403, "Community suggestions are unavailable in Play.");
            if (!appOrigin && !allowSameHostOrigin) throw new PartyError("FORBIDDEN", 403, "The application origin is not configured.");
            requireOrigin(request, appOrigin, allowSameHostOrigin);
            const address = server.requestIP(request)?.address ?? "unknown";
            const token = sessionTokenFromCookie(request);
            const sessionHash = token ? hashSessionToken(token) : null;
            const rateKey = `${address}:${sessionHash ?? "anon"}`;
            if (!rateLimiter.consume("suggestion", rateKey, 5, 60 * 60 * 1000, now())) {
              throw rateLimitError();
            }
            const body = parseBody(CreateSuggestionBodySchema, await readJsonBody(request));
            if (body.honeypot && body.honeypot.trim().length > 0) {
              return apiResponse({ ok: true, id: "accepted" }, 201);
            }
            const text = normalizeSuggestionText(body.text);
            const textLength = Array.from(text).length;
            if (textLength < SUGGESTION_MIN_LENGTH || textLength > SUGGESTION_MAX_LENGTH) {
              throw new PartyError("VALIDATION_ERROR", 400, `Question must be between ${SUGGESTION_MIN_LENGTH} and ${SUGGESTION_MAX_LENGTH} characters.`);
            }
            if (/https?:\/\/|www\./i.test(text)) {
              throw new PartyError("VALIDATION_ERROR", 400, "Links are not allowed in question suggestions.");
            }
            if (store.countPendingSuggestions() >= 500) {
              throw new PartyError("RATE_LIMITED", 429, "Suggestion queue is full. Try again later.");
            }
            const lower = text.toLowerCase();
            const existingBuiltin = getQuestionCatalog().questions.some((q) => q.text.trim().toLowerCase() === lower);
            if (existingBuiltin || store.hasDuplicateSuggestion(text)) {
              throw new PartyError("DUPLICATE_SUGGESTION", 409, "A matching question already exists or is pending review.");
            }
            const created = store.createSuggestion({
              id: randomUUID(),
              topic: body.topic,
              language: body.language,
              spicy: body.spicy,
              text,
              status: "pending",
              sessionHash,
              createdAt: now(),
              reviewedAt: null,
            });
            return apiResponse({ ok: true, id: created.id }, 201);
          }

          if (path === "/api/admin/suggestions" && request.method === "GET") {
            if (edition === "play") throw new PartyError("FORBIDDEN", 403, "Community suggestions are unavailable in Play.");
            requireAdminAuth(request, adminToken);
            const rawStatus = url.searchParams.get("status");
            const status = rawStatus ? parseBody(SuggestionStatusSchema, rawStatus) : undefined;
            return apiResponse({ suggestions: store.listSuggestions(status) });
          }

          const adminSuggestionMatch = /^\/api\/admin\/suggestions\/([0-9a-f-]{36})$/i.exec(path);
          if (adminSuggestionMatch && request.method === "PATCH") {
            if (edition === "play") throw new PartyError("FORBIDDEN", 403, "Community suggestions are unavailable in Play.");
            requireAdminAuth(request, adminToken);
            if (request.headers.get("origin")) requireOrigin(request, appOrigin, allowSameHostOrigin);
            const body = parseBody(UpdateSuggestionStatusSchema, await readJsonBody(request));
            const updated = store.updateSuggestionStatus(adminSuggestionMatch[1]!, body.status, now());
            if (!updated) throw new PartyError("NOT_FOUND", 404, "Suggestion not found.");
            setApprovedSuggestions(store.listSuggestions("approved"));
            return apiResponse({ ok: true, id: adminSuggestionMatch[1]!, status: body.status });
          }

          if (path === "/api/tts" && request.method === "GET") {
            if (edition === "play") throw new PartyError("PARTY_NOT_FOUND", 404, "External text-to-speech is unavailable in Play.");
            const rawLang = (url.searchParams.get("lang") ?? "en").trim().toLowerCase();
            const allowedLangs = new Set(["en", "pl", "es", "de", "fr"]);
            if (!allowedLangs.has(rawLang)) {
              throw validationError();
            }
            const rawText = (url.searchParams.get("text") ?? "").trim().replace(/\s+/g, " ");
            if (!rawText) {
              throw validationError();
            }
            const clippedText = rawText.length > 200 ? rawText.slice(0, 200).trim() : rawText;
            const ttsUrl = `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=${encodeURIComponent(rawLang)}&q=${encodeURIComponent(clippedText)}`;
            const upstream = await fetch(ttsUrl, {
              headers: { "User-Agent": "Mozilla/5.0" },
              signal: AbortSignal.timeout(4000),
            });
            if (!upstream.ok) {
              return new Response("TTS upstream unavailable", { status: 502 });
            }
            const audioBytes = await upstream.arrayBuffer();
            return new Response(audioBytes, {
              status: 200,
              headers: {
                "Content-Type": "audio/mpeg",
                "Cache-Control": "public, max-age=86400",
              },
            });
          }

          if (path === "/ws" && request.method === "GET") {
            if (!isAllowedOrigin(request, appOrigin, allowSameHostOrigin)) {
              throw new PartyError("FORBIDDEN", 403, "This connection must come from the configured application origin.");
            }
            const token = sessionTokenFromCookie(request);
            if (!token) throw new PartyError("SESSION_REQUIRED", 401, "Create or resume a guest session first.");
            const code = url.searchParams.get("code");
            if (!code) throw validationError();
            const identity = parties.authorizeSocket(code, hashSessionToken(token));
            if (server.upgrade(request, { data: identity })) return undefined;
            throw validationError();
          }

          if (path === "/api/terms" && request.method === "POST") {
            if (edition !== "play") throw new PartyError("PARTY_NOT_FOUND", 404, "API route not found.");
            requireOrigin(request, appOrigin, allowSameHostOrigin);
            const token = sessionTokenFromCookie(request);
            if (!token) throw new PartyError("SESSION_REQUIRED", 401, "Create or resume a guest session first.");
            const body = parseBody(AcceptTermsBodySchema, await readJsonBody(request));
            if (body.version !== TERMS_VERSION) throw validationError();
            parties.acceptTerms(hashSessionToken(token), body.version);
            return apiResponse({ ok: true });
          }

          if (path === "/api/session" && request.method === "POST") {
            if (!appOrigin && !allowSameHostOrigin) throw new PartyError("FORBIDDEN", 403, "The application origin is not configured.");
            requireOrigin(request, appOrigin, allowSameHostOrigin);
            parseBody(EmptyBodySchema, await readJsonBody(request));
            const token = sessionTokenFromCookie(request);
            const secureCookie = (request.headers.get("origin") ?? appOrigin ?? "").startsWith("https://");
            if (token) {
              const resumed = parties.resumeSession(token);
              if (resumed) {
                return apiResponse(sessionPayload(resumed.currentPartyCode, resumed.acceptedTermsVersion), 200, {
                  "Set-Cookie": sessionCookie(token, secureCookie),
                });
              }
            }
            if (!rateLimiter.consume("session", peerAddress(server, request), 60, 60_000, (options.now ?? Date.now)())) {
              throw rateLimitError();
            }
            const session = parties.createSession();
            return apiResponse(sessionPayload(session.currentPartyCode, session.acceptedTermsVersion), 200, {
              "Set-Cookie": sessionCookie(session.token, secureCookie),
            });
          }
          if (path === "/api/session" && request.method === "DELETE") {
            requireOrigin(request, appOrigin, allowSameHostOrigin);
            const token = sessionTokenFromCookie(request);
            if (token) {
              parties.deleteGuestSession(hashSessionToken(token));
              if (edition === "web") setApprovedSuggestions(store.listSuggestions("approved"));
            }
            const secureCookie = (request.headers.get("origin") ?? appOrigin ?? "").startsWith("https://");
            const securePart = secureCookie ? "; Secure" : "";
            return apiResponse({ ok: true }, 200, {
              "Set-Cookie": `impostor_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${securePart}`,
            });
          }
          if (path === "/api/blocks" && request.method === "GET") {
            if (edition !== "play") throw new PartyError("PARTY_NOT_FOUND", 404, "API route not found.");
            const token = sessionTokenFromCookie(request);
            if (!token) throw new PartyError("SESSION_REQUIRED", 401, "Create or resume a guest session first.");
            return apiResponse({ blocks: parties.listBlocks(hashSessionToken(token)) });
          }

          const blockRoute = /^\/api\/blocks\/([0-9a-f-]{36})$/i.exec(path);
          if (blockRoute && request.method === "DELETE") {
            if (edition !== "play") throw new PartyError("PARTY_NOT_FOUND", 404, "API route not found.");
            requireOrigin(request, appOrigin, allowSameHostOrigin);
            const token = sessionTokenFromCookie(request);
            if (!token) throw new PartyError("SESSION_REQUIRED", 401, "Create or resume a guest session first.");
            parties.removeBlock(hashSessionToken(token), blockRoute[1]!);
            return apiResponse({ ok: true });
          }


          if (path === "/api/parties" && request.method === "GET") {
            const token = sessionTokenFromCookie(request);
            const sessionHash = token ? hashSessionToken(token) : undefined;
            return apiResponse({ parties: parties.listPublicParties(sessionHash) });
          }

          if (path === "/api/parties" && request.method === "POST") {
            if (!appOrigin && !allowSameHostOrigin) throw new PartyError("FORBIDDEN", 403, "The application origin is not configured.");
            requireOrigin(request, appOrigin, allowSameHostOrigin);
            if (!rateLimiter.consume("create", peerAddress(server, request), 20, 60 * 60_000, (options.now ?? Date.now)())) {
              throw rateLimitError();
            }
            const body = parseBody(CreatePartyBodySchema, await readJsonBody(request));
            const token = sessionTokenFromCookie(request);
            if (!token) throw new PartyError("SESSION_REQUIRED", 401, "Create or resume a guest session first.");
            const sessionHash = hashSessionToken(token);
            requireTerms(sessionHash);
            const snapshot = parties.createParty(sessionHash, body.name, body.visibility, body.language, body.roomName);
            return apiResponse({ snapshot }, 201);
          }

          const partyRoute = /^\/api\/parties\/([^/]+)(?:\/(join|actions|reports|blocks))?$/.exec(path);
          if (partyRoute) {
            const code = decodePartyCode(partyRoute[1]!);
            const actionRoute = partyRoute[2];
            if (actionRoute === "join" && request.method === "POST") {
              if (!appOrigin && !allowSameHostOrigin) throw new PartyError("FORBIDDEN", 403, "The application origin is not configured.");
              requireOrigin(request, appOrigin, allowSameHostOrigin);
              if (!rateLimiter.consume("join", peerAddress(server, request), 30, 60_000, (options.now ?? Date.now)())) {
                throw rateLimitError();
              }
              const body = parseBody(JoinPartyBodySchema, await readJsonBody(request));
              const token = sessionTokenFromCookie(request);
              if (!token) throw new PartyError("SESSION_REQUIRED", 401, "Create or resume a guest session first.");
              const sessionHash = hashSessionToken(token);
              requireTerms(sessionHash);
              const snapshot = parties.joinParty(code, sessionHash, body.name);
              return apiResponse({ snapshot });
            }
            if (actionRoute === "reports" && request.method === "POST") {
              if (edition !== "play") throw new PartyError("PARTY_NOT_FOUND", 404, "API route not found.");
              requireOrigin(request, appOrigin, allowSameHostOrigin);
              const token = sessionTokenFromCookie(request);
              if (!token) throw new PartyError("SESSION_REQUIRED", 401, "Create or resume a guest session first.");
              const sessionHash = hashSessionToken(token);
              requireTerms(sessionHash);
              if (!rateLimiter.consume("report", `${peerAddress(server, request)}:${sessionHash}`, 5, 60 * 60_000, now())) {
                throw rateLimitError();
              }
              const body = parseBody(CreateSafetyReportBodySchema, await readJsonBody(request));
              parties.createSafetyReport(code, sessionHash, body.playerId, body.kind);
              return apiResponse({ ok: true }, 201);
            }
            if (actionRoute === "blocks" && request.method === "POST") {
              if (edition !== "play") throw new PartyError("PARTY_NOT_FOUND", 404, "API route not found.");
              requireOrigin(request, appOrigin, allowSameHostOrigin);
              const token = sessionTokenFromCookie(request);
              if (!token) throw new PartyError("SESSION_REQUIRED", 401, "Create or resume a guest session first.");
              const sessionHash = hashSessionToken(token);
              requireTerms(sessionHash);
              if (!rateLimiter.consume("block", `${peerAddress(server, request)}:${sessionHash}`, 20, 60 * 60_000, now())) {
                throw rateLimitError();
              }
              const body = parseBody(CreateBlockBodySchema, await readJsonBody(request));
              return apiResponse(parties.blockPlayer(code, sessionHash, body.playerId));
            }
            if (actionRoute === "actions" && request.method === "POST") {
              if (!appOrigin && !allowSameHostOrigin) throw new PartyError("FORBIDDEN", 403, "The application origin is not configured.");
              requireOrigin(request, appOrigin, allowSameHostOrigin);
              const body = parseBody(ActionRequestSchema, await readJsonBody(request));
              const token = sessionTokenFromCookie(request);
              if (!token) throw new PartyError("SESSION_REQUIRED", 401, "Create or resume a guest session first.");
              const sessionHash = hashSessionToken(token);
              if (body.action.type === "set_room_name" || body.action.type === "submit_answer" || body.action.type === "save_draft") {
                requireTerms(sessionHash);
              }
              const result = parties.applyAction(code, sessionHash, body);
              if (
                "snapshot" in result
                && result.snapshot.round
                && (result.snapshot.settings.language ?? "en") !== "en"
                && (body.action.type === "start_round"
                  || ((body.action.type === "next_round" || body.action.type === "vote_reroll")
                    && result.snapshot.round.id !== body.roundId))
              ) {
                const localized = await parties.localizeRoundQuestions(code, result.snapshot.round.id, result.snapshot.selfId, translateText);
                if (localized) return apiResponse({ snapshot: localized });
              }
              return apiResponse(result);
            }
            if (!actionRoute && request.method === "GET") {
              const token = sessionTokenFromCookie(request);
              if (!token) throw new PartyError("SESSION_REQUIRED", 401, "Create or resume a guest session first.");
              return apiResponse({ snapshot: parties.getPartySnapshot(code, hashSessionToken(token)) });
            }
          }

          if (path === "/api/admin/reports" && request.method === "GET") {
            if (edition !== "play") throw new PartyError("PARTY_NOT_FOUND", 404, "API route not found.");
            requireAdminAuth(request, adminToken);
            const rawStatus = url.searchParams.get("status");
            const status = rawStatus ? parseBody(SafetyReportStatusSchema, rawStatus) : undefined;
            return apiResponse({ reports: store.listReports(status) });
          }

          const adminReportMatch = /^\/api\/admin\/reports\/([0-9a-f-]{36})$/i.exec(path);
          if (adminReportMatch && request.method === "PATCH") {
            if (edition !== "play") throw new PartyError("PARTY_NOT_FOUND", 404, "API route not found.");
            requireAdminAuth(request, adminToken);
            if (request.headers.get("origin")) requireOrigin(request, appOrigin, allowSameHostOrigin);
            const body = parseBody(UpdateSafetyReportBodySchema, await readJsonBody(request));
            const report = store.getReport(adminReportMatch[1]!);
            if (!report) throw new PartyError("NOT_FOUND", 404, "Report not found.");
            if (body.action) {
              if (body.status !== "resolved") throw new PartyError("VALIDATION_ERROR", 400, "A moderation action must resolve the report.");
              parties.moderateReportAction(report, body.action);
            }
            if (!store.updateReportStatus(report.id, body.status)) throw new PartyError("NOT_FOUND", 404, "Report not found.");
            return apiResponse({ ok: true });
          }

          const devBotsRoute = /^\/api\/dev\/parties\/([^/]+)\/bots$/.exec(path);
          if (devBotsRoute && request.method === "POST" && !production && edition === "web") {
            requireOrigin(request, appOrigin, allowSameHostOrigin);
            const token = sessionTokenFromCookie(request);
            if (!token) throw new PartyError("SESSION_REQUIRED", 401, "Create or resume a guest session first.");
            const code = decodePartyCode(devBotsRoute[1]!);
            const current = parties.getPartySnapshot(code, hashSessionToken(token));
            const botNames = ["Bot Bartek", "Bot Kasia", "Bot Tomek"];
            const botAnswers = ["7", "Shrek", "Pierogi", "Batman", "42", "Minecraft"];
            const spots = Math.max(0, Math.min(3, 6 - current.players.length));
            for (let i = 0; i < spots; i += 1) {
              const botSession = parties.createSession();
              const botHash = hashSessionToken(botSession.token);
              parties.joinParty(code, botHash, botNames[i] ?? `Bot ${i + 1}`);
              const wsUrl = new URL(`/ws?code=${encodeURIComponent(code)}`, server.url);
              wsUrl.protocol = "ws:";
              const botSocket = new (WebSocket as unknown as {
                new (url: string | URL, opts: { headers: Record<string, string> }): WebSocket;
              })(wsUrl, {
                headers: {
                  Cookie: `impostor_session=${botSession.token}`,
                  Origin: server.url.origin,
                },
              });
              let lastActionKey = "";
              botSocket.addEventListener("message", (event) => {
                if (typeof event.data !== "string") return;
                let parsed: { type?: string; snapshot?: any };
                try { parsed = JSON.parse(event.data); } catch { return; }
                if (parsed.type === "removed") { botSocket.close(); return; }
                const snap = parsed.snapshot;
                if (!snap || !snap.round) return;
                const me = snap.players?.find((p: any) => p.id === snap.selfId);
                if (!me) return;
                let action: unknown = null;
                if (snap.phase === "answering" && !me.hasAnswered) {
                  action = { type: "submit_answer", answer: botAnswers[(i + snap.round.number) % botAnswers.length]! };
                } else if (snap.phase === "answers" && (snap.settings?.playMode === "same_room" || snap.settings?.questionRevealMode === "ready") && !me.isReady) {
                  action = { type: "set_ready", ready: true };
                } else if (snap.phase === "question" && !me.isReady) {
                  action = { type: "set_ready", ready: true };
                } else if (snap.phase === "voting" && snap.round.myVote === null) {
                  const others = snap.round.participants.filter((p: any) => p.id !== snap.selfId);
                  if (others.length > 0) action = { type: "vote", targetPlayerId: others[i % others.length].id };
                }
                if (!action) return;
                const key = `${snap.round.id}:${snap.phase}`;
                if (lastActionKey === key) return;
                lastActionKey = key;
                setTimeout(() => {
                  try {
                    parties.applyAction(code, botHash, {
                      expectedPhase: snap.phase,
                      roundId: snap.round.id,
                      action: action as any,
                    });
                  } catch {}
                }, 450 + i * 200);
              });
            }
            return apiResponse({ snapshot: parties.getPartySnapshot(code, hashSessionToken(token)) });
          }

          if (path.startsWith("/api/")) return apiErrorResponse(new PartyError("PARTY_NOT_FOUND", 404, "API route not found."));
          const assetName = basename(path);
          if (production && /^index-[a-z0-9]+\.(?:js|css)$/.test(assetName)) {
            const asset = Bun.file(join(process.cwd(), assetName));
            if (await asset.exists()) return new Response(asset);
          }
          return new Response("Not found", { status: 404 });
        } catch (error) {
          return apiErrorResponse(error);
        }
      },
    });
  } catch (error) {
    parties.stop();
    store.close();
    throw error;
  }

  appOrigin ??= new URL(server.url).origin;
  const maintenanceTimer = setInterval(() => {
    try { parties.maintenance(); }
    catch { console.error("Party maintenance failed"); }
  }, 1000);
  return {
    url: server.url.toString().replace(/\/$/, ""),
    async close() {
      if (stopping) return;
      stopping = true;
      clearInterval(maintenanceTimer);
      parties.stop();
      await server.stop(true);
      store.close();
    },
  };
}

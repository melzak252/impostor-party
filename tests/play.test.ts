import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../server/app";
import { defaultDatabasePath, parseAppEdition } from "../server/config";
import { PartyService, hashSessionToken } from "../server/party";
import { PartyStore } from "../server/store";
import { getBuiltinQuestionPairs, setApprovedSuggestions } from "../server/questions";
import { getPlayQuestionPairs } from "../server/questionsPlay";

type JsonResult = { response: Response; body: Record<string, any> };

async function jsonRequest(
  app: { url: string },
  path: string,
  options: { method?: string; cookie?: string; body?: unknown; token?: string } = {},
): Promise<JsonResult> {
  const method = options.method ?? "GET";
  const response = await fetch(new URL(path, app.url), {
    method,
    headers: {
      ...(method !== "GET" ? { Origin: new URL(app.url).origin } : {}),
      ...(options.cookie ? { Cookie: options.cookie } : {}),
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  return { response, body: await response.json() as Record<string, any> };
}

async function makeSession(app: { url: string }) {
  const { response, body } = await jsonRequest(app, "/api/session", { method: "POST", body: {} });
  expect(response.status).toBe(200);
  return {
    cookie: response.headers.get("set-cookie")!.split(";", 1)[0]!,
    acceptedTermsVersion: body.acceptedTermsVersion,
  };
}

async function acceptTerms(app: { url: string }, cookie: string) {
  return jsonRequest(app, "/api/terms", { method: "POST", cookie, body: { version: "1" } });
}

async function connectPartySocket(app: { url: string }, cookie: string, code: string): Promise<WebSocket> {
  const url = new URL(`/ws?code=${encodeURIComponent(code)}`, app.url);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const { promise, resolve, reject } = Promise.withResolvers<WebSocket>();
  const socket = new (WebSocket as unknown as {
    new (url: string | URL, options: { headers: Record<string, string> }): WebSocket;
  })(url, { headers: { Cookie: cookie, Origin: new URL(app.url).origin } });
  const onMessage = (event: MessageEvent) => {
    if (typeof event.data !== "string") return;
    try {
      if (JSON.parse(event.data).type === "snapshot") resolve(socket);
    } catch { /* Ignore non-JSON WebSocket frames. */ }
  };
  socket.addEventListener("message", onMessage);
  socket.addEventListener("error", () => reject(new Error("Party WebSocket connection failed")), { once: true });
  socket.addEventListener("close", () => reject(new Error("Party WebSocket closed before its initial snapshot")), { once: true });
  return promise;
}

async function closeSocket(socket: WebSocket | undefined): Promise<void> {
  if (!socket || socket.readyState === WebSocket.CLOSED) return;
  const { promise, resolve } = Promise.withResolvers<void>();
  socket.addEventListener("close", () => resolve(), { once: true });
  socket.close();
  await promise;
}

test("Play exposes only its reviewed deck and serves all client-owned direct routes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-play-api-"));
  const app = await createApp({
    port: 0,
    hostname: "127.0.0.1",
    dbPath: join(directory, "play.sqlite"),
    edition: "play",
    privacyContactEmail: "privacy@example.test",
    adminToken: "play-admin-secret",
  });
  try {
    const config = await jsonRequest(app, "/api/app-config");
    expect(config.body).toEqual({ edition: "play", termsVersion: "1", privacyContactEmail: "privacy@example.test" });
    for (const path of ["/practice", "/privacy", "/terms", "/support", "/admin/reports"]) {
      expect((await fetch(new URL(path, app.url))).status).toBe(200);
    }

    const catalog = await jsonRequest(app, "/api/questions");
    expect(catalog.response.status).toBe(200);
    expect(catalog.body.questions.length).toBeGreaterThanOrEqual(40);
    expect(catalog.body.questions.every((question: Record<string, unknown>) =>
      question.language === "en" && question.spicy === false && !String(question.id).startsWith("sug-"),
    )).toBe(true);
    const playTopicIds = ["animals", "movies_tv", "games", "music", "friends", "superpowers", "food_places", "everyday", "pop_life"] as const;
    expect(playTopicIds.every((topic) => getPlayQuestionPairs([topic]).length >= 2)).toBe(true);
    expect((await jsonRequest(app, "/api/tts?lang=en&text=hello")).response.status).toBe(404);
    expect((await jsonRequest(app, "/api/admin/suggestions")).response.status).toBe(403);

    const suggestion = await jsonRequest(app, "/api/suggestions", {
      method: "POST",
      body: { topic: "friends", language: "en", spicy: false, text: "A harmless question for a table" },
    });
    expect(suggestion.response.status).toBe(403);
    expect(suggestion.body.error.code).toBe("PLAY_SUGGESTIONS_DISABLED");

    const friendlyWeb = getBuiltinQuestionPairs(false, "en");
    const spicyWeb = getBuiltinQuestionPairs(true, "en");
    expect(spicyWeb.length).toBeGreaterThan(friendlyWeb.length);
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Play terms gate creation and direct custom, spicy, and non-English settings", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-play-terms-"));
  const app = await createApp({
    port: 0,
    hostname: "127.0.0.1",
    dbPath: join(directory, "play.sqlite"),
    edition: "play",
    adminToken: "play-admin-secret",
    privacyContactEmail: "privacy@example.test",
  });
  try {
    const guest = await makeSession(app);
    expect(guest.acceptedTermsVersion).toBeNull();
    const beforeConsent = await jsonRequest(app, "/api/parties", {
      method: "POST", cookie: guest.cookie, body: { name: "Host", visibility: "private" },
    });
    expect(beforeConsent.response.status).toBe(403);
    expect(beforeConsent.body.error.code).toBe("TERMS_REQUIRED");

    expect((await acceptTerms(app, guest.cookie)).body).toEqual({ ok: true });
    const created = await jsonRequest(app, "/api/parties", {
      method: "POST", cookie: guest.cookie, body: { name: "Host", visibility: "private" },
    });
    expect(created.response.status).toBe(201);
    const snapshot = created.body.snapshot;
    const code = snapshot.code as string;
    expect(snapshot.settings.language).toBe("en");
    expect(snapshot.settings.questionSource).toBe("builtin");
    expect(snapshot.customQuestions).toBeUndefined();

    const refreshed = await jsonRequest(app, "/api/session", { method: "POST", cookie: guest.cookie, body: {} });
    expect(refreshed.body.acceptedTermsVersion).toBe("1");

    const requestAction = (action: unknown) => jsonRequest(app, `/api/parties/${code}/actions`, {
      method: "POST", cookie: guest.cookie,
      body: { expectedPhase: "lobby", roundId: null, action },
    });
    const customSettings = await requestAction({
      type: "set_settings",
      settings: { visibility: "private", questionRevealMode: "auto", questionSource: "custom", language: "en" },
    });
    expect(customSettings.response.status).toBe(403);
    expect(customSettings.body.error.code).toBe("PLAY_CUSTOM_QUESTIONS_DISABLED");

    const spicySettings = await requestAction({
      type: "set_settings",
      settings: { visibility: "private", questionRevealMode: "auto", questionSource: "builtin", spicyMode: true, language: "en" },
    });
    expect(spicySettings.response.status).toBe(403);
    expect(spicySettings.body.error.code).toBe("PLAY_SPICY_DISABLED");

    const foreignLanguage = await requestAction({
      type: "set_settings",
      settings: { visibility: "private", questionRevealMode: "auto", questionSource: "builtin", language: "pl" },
    });
    expect(foreignLanguage.response.status).toBe(403);
    expect(foreignLanguage.body.error.code).toBe("PLAY_LANGUAGE_UNAVAILABLE");

    const customAction = await requestAction({ type: "add_question", normalQuestion: "Who is kind?", impostorQuestion: "Who is nice?" });
    expect(customAction.response.status).toBe(403);
    expect(customAction.body.error.code).toBe("PLAY_CUSTOM_QUESTIONS_DISABLED");
    const inviteSnapshot = await jsonRequest(app, `/api/parties/${code}`, { cookie: guest.cookie });
    expect(inviteSnapshot.body.snapshot.customQuestions).toBeUndefined();
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Play blocks persist, hide blocked hosts, and can be removed without terms", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-play-blocks-"));
  const app = await createApp({
    port: 0,
    hostname: "127.0.0.1",
    dbPath: join(directory, "play.sqlite"),
    edition: "play",
    adminToken: "play-admin-secret",
    privacyContactEmail: "privacy@example.test",
  });
  try {
    const target = await makeSession(app);
    const blocker = await makeSession(app);
    await acceptTerms(app, target.cookie);
    await acceptTerms(app, blocker.cookie);
    const targetParty = await jsonRequest(app, "/api/parties", {
      method: "POST", cookie: target.cookie, body: { name: "Target", visibility: "public" },
    });
    const code = targetParty.body.snapshot.code as string;
    const targetId = targetParty.body.snapshot.selfId as string;
    const joined = await jsonRequest(app, `/api/parties/${code}/join`, {
      method: "POST", cookie: blocker.cookie, body: { name: "Blocker" },
    });
    expect(joined.response.status).toBe(200);

    const blocked = await jsonRequest(app, `/api/parties/${code}/blocks`, {
      method: "POST", cookie: blocker.cookie, body: { playerId: targetId },
    });
    expect(blocked.response.status).toBe(200);
    expect(blocked.body).toEqual({ left: true });
    expect((await jsonRequest(app, "/api/parties", { cookie: blocker.cookie })).body.parties).toEqual([]);

    const listed = await jsonRequest(app, "/api/blocks", { cookie: blocker.cookie });
    expect(listed.response.status).toBe(200);
    expect(listed.body.blocks).toHaveLength(1);
    const block = listed.body.blocks[0] as Record<string, unknown>;
    expect(block.playerName).toBe("Target");
    expect(JSON.stringify(block)).not.toContain("session");

    const targetLeave = await jsonRequest(app, `/api/parties/${code}/actions`, {
      method: "POST",
      cookie: target.cookie,
      body: { expectedPhase: "lobby", roundId: null, action: { type: "leave" } },
    });
    expect(targetLeave.response.status).toBe(200);
    const newParty = await jsonRequest(app, "/api/parties", {
      method: "POST", cookie: blocker.cookie, body: { name: "Blocker", visibility: "private" },
    });
    const deniedJoin = await jsonRequest(app, `/api/parties/${newParty.body.snapshot.code}/join`, {
      method: "POST", cookie: target.cookie, body: { name: "Target" },
    });
    expect(deniedJoin.response.status).toBe(404);
    expect(deniedJoin.body.error.code).toBe("PARTY_NOT_FOUND");

    const unblocked = await jsonRequest(app, `/api/blocks/${block.id}`, { method: "DELETE", cookie: blocker.cookie });
    expect(unblocked.response.status).toBe(200);
    expect(unblocked.body).toEqual({ ok: true });
    const joinedAfterUnblock = await jsonRequest(app, `/api/parties/${newParty.body.snapshot.code}/join`, {
      method: "POST", cookie: target.cookie, body: { name: "Target" },
    });
    expect(joinedAfterUnblock.response.status).toBe(200);
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Play reports use visible server evidence and admin sanctions act on the original room", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-play-reports-"));
  const app = await createApp({
    port: 0,
    hostname: "127.0.0.1",
    dbPath: join(directory, "play.sqlite"),
    edition: "play",
    adminToken: "play-admin-secret",
    privacyContactEmail: "privacy@example.test",
  });
  try {
    const reporter = await makeSession(app);
    const target = await makeSession(app);
    await acceptTerms(app, reporter.cookie);
    await acceptTerms(app, target.cookie);
    const created = await jsonRequest(app, "/api/parties", {
      method: "POST", cookie: reporter.cookie, body: { name: "Reporter", visibility: "private" },
    });
    const code = created.body.snapshot.code as string;
    const targetJoin = await jsonRequest(app, `/api/parties/${code}/join`, {
      method: "POST", cookie: target.cookie, body: { name: "Target" },
    });
    const targetId = targetJoin.body.snapshot.selfId as string;

    const report = await jsonRequest(app, `/api/parties/${code}/reports`, {
      method: "POST", cookie: reporter.cookie, body: { playerId: targetId, kind: "player" },
    });
    expect(report.response.status).toBe(201);
    expect(report.body).toEqual({ ok: true });
    const reports = await jsonRequest(app, "/api/admin/reports?status=pending", { token: "play-admin-secret" });
    expect(reports.response.status).toBe(200);
    expect(reports.body.reports).toHaveLength(1);
    expect(reports.body.reports[0]).toMatchObject({ kind: "player", playerName: "Target", status: "pending" });
    expect(JSON.stringify(reports.body)).not.toContain("sessionHash");

    const reportId = reports.body.reports[0].id as string;
    const resolved = await jsonRequest(app, `/api/admin/reports/${reportId}`, {
      method: "PATCH", token: "play-admin-secret", body: { status: "resolved", action: "ban_player" },
    });
    expect(resolved.response.status).toBe(200);
    expect(resolved.body).toEqual({ ok: true });
    const deniedRejoin = await jsonRequest(app, `/api/parties/${code}/join`, {
      method: "POST", cookie: target.cookie, body: { name: "Target" },
    });
    expect(deniedRejoin.body.error.code).toBe("KICKED");
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Play report answer evidence is unavailable until the answer is projected", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-play-answer-report-"));
  const app = await createApp({
    port: 0,
    hostname: "127.0.0.1",
    dbPath: join(directory, "play.sqlite"),
    edition: "play",
    adminToken: "play-admin-secret",
    privacyContactEmail: "privacy@example.test",
  });
  const sockets: WebSocket[] = [];
  try {
    const guests = await Promise.all([makeSession(app), makeSession(app), makeSession(app)]);
    for (const guest of guests) await acceptTerms(app, guest.cookie);
    const created = await jsonRequest(app, "/api/parties", {
      method: "POST", cookie: guests[0]!.cookie, body: { name: "One", visibility: "private" },
    });
    const code = created.body.snapshot.code as string;
    const ids = [created.body.snapshot.selfId as string];
    for (let index = 1; index < guests.length; index += 1) {
      const joined = await jsonRequest(app, `/api/parties/${code}/join`, {
        method: "POST", cookie: guests[index]!.cookie, body: { name: `Player ${index + 1}` },
      });
      ids.push(joined.body.snapshot.selfId as string);
    }
    for (const guest of guests) sockets.push(await connectPartySocket(app, guest.cookie, code));
    const started = await jsonRequest(app, `/api/parties/${code}/actions`, {
      method: "POST", cookie: guests[0]!.cookie,
      body: { expectedPhase: "lobby", roundId: null, action: { type: "start_round" } },
    });
    expect(started.response.status).toBe(200);
    const roundId = started.body.snapshot.round.id as string;
    const targetIndex = guests[1]!.cookie === guests[0]!.cookie ? 0 : 1;
    const targetId = ids[targetIndex]!;
    const submitted = await jsonRequest(app, `/api/parties/${code}/actions`, {
      method: "POST", cookie: guests[targetIndex]!.cookie,
      body: { expectedPhase: "answering", roundId, action: { type: "submit_answer", answer: "answer not yet visible" } },
    });
    expect(submitted.response.status).toBe(200);
    const hiddenReport = await jsonRequest(app, `/api/parties/${code}/reports`, {
      method: "POST", cookie: guests[0]!.cookie, body: { playerId: targetId, kind: "answer" },
    });
    expect(hiddenReport.response.status).toBe(403);
    expect(hiddenReport.body.error.code).toBe("REPORT_NOT_AVAILABLE");
  } finally {
    for (const socket of sockets) await closeSocket(socket);
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Play production configuration fails closed for missing moderator/contact or shared origin", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-play-config-"));
  try {
    await expect(createApp({
      port: 0,
      hostname: "127.0.0.1",
      dbPath: join(directory, "no-admin.sqlite"),
      edition: "play",
      production: true,
      appOrigin: "https://play.example.test",
      webAppOrigin: "https://web.example.test",
      privacyContactEmail: "privacy@example.test",
    })).rejects.toThrow(/ADMIN_TOKEN/);
    await expect(createApp({
      port: 0,
      hostname: "127.0.0.1",
      dbPath: join(directory, "no-email.sqlite"),
      edition: "play",
      production: true,
      appOrigin: "https://play.example.test",
      webAppOrigin: "https://web.example.test",
      adminToken: "play-admin-secret",
    })).rejects.toThrow(/PRIVACY_CONTACT_EMAIL/);
    await expect(createApp({
      port: 0,
      hostname: "127.0.0.1",
      dbPath: join(directory, "shared-origin.sqlite"),
      edition: "play",
      production: true,
      appOrigin: "https://party.example.test",
      webAppOrigin: "https://party.example.test",
      adminToken: "play-admin-secret",
      privacyContactEmail: "privacy@example.test",
    })).rejects.toThrow(/different origin/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("blank optional privacy contact is omitted on web and invalid contact fails closed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-contact-config-"));
  const app = await createApp({
    port: 0,
    hostname: "127.0.0.1",
    dbPath: join(directory, "web.sqlite"),
    privacyContactEmail: "   ",
  });
  try {
    expect((await jsonRequest(app, "/api/app-config")).body).toEqual({ edition: "web", termsVersion: "1" });
  } finally {
    await app.close();
  }
  try {
    await expect(createApp({
      port: 0,
      hostname: "127.0.0.1",
      dbPath: join(directory, "invalid.sqlite"),
      privacyContactEmail: "not-an-email",
    })).rejects.toThrow(/PRIVACY_CONTACT_EMAIL/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("session deletion expires the cookie, removes web suggestions, and refreshes the live catalog", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-delete-session-"));
  const adminToken = "web-admin-secret";
  const app = await createApp({ port: 0, hostname: "127.0.0.1", dbPath: join(directory, "web.sqlite"), adminToken });
  try {
    const guest = await makeSession(app);
    const suggestionText = "What is the best harmless group activity?";
    const suggestion = await jsonRequest(app, "/api/suggestions", {
      method: "POST", cookie: guest.cookie,
      body: { topic: "friends", language: "en", spicy: false, text: suggestionText },
    });
    expect(suggestion.response.status).toBe(201);
    await jsonRequest(app, `/api/admin/suggestions/${suggestion.body.id}`, {
      method: "PATCH", token: adminToken, body: { status: "approved" },
    });
    expect((await jsonRequest(app, "/api/questions")).body.questions.some((question: Record<string, unknown>) => question.text === suggestionText)).toBe(true);

    const deleted = await jsonRequest(app, "/api/session", { method: "DELETE", cookie: guest.cookie });
    expect(deleted.response.status).toBe(200);
    expect(deleted.body).toEqual({ ok: true });
    expect(deleted.response.headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await jsonRequest(app, "/api/questions")).body.questions.some((question: Record<string, unknown>) => question.text === suggestionText)).toBe(false);
    const suggestions = await jsonRequest(app, "/api/admin/suggestions", { token: adminToken });
    expect(suggestions.body.suggestions).toEqual([]);
  } finally {
    setApprovedSuggestions([]);
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("guest deletion removes current membership and never stores the deleted name in a notice", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-delete-room-"));
  const dbPath = join(directory, "play.sqlite");
  const app = await createApp({
    port: 0,
    hostname: "127.0.0.1",
    dbPath,
    edition: "play",
    adminToken: "play-admin-secret",
    privacyContactEmail: "privacy@example.test",
  });
  try {
    const guest = await makeSession(app);
    await acceptTerms(app, guest.cookie);
    const created = await jsonRequest(app, "/api/parties", {
      method: "POST", cookie: guest.cookie, body: { name: "DeleteMe", visibility: "private" },
    });
    const code = created.body.snapshot.code as string;
    const deleted = await jsonRequest(app, "/api/session", { method: "DELETE", cookie: guest.cookie });
    expect(deleted.response.status).toBe(200);
    const sessionRead = await jsonRequest(app, "/api/session", { method: "POST", cookie: guest.cookie, body: {} });
    expect(sessionRead.body.currentPartyCode).toBeNull();

    const raw = new Database(dbPath);
    const row = raw.query("SELECT state_json FROM parties WHERE code = ?").get(code) as { state_json: string } | null;
    if (row) {
      expect(row.state_json).not.toContain("DeleteMe");
      const state = JSON.parse(row.state_json);
      expect(state.notice?.playerName).not.toBe("DeleteMe");
    }
    raw.close();
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("edition parsing defaults to web, rejects unknown values, and selects separate database files", () => {
  expect(parseAppEdition(undefined)).toBe("web");
  expect(parseAppEdition("play")).toBe("play");
  expect(() => parseAppEdition("Play")).toThrow(/APP_EDITION/);
  expect(defaultDatabasePath("web", "/data")).not.toBe(defaultDatabasePath("play", "/data"));
});

test("session deletion scrubs a voluntarily departed guest from retained results and advances version", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-delete-recap-"));
  const store = new PartyStore(join(directory, "play.sqlite"), "play");
  const service = new PartyService(store, () => 100_000, () => 0, "play");
  try {
    const unrelatedPartyId = randomUUID();
    store.db.query("INSERT INTO parties(id,code,state_json,updated_at) VALUES(?,?,?,?)")
      .run(unrelatedPartyId, "AAAAAA", "not a party document", 100_000);
    expect(() => service.deleteGuestSession("f".repeat(64))).not.toThrow();
    store.db.query("DELETE FROM parties WHERE id = ?").run(unrelatedPartyId);

    const hostSession = service.createSession();
    const formerSession = service.createSession();
    const hostHash = hashSessionToken(hostSession.token);
    const formerHash = hashSessionToken(formerSession.token);
    const created = service.createParty(hostHash, "Host", "private");
    const former = service.joinParty(created.code, formerHash, "Deleted guest");
    const state = store.getPartyByCode(created.code)!;
    const roundId = randomUUID();
    state.phase = "results";
    state.round = {
      id: roundId,
      number: 1,
      participants: [
        { id: created.selfId, name: "Host", colorId: "coral" },
        { id: former.selfId, name: "Deleted guest", colorId: "amber" },
      ],
      normalQuestion: "Which kind thing?",
      impostorQuestion: "Which kind thing?",
      impostorId: former.selfId,
      answers: { [created.selfId]: "Keep this", [former.selfId]: "Erase this" },
      readyPlayerIds: [former.selfId],
      rerollVoterIds: [former.selfId],
      nextRoundVoterIds: [former.selfId],
      votes: { [created.selfId]: former.selfId, [former.selfId]: created.selfId },
      questionRevealAt: null,
      roundPoints: { [created.selfId]: 1, [former.selfId]: 2 },
    };
    store.saveParty(state);

    expect(service.applyAction(created.code, formerHash, {
      expectedPhase: "results",
      roundId,
      action: { type: "leave" },
    })).toEqual({ left: true });
    const beforeDeletion = store.getPartyByCode(created.code)!;
    const versionBeforeDeletion = beforeDeletion.version;
    expect(beforeDeletion.round?.participants.some((participant) => participant.id === former.selfId)).toBe(true);
    expect(store.listParticipationForSession(formerHash)).toHaveLength(1);

    service.deleteGuestSession(formerHash);
    const retained = store.getPartyByCode(created.code)!;
    expect(retained.version).toBe(versionBeforeDeletion + 1);
    expect(retained.round?.participants.some((participant) => participant.id === former.selfId)).toBe(false);
    expect(retained.round?.participants.some((participant) => participant.name === "Deleted guest")).toBe(false);
    expect(retained.round?.participants.some((participant) => participant.name === "Former guest")).toBe(true);
    expect(retained.round?.participants.some((participant) => participant.name === "Host")).toBe(true);
    expect(retained.round?.answers).toEqual({ [created.selfId]: "Keep this" });
    expect(retained.round?.votes).toEqual({});
    expect(retained.round?.roundPoints).toEqual({ [created.selfId]: 1 });
    expect(retained.round?.readyPlayerIds).toEqual([]);
    expect(retained.round?.impostorId).not.toBe(former.selfId);
    expect(store.getSession(formerHash)).toBeNull();
  } finally {
    service.stop();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("store edition marker preserves legacy web data and prevents cross-edition reuse", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-edition-store-"));
  const webPath = join(directory, "web.sqlite");
  try {
    const webStore = new PartyStore(webPath, "web");
    webStore.close();
    expect(() => new PartyStore(webPath, "play")).toThrow(/edition/i);

    const legacyWebPath = join(directory, "legacy-web.sqlite");
    const legacy = new PartyStore(legacyWebPath, "web");
    legacy.close();
    const raw = new Database(legacyWebPath);
    raw.exec("DROP TABLE app_metadata; PRAGMA user_version = 1;");
    raw.close();
    expect(() => new PartyStore(legacyWebPath, "play")).toThrow(/edition/i);
    const reopenedLegacyWeb = new PartyStore(legacyWebPath, "web");
    reopenedLegacyWeb.close();

    const playStore = new PartyStore(join(directory, "play.sqlite"), "play");
    playStore.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

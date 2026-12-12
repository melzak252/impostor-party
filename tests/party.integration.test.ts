import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../server/app";
import { getBuiltinQuestionPairs } from "../server/questions";
import { questionPairSameAngle } from "../server/questionMatching";

type JsonResponse = { response: Response; body: unknown };

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Expected an object response");
  return value as Record<string, unknown>;
}

function field(value: unknown, name: string): unknown {
  return record(value)[name];
}

function stringField(value: unknown, name: string): string {
  const result = field(value, name);
  if (typeof result !== "string") throw new Error(`Expected ${name} to be a string`);
  return result;
}
function numberField(value: unknown, name: string): number {
  const result = field(value, name);
  if (typeof result !== "number") throw new Error(`Expected ${name} to be a number`);
  return result;
}

function arrayField(value: unknown, name: string): unknown[] {
  const result = field(value, name);
  if (!Array.isArray(result)) throw new Error(`Expected ${name} to be an array`);
  return result;
}

function snapshot(response: JsonResponse): Record<string, unknown> {
  return record(field(response.body, "snapshot"));
}

function errorCode(response: JsonResponse): string {
  return stringField(field(response.body, "error"), "code");
}

function playerColors(snapshotValue: unknown): string[] {
  return arrayField(snapshotValue, "players").map((player) => stringField(player, "colorId"));
}

async function jsonRequest(app: { url: string }, path: string, options: { method?: string; cookie?: string; body?: unknown } = {}): Promise<JsonResponse> {
  const response = await fetch(new URL(path, app.url), {
    method: options.method ?? "GET",
    headers: {
      ...(options.method && options.method !== "GET" ? { Origin: app.url } : {}),
      ...(options.cookie ? { Cookie: options.cookie } : {}),
      ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const body: unknown = await response.json();
  return { response, body };
}

async function makeSession(app: { url: string }) {
  const { response, body } = await jsonRequest(app, "/api/session", { method: "POST", body: {} });
  expect(response.status).toBe(200);
  const setCookie = response.headers.get("set-cookie");
  expect(setCookie).toContain("impostor_session=");
  expect(setCookie).toContain("HttpOnly");
  expect(setCookie).toContain("SameSite=Lax");
  expect(setCookie).toContain("Path=/");
  expect(setCookie).toContain("Max-Age=2592000");
  return { cookie: setCookie!.split(";", 1)[0]!, body };
}

async function createParty(app: { url: string }, cookie: string, name: string, visibility: "private" | "public") {
  return jsonRequest(app, "/api/parties", { method: "POST", cookie, body: { name, visibility } });
}
const BunClientWebSocket = WebSocket as unknown as {
  new (url: string | URL, options: { headers: Record<string, string> }): WebSocket;
};

async function connectPartySocket(app: { url: string }, cookie: string, code: string, origin = app.url, forgedPlayerId?: string): Promise<WebSocket> {
  const socketUrl = new URL(`/ws?code=${encodeURIComponent(code)}`, app.url);
  if (forgedPlayerId) socketUrl.searchParams.set("playerId", forgedPlayerId);
  socketUrl.protocol = socketUrl.protocol === "https:" ? "wss:" : "ws:";
  const { promise, resolve, reject } = Promise.withResolvers<WebSocket>();
  // Bun's client-only headers option is a runtime extension to the DOM WebSocket type.
  const socket = new BunClientWebSocket(socketUrl, { headers: { Cookie: cookie, Origin: origin } });
  let settled = false;
  socket.addEventListener("message", (event) => {
    if (typeof event.data !== "string") return;
    let eventType: unknown;
    try {
      eventType = field(JSON.parse(event.data), "type");
    } catch {
      return;
    }
    if (eventType === "removed") {
      socket.close();
      return;
    }
    if (settled || eventType !== "snapshot") return;
    settled = true;
    resolve(socket);
  });
  socket.addEventListener("error", () => {
    if (settled) return;
    settled = true;
    reject(new Error("Party WebSocket connection failed"));
  }, { once: true });
  socket.addEventListener("close", () => {
    if (settled) return;
    settled = true;
    reject(new Error("Party WebSocket closed before its initial snapshot"));
  }, { once: true });
  return promise;
}
async function closePartySocket(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return;
  const { promise, resolve } = Promise.withResolvers<void>();
  socket.addEventListener("close", () => resolve(), { once: true });
  socket.close();
  await promise;
}
function nextPartySnapshot(socket: WebSocket, matches: (snapshot: Record<string, unknown>) => boolean = () => true): Promise<Record<string, unknown>> {
  const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
  const onMessage = (event: MessageEvent) => {
    if (typeof event.data !== "string") return;
    let message: Record<string, unknown>;
    try {
      message = record(JSON.parse(event.data));
    } catch {
      return;
    }
    if (field(message, "type") !== "snapshot") return;
    const current = record(field(message, "snapshot"));
    if (!matches(current)) return;
    socket.removeEventListener("message", onMessage);
    resolve(current);
  };
  socket.addEventListener("message", onMessage);
  return promise;
}

test("a public party is discoverable only while its host has an authenticated socket", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-party-api-"));
  const app = await createApp({ port: 0, hostname: "127.0.0.1", dbPath: join(directory, "party.sqlite") });
  let hostSocket: WebSocket | undefined;
  let observerSocket: WebSocket | undefined;
  try {
    const host = await makeSession(app);
    const created = await createParty(app, host.cookie, "Host", "public");
    expect(created.response.status).toBe(201);
    const code = stringField(snapshot(created), "code");
    const hostId = stringField(snapshot(created), "selfId");

    expect(field((await jsonRequest(app, "/api/parties")).body, "parties")).toEqual([]);
    hostSocket = await connectPartySocket(app, host.cookie, code);

    const observer = await makeSession(app);
    const joined = await jsonRequest(app, `/api/parties/${code}/join`, {
      method: "POST", cookie: observer.cookie, body: { name: "Observer" },
    });
    expect(joined.response.status).toBe(200);
    observerSocket = await connectPartySocket(app, observer.cookie, code);

    const listing = await jsonRequest(app, "/api/parties");
    expect(field(listing.body, "parties")).toEqual([{ code, hostName: "Host", playerCount: 2, maxPlayers: 6 }]);

    const hostDisconnected = nextPartySnapshot(observerSocket, (value) => {
      const player = arrayField(value, "players").find((candidate) => stringField(candidate, "id") === hostId);
      return field(player, "connected") === false;
    });
    await closePartySocket(hostSocket);
    hostSocket = undefined;
    await hostDisconnected;
    expect(field((await jsonRequest(app, "/api/parties")).body, "parties")).toEqual([]);
  } finally {
    if (hostSocket) await closePartySocket(hostSocket);
    if (observerSocket) await closePartySocket(observerSocket);
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});


test("independent cookie sessions create and join parties without leaking private rooms", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-party-api-"));
  const app = await createApp({ port: 0, hostname: "127.0.0.1", dbPath: join(directory, "party.sqlite") });
  try {
    const host = await makeSession(app);
    const guest = await makeSession(app);
    expect(host.cookie).not.toBe(guest.cookie);

    const created = await createParty(app, host.cookie, " Host ", "private");
    expect(created.response.status).toBe(201);
    const hostSnapshot = snapshot(created);
    expect(arrayField(hostSnapshot, "players")).toHaveLength(1);
    expect(stringField(arrayField(hostSnapshot, "players")[0], "name")).toBe("Host");
    expect(playerColors(hostSnapshot)).toEqual(["coral"]);
    expect(field(host.body, "currentPartyCode")).toBeNull();
    const code = stringField(hostSnapshot, "code");

    const listing = await jsonRequest(app, "/api/parties");
    expect(field(listing.body, "parties")).toEqual([]);

    const denied = await jsonRequest(app, `/api/parties/${code}`, { cookie: guest.cookie });
    expect(denied.response.status).toBe(403);
    expect(errorCode(denied)).toBe("NOT_MEMBER");
    const resumedSession = await jsonRequest(app, "/api/session", { method: "POST", cookie: host.cookie, body: {} });
    expect(resumedSession.response.status).toBe(200);
    expect(field(resumedSession.body, "currentPartyCode")).toBe(code);
    const secondParty = await createParty(app, host.cookie, "Host", "public");
    expect(secondParty.response.status).toBe(409);
    expect(errorCode(secondParty)).toBe("ALREADY_IN_PARTY");
    const pastedCode = `${code.slice(0, 3).toLowerCase()}-${code.slice(3).toLowerCase()}`;

    const joined = await jsonRequest(app, `/api/parties/${pastedCode}/join`, {
      method: "POST", cookie: guest.cookie, body: { name: "Guest" },
    });
    expect(joined.response.status).toBe(200);
    expect(arrayField(snapshot(joined), "players")).toHaveLength(2);
    expect(playerColors(snapshot(joined))).toEqual(["coral", "amber"]);
    expect(field(snapshot(joined), "selfId")).not.toBe(field(hostSnapshot, "selfId"));

    const resumed = await jsonRequest(app, `/api/parties/${code}/join`, {
      method: "POST", cookie: guest.cookie, body: { name: "Different name" },
    });
    expect(resumed.response.status).toBe(200);
    const resumedSnapshot = snapshot(resumed);
    expect(arrayField(resumedSnapshot, "players")).toHaveLength(2);
    expect(field(resumedSnapshot, "selfId")).toBe(field(snapshot(joined), "selfId"));
    expect(arrayField(resumedSnapshot, "players").map((player) => stringField(player, "name"))).toEqual(["Host", "Guest"]);

    const current = await jsonRequest(app, `/api/parties/${code}`, { cookie: host.cookie });
    expect(current.response.status).toBe(200);
    expect(JSON.stringify(current.body)).not.toContain("sessionHash");
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("public discovery is minimal and colour conflicts and voluntary leave are atomic", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-party-api-"));
  const app = await createApp({ port: 0, hostname: "127.0.0.1", dbPath: join(directory, "party.sqlite") });
  let hostSocket: WebSocket | undefined;
  try {
    const host = await makeSession(app);
    const guest = await makeSession(app);
    const created = await createParty(app, host.cookie, "Host", "public");
    expect(created.response.status).toBe(201);
    const code = stringField(snapshot(created), "code");

    hostSocket = await connectPartySocket(app, host.cookie, code);
    const joined = await jsonRequest(app, `/api/parties/${code}/join`, {
      method: "POST", cookie: guest.cookie, body: { name: "Guest" },
    });
    expect(joined.response.status).toBe(200);
    expect(hostSocket.readyState).toBe(WebSocket.OPEN);

    const listing = await jsonRequest(app, "/api/parties");
    expect(field(listing.body, "parties")).toEqual([{ code, hostName: "Host", playerCount: 2, maxPlayers: 6 }]);
    expect(JSON.stringify(listing.body)).not.toContain("Guest");

    const colorConflict = await jsonRequest(app, `/api/parties/${code}/actions`, {
      method: "POST", cookie: guest.cookie,
      body: { expectedPhase: "lobby", roundId: null, action: { type: "set_color", colorId: "coral" } },
    });
    expect(colorConflict.response.status).toBe(409);
    expect(errorCode(colorConflict)).toBe("COLOR_TAKEN");
    expect(field(colorConflict.body, "snapshot")).toBeUndefined();

    const stillMember = await jsonRequest(app, `/api/parties/${code}`, { cookie: guest.cookie });
    expect(playerColors(snapshot(stillMember))).toEqual(["coral", "amber"]);

    const left = await jsonRequest(app, `/api/parties/${code}/actions`, {
      method: "POST", cookie: host.cookie,
      body: { expectedPhase: "lobby", roundId: null, action: { type: "leave" } },
    });
    expect(left.response.status).toBe(200);
    expect(left.body).toEqual({ left: true });

    const guestSnapshot = await jsonRequest(app, `/api/parties/${code}`, { cookie: guest.cookie });
    expect(guestSnapshot.response.status).toBe(200);
    expect(field(snapshot(guestSnapshot), "hostId")).toBe(field(snapshot(guestSnapshot), "selfId"));
    const formerHost = await jsonRequest(app, `/api/parties/${code}`, { cookie: host.cookie });
    expect(formerHost.response.status).toBe(403);
    expect(errorCode(formerHost)).toBe("NOT_MEMBER");
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
test("only the host changes lobby settings and a kicked session cannot rejoin", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-party-api-"));
  const app = await createApp({ port: 0, hostname: "127.0.0.1", dbPath: join(directory, "party.sqlite") });
  try {
    const host = await makeSession(app);
    const guest = await makeSession(app);
    const created = await createParty(app, host.cookie, "Host", "private");
    const code = stringField(snapshot(created), "code");
    const joined = await jsonRequest(app, `/api/parties/${code}/join`, {
      method: "POST", cookie: guest.cookie, body: { name: "Guest" },
    });
    const guestId = stringField(arrayField(snapshot(joined), "players")[1], "id");
    const settings = { visibility: "public", questionRevealMode: "auto", questionSource: "mixed", playMode: "same_room" };

    const deniedSettings = await jsonRequest(app, `/api/parties/${code}/actions`, {
      method: "POST", cookie: guest.cookie,
      body: { expectedPhase: "lobby", roundId: null, action: { type: "set_settings", settings } },
    });
    expect(deniedSettings.response.status).toBe(403);
    expect(errorCode(deniedSettings)).toBe("FORBIDDEN");

    const changedSettings = await jsonRequest(app, `/api/parties/${code}/actions`, {
      method: "POST", cookie: host.cookie,
      body: { expectedPhase: "lobby", roundId: null, action: { type: "set_settings", settings } },
    });
    expect(changedSettings.response.status).toBe(200);
    expect(field(snapshot(changedSettings), "settings")).toEqual(settings);
    const unchangedSettings = await jsonRequest(app, `/api/parties/${code}/actions`, {
      method: "POST", cookie: host.cookie,
      body: { expectedPhase: "lobby", roundId: null, action: { type: "set_settings", settings } },
    });
    expect(unchangedSettings.response.status).toBe(200);
    expect(field(snapshot(unchangedSettings), "version")).toBe(field(snapshot(changedSettings), "version"));

    const kicked = await jsonRequest(app, `/api/parties/${code}/actions`, {
      method: "POST", cookie: host.cookie,
      body: { expectedPhase: "lobby", roundId: null, action: { type: "kick", playerId: guestId } },
    });
    expect(kicked.response.status).toBe(200);
    expect(arrayField(snapshot(kicked), "players")).toHaveLength(1);

    const rejoin = await jsonRequest(app, `/api/parties/${code}/join`, {
      method: "POST", cookie: guest.cookie, body: { name: "Guest" },
    });
    expect(rejoin.response.status).toBe(403);
    expect(errorCode(rejoin)).toBe("KICKED");
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});


test("mutation routes require the matching Origin and reject malformed or oversized bodies", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-party-api-"));
  const app = await createApp({ port: 0, hostname: "127.0.0.1", dbPath: join(directory, "party.sqlite") });
  try {
    const noOrigin = await fetch(new URL("/api/session", app.url), {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    });
    expect(noOrigin.status).toBe(403);
    expect(errorCode({ response: noOrigin, body: await noOrigin.json() })).toBe("FORBIDDEN");

    const wrongOrigin = await fetch(new URL("/api/session", app.url), {
      method: "POST", headers: { Origin: "https://elsewhere.invalid", "Content-Type": "application/json" }, body: "{}",
    });
    expect(wrongOrigin.status).toBe(403);

    const badJson = await fetch(new URL("/api/session", app.url), {
      method: "POST", headers: { Origin: app.url, "Content-Type": "application/json" }, body: "{",
    });
    expect(badJson.status).toBe(400);
    expect(errorCode({ response: badJson, body: await badJson.json() })).toBe("VALIDATION_ERROR");

    const tooLarge = await fetch(new URL("/api/session", app.url), {
      method: "POST", headers: { Origin: app.url, "Content-Type": "application/json" }, body: JSON.stringify({ padding: "x".repeat(16_385) }),
    });
    expect(tooLarge.status).toBe(400);
    expect(errorCode({ response: tooLarge, body: await tooLarge.json() })).toBe("VALIDATION_ERROR");
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
test("a restarted app recovers the same session and reserved party seat", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-party-recovery-"));
  const dbPath = join(directory, "party.sqlite");
  let app = await createApp({ port: 0, hostname: "127.0.0.1", dbPath });
  try {
    const { cookie } = await makeSession(app);
    const created = await createParty(app, cookie, "Recoverable host", "private");
    expect(created.response.status).toBe(201);
    const before = snapshot(created);
    const code = stringField(before, "code");
    const playerId = stringField(before, "selfId");
    const oldVersion = numberField(before, "version");

    await app.close();
    app = await createApp({ port: 0, hostname: "127.0.0.1", dbPath });
    const resumedSession = await jsonRequest(app, "/api/session", { method: "POST", cookie, body: {} });
    expect(resumedSession.response.status).toBe(200);
    expect(field(resumedSession.body, "currentPartyCode")).toBe(code);

    const resumedParty = await jsonRequest(app, `/api/parties/${code}`, { cookie });
    expect(resumedParty.response.status).toBe(200);
    const after = snapshot(resumedParty);
    expect(field(after, "selfId")).toBe(playerId);
    expect(numberField(after, "version")).toBeGreaterThan(oldVersion);
    expect(field(arrayField(after, "players")[0], "connected")).toBe(false);
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("concurrent colour claims leave one unique owner", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-party-colour-race-"));
  const app = await createApp({ port: 0, hostname: "127.0.0.1", dbPath: join(directory, "party.sqlite") });
  try {
    const host = await makeSession(app);
    const guest = await makeSession(app);
    const created = await createParty(app, host.cookie, "Host", "private");
    const code = stringField(snapshot(created), "code");
    const joined = await jsonRequest(app, `/api/parties/${code}/join`, {
      method: "POST", cookie: guest.cookie, body: { name: "Guest" },
    });
    expect(joined.response.status).toBe(200);

    const claims = await Promise.all([
      jsonRequest(app, `/api/parties/${code}/actions`, {
        method: "POST", cookie: host.cookie,
        body: { expectedPhase: "lobby", roundId: null, action: { type: "set_color", colorId: "violet" } },
      }),
      jsonRequest(app, `/api/parties/${code}/actions`, {
        method: "POST", cookie: guest.cookie,
        body: { expectedPhase: "lobby", roundId: null, action: { type: "set_color", colorId: "violet" } },
      }),
    ]);
    expect(claims.map(({ response }) => response.status).sort()).toEqual([200, 409]);
    expect(claims.filter(({ response }) => response.status === 409).map(errorCode)).toEqual(["COLOR_TAKEN"]);
    const latest = await jsonRequest(app, `/api/parties/${code}`, { cookie: guest.cookie });
    const colors = playerColors(snapshot(latest));
    expect(new Set(colors).size).toBe(2);
    expect(colors.filter((color) => color === "violet")).toHaveLength(1);
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("concurrent sixth-seat contenders serialize and same-session rejoin preserves identity", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-party-seat-race-"));
  const app = await createApp({ port: 0, hostname: "127.0.0.1", dbPath: join(directory, "party.sqlite") });
  try {
    const host = await makeSession(app);
    const created = await createParty(app, host.cookie, "Host", "private");
    const code = stringField(snapshot(created), "code");
    const seatedGuests = await Promise.all(Array.from({ length: 4 }, () => makeSession(app)));
    for (const guest of seatedGuests) {
      const joined = await jsonRequest(app, `/api/parties/${code}/join`, {
        method: "POST", cookie: guest.cookie, body: { name: "Guest" },
      });
      expect(joined.response.status).toBe(200);
    }
    const contenders = await Promise.all([makeSession(app), makeSession(app)]);
    const claims = await Promise.all(contenders.map(({ cookie }) => jsonRequest(app, `/api/parties/${code}/join`, {
      method: "POST", cookie, body: { name: "Final seat" },
    })));
    expect(claims.map(({ response }) => response.status).sort()).toEqual([200, 409]);
    expect(claims.filter(({ response }) => response.status === 409).map(errorCode)).toEqual(["PARTY_FULL"]);
    const winnerIndex = claims.findIndex(({ response }) => response.status === 200);
    const winner = snapshot(claims[winnerIndex]!);
    const winnerId = stringField(winner, "selfId");
    const rejoined = await jsonRequest(app, `/api/parties/${code}/join`, {
      method: "POST", cookie: contenders[winnerIndex]!.cookie, body: { name: "Ignored rename" },
    });
    expect(rejoined.response.status).toBe(200);
    expect(stringField(snapshot(rejoined), "selfId")).toBe(winnerId);
    expect(arrayField(snapshot(rejoined), "players")).toHaveLength(6);
    expect(new Set(playerColors(snapshot(rejoined))).size).toBe(6);

    const seventh = await makeSession(app);
    const rejected = await jsonRequest(app, `/api/parties/${code}/join`, {
      method: "POST", cookie: seventh.cookie, body: { name: "Seventh" },
    });
    expect(rejected.response.status).toBe(409);
    expect(errorCode(rejected)).toBe("PARTY_FULL");
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("multiple tabs preserve presence and offline hosts transfer after grace", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-party-presence-"));
  let now = 1_700_000_000_000;
  const app = await createApp({ port: 0, hostname: "127.0.0.1", dbPath: join(directory, "party.sqlite"), now: () => now });
  let guestSocket: WebSocket | undefined;
  try {
    const host = await makeSession(app);
    const guest = await makeSession(app);
    const created = await createParty(app, host.cookie, "Host", "public");
    const code = stringField(snapshot(created), "code");
    const hostId = stringField(snapshot(created), "selfId");
    const joined = await jsonRequest(app, `/api/parties/${code}/join`, {
      method: "POST", cookie: guest.cookie, body: { name: "Guest" },
    });
    const guestId = stringField(snapshot(joined), "selfId");

    const hostTabOne = await connectPartySocket(app, host.cookie, code);
    const hostTabTwo = await connectPartySocket(app, host.cookie, code);
    guestSocket = await connectPartySocket(app, guest.cookie, code);
    await closePartySocket(hostTabOne);
    const whileSecondTabOpen = await jsonRequest(app, `/api/parties/${code}`, { cookie: host.cookie });
    const hostAfterOneClose = arrayField(snapshot(whileSecondTabOpen), "players").find((player) => stringField(player, "id") === hostId);
    expect(field(hostAfterOneClose, "connected")).toBe(true);

    const hostOfflineNotice = nextPartySnapshot(guestSocket!, (value) => {
      const player = arrayField(value, "players").find((candidate) => stringField(candidate, "id") === hostId);
      return field(player, "connected") === false;
    });
    await closePartySocket(hostTabTwo);
    await hostOfflineNotice;
    const offline = await jsonRequest(app, `/api/parties/${code}`, { cookie: host.cookie });
    const hostOffline = arrayField(snapshot(offline), "players").find((player) => stringField(player, "id") === hostId);
    expect(field(hostOffline, "connected")).toBe(false);

    now += 59_999;
    const resumed = await jsonRequest(app, "/api/session", { method: "POST", cookie: host.cookie, body: {} });
    expect(field(resumed.body, "currentPartyCode")).toBe(code);
    const sameSeat = await jsonRequest(app, `/api/parties/${code}/join`, {
      method: "POST", cookie: host.cookie, body: { name: "Renamed host" },
    });
    expect(stringField(snapshot(sameSeat), "selfId")).toBe(hostId);
    expect(arrayField(snapshot(sameSeat), "players").map((player) => stringField(player, "name"))).toEqual(["Host", "Guest"]);
    const reconnectedTab = await connectPartySocket(app, host.cookie, code);
    await closePartySocket(reconnectedTab);
    const offlineAgain = await jsonRequest(app, `/api/parties/${code}`, { cookie: host.cookie });
    const confirmedOffline = arrayField(snapshot(offlineAgain), "players").find((player) => stringField(player, "id") === hostId);
    expect(field(confirmedOffline, "connected")).toBe(false);

    now += 60_001;
    const publicListing = await jsonRequest(app, "/api/parties");
    const guestSnapshot = await jsonRequest(app, `/api/parties/${code}`, { cookie: guest.cookie });
    expect(field(publicListing.body, "parties")).toEqual([{ code, hostName: "Guest", playerCount: 1, maxPlayers: 6 }]);
    expect(stringField(snapshot(guestSnapshot), "hostId")).toBe(guestId);
    const expiredHost = await jsonRequest(app, `/api/parties/${code}`, { cookie: host.cookie });
    expect(expiredHost.response.status).toBe(403);
    expect(errorCode(expiredHost)).toBe("NOT_MEMBER");
  } finally {
    if (guestSocket) await closePartySocket(guestSocket);
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
test("WebSocket authorization requires matching origin and cookie membership, not supplied player ids", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-party-socket-auth-"));
  const app = await createApp({ port: 0, hostname: "127.0.0.1", dbPath: join(directory, "party.sqlite") });
  try {
    const host = await makeSession(app);
    const guest = await makeSession(app);
    const created = await createParty(app, host.cookie, "Host", "public");
    const code = stringField(snapshot(created), "code");
    const hostId = stringField(snapshot(created), "selfId");

    await expect(connectPartySocket(app, host.cookie, code, "https://attacker.invalid")).rejects.toThrow("Party WebSocket connection failed");
    await expect(connectPartySocket(app, guest.cookie, code)).rejects.toThrow("Party WebSocket connection failed");
    await expect(connectPartySocket(app, guest.cookie, code, app.url, hostId)).rejects.toThrow("Party WebSocket connection failed");
    expect(field((await jsonRequest(app, "/api/parties")).body, "parties")).toEqual([]);
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Polish rounds use native and shared prompts, including a guest-triggered reroll", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-party-shared-prompts-"));
  const draws: number[] = [];
  let now = 1_700_000_000_000;
  const app = await createApp({
    port: 0,
    hostname: "127.0.0.1",
    dbPath: join(directory, "party.sqlite"),
    now: () => now,
    randomInt: () => draws.shift() ?? 0,
  });
  const sockets: WebSocket[] = [];
  try {
    const host = await makeSession(app);
    const guests = await Promise.all([makeSession(app), makeSession(app)]);
    const created = await createParty(app, host.cookie, "Host", "private");
    const code = stringField(snapshot(created), "code");
    const path = `/api/parties/${code}`;
    for (const [index, guest] of guests.entries()) {
      const joined = await jsonRequest(app, `${path}/join`, {
        method: "POST",
        cookie: guest.cookie,
        body: { name: `Guest ${index + 1}` },
      });
      expect(joined.response.status).toBe(200);
    }
    for (const { cookie } of [host, ...guests]) {
      sockets.push(await connectPartySocket(app, cookie, code));
    }

    const action = (cookie: string, roundId: string | null, action: unknown) =>
      jsonRequest(app, `${path}/actions`, {
        method: "POST",
        cookie,
        body: { expectedPhase: roundId ? "answering" : "lobby", roundId, action },
      });
    const configured = await action(host.cookie, null, {
      type: "set_settings",
      settings: {
        visibility: "private",
        questionRevealMode: "auto",
        questionSource: "builtin",
        language: "pl",
        enabledTopics: ["food_places"],
      },
    });
    expect(configured.response.status).toBe(200);

    const deck = getBuiltinQuestionPairs(false, "pl", ["food_places"]);
    function choosePair(pairId: string, completedRounds: number) {
      const candidates = completedRounds ? deck.filter((pair) => pair.id.startsWith("mix:places:")) : deck;
      const pair = candidates.find((candidate) => candidate.id === pairId)!;
      const prompts = [...new Set(candidates.map((candidate) => candidate.normalQuestion))];
      const alternatives = candidates.filter((candidate) => candidate.normalQuestion === pair.normalQuestion);
      const sameAngleAlternatives = alternatives.filter((candidate) => questionPairSameAngle(candidate) === true);
      const differentAngleAlternatives = alternatives.filter((candidate) => questionPairSameAngle(candidate) === false);
      const sameAngle = questionPairSameAngle(pair);
      const angleAlternatives = sameAngle === undefined
        ? alternatives
        : sameAngle ? sameAngleAlternatives : differentAngleAlternatives;
      const position = angleAlternatives.indexOf(pair);
      const angleDraw = sameAngleAlternatives.length > 0 && differentAngleAlternatives.length > 0
        ? sameAngle ? 0 : 1
        : 0;
      const rotation = (completedRounds + (now >>> 0)) % angleAlternatives.length;
      now += (position + angleAlternatives.length - rotation) % angleAlternatives.length;
      draws.push(prompts.indexOf(pair.normalQuestion), angleDraw, 0);
    }

    choosePair("mix:foods:pl-food-02:topic-foods-ingredient-breakfast", 0);
    const started = await action(host.cookie, null, { type: "start_round" });
    const first = field(snapshot(started), "round");
    expect(field(first, "privateQuestion")).toBe("Jaki składnik zepsułby jajecznicę?");
    const firstId = stringField(first, "id");
    const guest = guests[1]!;
    const firstGuestView = snapshot(await jsonRequest(app, path, { cookie: guest.cookie }));
    expect(field(field(firstGuestView, "round"), "privateQuestion")).toBe("Jaki składnik dodasz do farszu na pierogi?");

    const firstVote = await action(guests[0]!.cookie, firstId, { type: "vote_reroll" });
    expect(field(field(snapshot(firstVote), "round"), "id")).toBe(firstId);
    choosePair("mix:places:pl-places-01:topic-places-city-lost", 1);
    const rerolled = snapshot(await action(guest.cookie, firstId, { type: "vote_reroll" }));
    const replacement = field(rerolled, "round");
    expect(field(replacement, "id")).not.toBe(firstId);
    expect(field(rerolled, "selfId")).toBe(field(firstGuestView, "selfId"));
    expect(field(replacement, "privateQuestion")).toBe("Najlepsze polskie miasto na spontaniczny weekend ze znajomymi?");
    const hostView = snapshot(await jsonRequest(app, path, { cookie: host.cookie }));
    expect(field(field(hostView, "round"), "privateQuestion")).toBe("W którym mieście za żadne skarby nie chcesz się zgubić?");
  } finally {
    for (const socket of sockets) await closePartySocket(socket);
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("the automatic question reveal is exact, stale actions return a safe snapshot, and voting still has a ready gate", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-party-auto-reveal-"));
  let now = 1_700_000_000_000;
  const app = await createApp({
    port: 0,
    hostname: "127.0.0.1",
    dbPath: join(directory, "party.sqlite"),
    now: () => now,
    randomInt: () => 0,
  });
  const sockets: WebSocket[] = [];
  try {
    const host = await makeSession(app);
    const guests = await Promise.all([makeSession(app), makeSession(app)]);
    const created = await createParty(app, host.cookie, "Host", "private");
    const code = stringField(snapshot(created), "code");
    for (const [index, guest] of guests.entries()) {
      const joined = await jsonRequest(app, `/api/parties/${code}/join`, {
        method: "POST",
        cookie: guest.cookie,
        body: { name: `Guest ${index + 1}` },
      });
      expect(joined.response.status).toBe(200);
    }
    for (const cookie of [host.cookie, ...guests.map((guest) => guest.cookie)]) {
      sockets.push(await connectPartySocket(app, cookie, code));
    }

    const postAction = (cookie: string, expectedPhase: string, roundId: string | null, action: unknown) =>
      jsonRequest(app, `/api/parties/${code}/actions`, {
        method: "POST",
        cookie,
        body: { expectedPhase, roundId, action },
      });
    const settings = await postAction(host.cookie, "lobby", null, {
      type: "set_settings",
      settings: { visibility: "private", questionRevealMode: "auto", questionSource: "builtin" },
    });
    expect(settings.response.status).toBe(200);
    const deniedStart = await postAction(guests[0]!.cookie, "lobby", null, { type: "start_round" });
    expect(deniedStart.response.status).toBe(403);
    expect(errorCode(deniedStart)).toBe("FORBIDDEN");
    const started = await postAction(host.cookie, "lobby", null, { type: "start_round" });
    expect(started.response.status).toBe(200);
    const roundId = stringField(field(snapshot(started), "round"), "id");
    const cookies = [host.cookie, ...guests.map((guest) => guest.cookie)];

    for (const [index, cookie] of cookies.entries()) {
      const submitted = await postAction(cookie, "answering", roundId, {
        type: "submit_answer",
        answer: `answer ${index + 1}`,
      });
      expect(submitted.response.status).toBe(200);
    }
    const answerOnly = await jsonRequest(app, `/api/parties/${code}`, { cookie: host.cookie });
    const answerRound = record(field(snapshot(answerOnly), "round"));
    expect(field(snapshot(answerOnly), "phase")).toBe("answers");
    expect(answerRound).toHaveProperty("answers");
    expect(answerRound).not.toHaveProperty("normalQuestion");
    expect(answerRound).not.toHaveProperty("impostorId");
    const revealAt = numberField(answerRound, "questionRevealAt");

    now = revealAt - 1;
    const early = await jsonRequest(app, `/api/parties/${code}`, { cookie: host.cookie });
    expect(field(snapshot(early), "phase")).toBe("answers");
    expect(field(snapshot(early), "round")).not.toHaveProperty("normalQuestion");

    now = revealAt;
    const exact = await jsonRequest(app, `/api/parties/${code}`, { cookie: host.cookie });
    expect(field(snapshot(exact), "phase")).toBe("voting");
    expect(field(snapshot(exact), "round")).toHaveProperty("normalQuestion");
    const stale = await postAction(host.cookie, "answers", roundId, { type: "set_ready", ready: true });
    expect(stale.response.status).toBe(409);
    expect(errorCode(stale)).toBe("STALE_ACTION");
    expect(field(stale.body, "snapshot")).toHaveProperty("phase", "voting");

    const voting = await jsonRequest(app, `/api/parties/${code}`, { cookie: host.cookie });
    expect(field(snapshot(voting), "phase")).toBe("voting");
    const playerIds = arrayField(snapshot(voting), "players").map((player) => stringField(player, "id"));
    const impostorVote = await postAction(cookies[0]!, "voting", roundId, {
      type: "vote",
      targetPlayerId: playerIds[1]!,
    });
    expect(impostorVote.response.status).toBe(403);
    const lockingSnapshots = sockets.map((socket) => nextPartySnapshot(socket, (current) =>
      field(current, "phase") === "voting" && typeof field(field(current, "round"), "voteDeadlineAt") === "number",
    ));
    for (const [index, cookie] of cookies.slice(1).entries()) {
      const vote = await postAction(cookie, "voting", roundId, {
        type: "vote",
        targetPlayerId: playerIds[(index + 2) % playerIds.length]!,
      });
      expect(vote.response.status).toBe(200);
    }
    const locked = await Promise.all(lockingSnapshots);
    const voteDeadlineAt = now + 5_000;
    for (const current of locked) {
      expect(field(current, "round")).toMatchObject({ voteDeadlineAt, voteTimeRemainingMs: 5_000 });
    }

    now = voteDeadlineAt - 1;
    const beforeLock = snapshot(await jsonRequest(app, `/api/parties/${code}`, { cookie: host.cookie }));
    expect(field(beforeLock, "phase")).toBe("voting");
    expect(field(beforeLock, "round")).toMatchObject({ voteTimeRemainingMs: 1 });
    expect(field(beforeLock, "round")).not.toHaveProperty("roundPoints");

    const resultSnapshots = sockets.map((socket) => nextPartySnapshot(socket, (current) => field(current, "phase") === "results"));
    now = voteDeadlineAt;
    const results = await Promise.all(resultSnapshots);
    for (const [index, current] of results.entries()) {
      expect(field(current, "selfId")).toBe(playerIds[index]);
      expect(field(current, "round")).toMatchObject({ id: roundId, voteDeadlineAt: null, impostorId: playerIds[0] });
      expect(Object.keys(record(field(field(current, "round"), "votes")))).toHaveLength(2);
    }
    const nextVote = await postAction(guests[1]!.cookie, "results", roundId, { type: "next_round" });
    expect(nextVote.response.status).toBe(200);
    const votedRound = record(field(snapshot(nextVote), "round"));
    expect(field(votedRound, "nextRoundVotes")).toBe(1);
    expect(field(votedRound, "nextRoundThreshold")).toBe(2);
    expect(field(votedRound, "myNextRoundVote")).toBe(true);
    const leaveAfterResults = await postAction(guests[0]!.cookie, "voting", roundId, { type: "leave" });
    expect(leaveAfterResults.body).toEqual({ left: true });
    const retainedResults = await jsonRequest(app, `/api/parties/${code}`, { cookie: host.cookie });
    const retained = record(field(snapshot(retainedResults), "round"));
    expect(field(snapshot(retainedResults), "phase")).toBe("results");
    expect(arrayField(retained, "participants")).toHaveLength(3);
    expect(arrayField(retained, "participants").map((participant) => stringField(participant, "name"))).toEqual([
      "Host", "Guest 1", "Guest 2",
    ]);
    expect(Object.keys(record(field(retained, "answers")))).toHaveLength(3);
    expect(field(retained, "nextRoundVotes")).toBe(0);
    expect(field(retained, "nextRoundThreshold")).toBe(2);
    expect(field(retained, "myNextRoundVote")).toBe(false);
    expect(Object.keys(record(field(retained, "votes")))).toHaveLength(2);
  } finally {
    for (const socket of sockets) await closePartySocket(socket);
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test.each(["online", "same_room"] as const)("an overdue persisted %s reveal advances during app restart", async (playMode) => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-party-deadline-recovery-"));
  const dbPath = join(directory, "party.sqlite");
  let now = 1_700_000_000_000;
  let app = await createApp({
    port: 0,
    hostname: "127.0.0.1",
    dbPath,
    now: () => now,
    randomInt: () => 0,
  });
  const sockets: WebSocket[] = [];
  try {
    const host = await makeSession(app);
    const guests = await Promise.all([makeSession(app), makeSession(app)]);
    const created = await createParty(app, host.cookie, "Host", "private");
    const code = stringField(snapshot(created), "code");
    for (const [index, guest] of guests.entries()) {
      const joined = await jsonRequest(app, `/api/parties/${code}/join`, {
        method: "POST",
        cookie: guest.cookie,
        body: { name: `Guest ${index + 1}` },
      });
      expect(joined.response.status).toBe(200);
    }
    for (const cookie of [host.cookie, ...guests.map((guest) => guest.cookie)]) {
      sockets.push(await connectPartySocket(app, cookie, code));
    }
    const postAction = (cookie: string, expectedPhase: string, roundId: string | null, action: unknown) =>
      jsonRequest(app, `/api/parties/${code}/actions`, {
        method: "POST",
        cookie,
        body: { expectedPhase, roundId, action },
      });
    await postAction(host.cookie, "lobby", null, {
      type: "set_settings",
      settings: { visibility: "private", questionRevealMode: "auto", questionSource: "builtin", playMode },
    });
    const started = await postAction(host.cookie, "lobby", null, { type: "start_round" });
    const startedRound = field(snapshot(started), "round");
    const roundId = stringField(startedRound, "id");
    const impostorQuestion = stringField(startedRound, "privateQuestion");
    const cookies = [host.cookie, ...guests.map((guest) => guest.cookie)];
    for (const cookie of cookies) await postAction(cookie, "answering", roundId, { type: "submit_answer", answer: "saved" });
    if (playMode === "same_room") {
      for (const cookie of cookies) {
        const flipped = await postAction(cookie, "answers", roundId, { type: "set_ready", ready: true });
        expect(field(snapshot(flipped), "phase")).toBe("answers");
      }
    }
    const answers = await jsonRequest(app, `/api/parties/${code}`, { cookie: host.cookie });
    const answersRound = record(field(snapshot(answers), "round"));
    const revealAt = numberField(answersRound, "questionRevealAt");

    await app.close();
    now = revealAt;
    app = await createApp({
      port: 0,
      hostname: "127.0.0.1",
      dbPath,
      now: () => now,
      randomInt: () => 0,
    });

    const recovered = await jsonRequest(app, `/api/parties/${code}`, { cookie: host.cookie });
    const recoveredSnapshot = snapshot(recovered);
    expect(field(recoveredSnapshot, "phase")).toBe(playMode === "same_room" ? "question" : "voting");
    const recoveredRound = record(field(recoveredSnapshot, "round"));
    expect(stringField(recoveredRound, "id")).toBe(roundId);
    expect(stringField(recoveredRound, "privateQuestion")).toBe(impostorQuestion);
    expect(recoveredRound).toHaveProperty("normalQuestion");
    expect(field(recoveredRound, "questionRevealAt")).toBeNull();
    if (playMode === "same_room") {
      expect(recoveredRound).not.toHaveProperty("answers");
      expect(arrayField(recoveredSnapshot, "players").every((player) => field(player, "isReady") === false)).toBe(true);
    } else {
      expect(Object.values(record(field(recoveredRound, "answers")))).toEqual(["saved", "saved", "saved"]);
    }
    expect(arrayField(recoveredSnapshot, "players").every((player) => field(player, "connected") === false)).toBe(true);
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an expired member cancels the active round before its simultaneous reveal deadline", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-party-expiry-order-"));
  let now = 1_700_000_000_000;
  const app = await createApp({
    port: 0,
    hostname: "127.0.0.1",
    dbPath: join(directory, "party.sqlite"),
    now: () => now,
    randomInt: () => 0,
  });
  const sockets: WebSocket[] = [];
  try {
    const host = await makeSession(app);
    const guests = await Promise.all([makeSession(app), makeSession(app)]);
    const created = await createParty(app, host.cookie, "Host", "private");
    const code = stringField(snapshot(created), "code");
    for (const [index, guest] of guests.entries()) {
      await jsonRequest(app, `/api/parties/${code}/join`, {
        method: "POST",
        cookie: guest.cookie,
        body: { name: `Guest ${index + 1}` },
      });
    }
    const cookies = [host.cookie, ...guests.map((guest) => guest.cookie)];
    for (const cookie of cookies) sockets.push(await connectPartySocket(app, cookie, code));
    const postAction = (cookie: string, expectedPhase: string, roundId: string | null, action: unknown) =>
      jsonRequest(app, `/api/parties/${code}/actions`, {
        method: "POST",
        cookie,
        body: { expectedPhase, roundId, action },
      });
    await postAction(host.cookie, "lobby", null, {
      type: "set_settings",
      settings: { visibility: "private", questionRevealMode: "auto", questionSource: "builtin" },
    });
    const started = await postAction(host.cookie, "lobby", null, { type: "start_round" });
    const roundId = stringField(field(snapshot(started), "round"), "id");
    for (const cookie of cookies) await postAction(cookie, "answering", roundId, { type: "submit_answer", answer: "saved" });
    const answers = await jsonRequest(app, `/api/parties/${code}`, { cookie: host.cookie });
    const revealAt = numberField(record(field(snapshot(answers), "round")), "questionRevealAt");

    const disconnectedUpdate = nextPartySnapshot(sockets[0]!, (value) =>
      arrayField(value, "players").map((player) => field(player, "connected")).join(",") === "true,true,false");
    await closePartySocket(sockets[2]!);
    await disconnectedUpdate;
    const disconnected = await jsonRequest(app, `/api/parties/${code}`, { cookie: host.cookie });
    expect(arrayField(snapshot(disconnected), "players").map((player) => field(player, "connected"))).toEqual([true, true, false]);
    now = revealAt + 60_000;
    const expired = await jsonRequest(app, `/api/parties/${code}`, { cookie: host.cookie });
    const expiredSnapshot = snapshot(expired);
    expect(field(expiredSnapshot, "phase")).toBe("lobby");
    expect(field(expiredSnapshot, "round")).toBeNull();
    expect(field(expiredSnapshot, "notice")).toEqual({ type: "round_cancelled", playerName: "Guest 2" });
    expect(arrayField(expiredSnapshot, "players")).toHaveLength(2);
  } finally {
    for (const socket of sockets) await closePartySocket(socket);
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
test("same-room WebSocket views and Play reports expose only answers visible after personal entry", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-party-same-room-"));
  let now = 1_700_000_000_000;
  const app = await createApp({
    port: 0,
    hostname: "127.0.0.1",
    dbPath: join(directory, "party.sqlite"),
    now: () => now,
    randomInt: () => 0,
    edition: "play",
    adminToken: "play-admin-secret",
    privacyContactEmail: "privacy@example.test",
  });
  const sockets: WebSocket[] = [];
  try {
    const host = await makeSession(app);
    const guests = await Promise.all([makeSession(app), makeSession(app)]);
    const cookies = [host.cookie, ...guests.map((guest) => guest.cookie)];
    for (const cookie of cookies) {
      const accepted = await jsonRequest(app, "/api/terms", { method: "POST", cookie, body: { version: "1" } });
      expect(accepted.response.status).toBe(200);
    }
    const created = await createParty(app, host.cookie, "Host", "private");
    const code = stringField(snapshot(created), "code");
    const path = `/api/parties/${code}`;
    for (const [index, guest] of guests.entries()) {
      const joined = await jsonRequest(app, `${path}/join`, {
        method: "POST",
        cookie: guest.cookie,
        body: { name: `Guest ${index + 1}` },
      });
      expect(joined.response.status).toBe(200);
    }

    for (const cookie of cookies) sockets.push(await connectPartySocket(app, cookie, code));
    const postAction = (cookie: string, expectedPhase: string, roundId: string | null, action: unknown) =>
      jsonRequest(app, `${path}/actions`, {
        method: "POST",
        cookie,
        body: { expectedPhase, roundId, action },
      });
    const reportAnswer = (cookie: string, playerId: string) =>
      jsonRequest(app, `${path}/reports`, {
        method: "POST",
        cookie,
        body: { kind: "answer", playerId },
      });

    const settings = {
      visibility: "private",
      questionRevealMode: "auto",
      questionSource: "builtin",
      playMode: "same_room",
      answerTimeSeconds: 30,
    };
    const settingsUpdates = sockets.map((socket) => nextPartySnapshot(socket, (value) =>
      field(record(field(value, "settings")), "playMode") === "same_room"));
    const configured = await postAction(host.cookie, "lobby", null, { type: "set_settings", settings });
    expect(configured.response.status).toBe(200);
    const settingsVersion = numberField(snapshot(configured), "version");
    const settingsViews = await Promise.all(settingsUpdates);
    expect(settingsViews.every((value) => field(record(field(value, "settings")), "playMode") === "same_room")).toBe(true);
    const unchanged = await postAction(host.cookie, "lobby", null, { type: "set_settings", settings });
    expect(unchanged.response.status).toBe(200);
    expect(numberField(snapshot(unchanged), "version")).toBe(settingsVersion);

    const started = await postAction(host.cookie, "lobby", null, { type: "start_round" });
    expect(started.response.status).toBe(200);
    const roundId = stringField(field(snapshot(started), "round"), "id");
    const hostId = stringField(snapshot(started), "selfId");
    for (const [index, cookie] of cookies.slice(0, 2).entries()) {
      const submitted = await postAction(cookie, "answering", roundId, { type: "submit_answer", answer: `Answer ${index + 1}` });
      expect(submitted.response.status).toBe(200);
    }

    const answerUpdates = sockets.map((socket) => nextPartySnapshot(socket, (value) => field(value, "phase") === "answers"));
    const finalAnswer = await postAction(cookies[2]!, "answering", roundId, { type: "submit_answer", answer: "Answer 3" });
    expect(finalAnswer.response.status).toBe(200);
    const answerSocketViews = await Promise.all(answerUpdates);
    for (const value of answerSocketViews) {
      const round = record(field(value, "round"));
      expect(field(value, "phase")).toBe("answers");
      expect(round).not.toHaveProperty("answers");
      expect(round).not.toHaveProperty("normalQuestion");
      expect(field(round, "questionRevealAt")).toBeNull();
    }

    now += 60_000;
    for (const [index, cookie] of cookies.entries()) {
      const answerView = await jsonRequest(app, path, { cookie });
      const current = snapshot(answerView);
      const round = record(field(current, "round"));
      expect(field(current, "phase")).toBe("answers");
      expect(field(record(field(current, "settings")), "questionRevealMode")).toBe("auto");
      expect(round).not.toHaveProperty("answers");
      expect(round).not.toHaveProperty("normalQuestion");
      expect(field(round, "myAnswer")).toBe(`Answer ${index + 1}`);
      expect(field(round, "canVote")).toBe(false);
    }

    const readyAction = { type: "set_ready", ready: true };
    for (const cookie of cookies.slice(0, 2)) {
      const ready = await postAction(cookie, "answers", roundId, readyAction);
      expect(ready.response.status).toBe(200);
      expect(field(snapshot(ready), "phase")).toBe("answers");
      expect(field(field(snapshot(ready), "round"), "questionRevealAt")).toBeNull();
    }
    const revealAt = now + 2_000;
    const pauseUpdates = sockets.map((socket) => nextPartySnapshot(socket, (value) => field(field(value, "round"), "questionRevealAt") === revealAt));
    const questionUpdates = sockets.map((socket) => nextPartySnapshot(socket, (value) => field(value, "phase") === "question" || field(value, "phase") === "voting"));
    const finalReady = await postAction(cookies[2]!, "answers", roundId, readyAction);
    expect(finalReady.response.status).toBe(200);
    expect(field(snapshot(finalReady), "phase")).toBe("answers");
    const pauseViews = await Promise.all(pauseUpdates);
    for (const [index, value] of pauseViews.entries()) {
      expect(field(value, "phase")).toBe("answers");
      expect(arrayField(value, "players").every((player) => field(player, "isReady") === true)).toBe(true);
      const round = record(field(value, "round"));
      expect(round).not.toHaveProperty("answers");
      expect(round).not.toHaveProperty("normalQuestion");
      expect(field(round, "myAnswer")).toBe(`Answer ${index + 1}`);
      expect(field(round, "canVote")).toBe(false);
    }

    now = revealAt - 1;
    const duplicateFlip = await postAction(cookies[2]!, "answers", roundId, readyAction);
    expect(duplicateFlip.response.status).toBe(200);
    expect(field(snapshot(duplicateFlip), "phase")).toBe("answers");
    expect(field(field(snapshot(duplicateFlip), "round"), "questionRevealAt")).toBe(revealAt);
    const prematureContinue = await postAction(cookies[1]!, "question", roundId, readyAction);
    expect(errorCode(prematureContinue)).toBe("STALE_ACTION");
    expect(field(snapshot(prematureContinue), "phase")).toBe("answers");

    now = revealAt;
    const questionViews = await Promise.all(questionUpdates);
    for (const value of questionViews) {
      expect(field(value, "phase")).toBe("question");
      const round = record(field(value, "round"));
      expect(round).not.toHaveProperty("answers");
      expect(round).toHaveProperty("normalQuestion");
      expect(field(round, "questionRevealAt")).toBeNull();
      expect(arrayField(value, "players").every((player) => field(player, "isReady") === false)).toBe(true);
      expect(field(round, "canVote")).toBe(false);
    }
    const firstGuestId = stringField(questionViews[1], "selfId");
    const secondGuestId = stringField(questionViews[2], "selfId");
    const reportBeforeVoting = await reportAnswer(cookies[1]!, secondGuestId);
    expect(errorCode(reportBeforeVoting)).toBe("REPORT_NOT_AVAILABLE");

    const votingUpdates = sockets.map((socket) => nextPartySnapshot(socket, (value) => field(value, "phase") === "voting"));
    const firstEntered = await postAction(cookies[1]!, "question", roundId, readyAction);
    expect(firstEntered.response.status).toBe(200);
    expect(field(snapshot(firstEntered), "phase")).toBe("voting");
    const firstBoard = { [hostId]: "Answer 1", [secondGuestId]: "Answer 3" };
    expect(field(field(snapshot(firstEntered), "round"), "answers")).toEqual(firstBoard);
    const votingViews = await Promise.all(votingUpdates);
    expect(field(field(votingViews[1], "round"), "answers")).toEqual(firstBoard);
    for (const value of [votingViews[0], votingViews[2]]) {
      const round = record(field(value, "round"));
      expect(round).not.toHaveProperty("answers");
      expect(round).toHaveProperty("normalQuestion");
      expect(field(round, "canVote")).toBe(false);
    }

    const oldFlip = await postAction(cookies[2]!, "answers", roundId, readyAction);
    expect(errorCode(oldFlip)).toBe("STALE_ACTION");
    expect(field(snapshot(oldFlip), "round")).not.toHaveProperty("answers");
    const wrongRound = await postAction(cookies[2]!, "question", "00000000-0000-4000-8000-000000000001", readyAction);
    expect(errorCode(wrongRound)).toBe("STALE_ACTION");
    const voteAction = { type: "vote", targetPlayerId: hostId };
    const oldVote = await postAction(cookies[2]!, "question", roundId, voteAction);
    expect(errorCode(oldVote)).toBe("STALE_ACTION");
    const earlyVote = await postAction(cookies[2]!, "voting", roundId, voteAction);
    expect(errorCode(earlyVote)).toBe("NOT_READY");
    expect(errorCode(await reportAnswer(cookies[2]!, firstGuestId))).toBe("REPORT_NOT_AVAILABLE");
    expect(errorCode(await reportAnswer(cookies[1]!, firstGuestId))).toBe("REPORT_NOT_AVAILABLE");
    expect((await reportAnswer(cookies[1]!, secondGuestId)).response.status).toBe(201);
    expect((await postAction(cookies[1]!, "voting", roundId, voteAction)).response.status).toBe(200);

    const secondBoardUpdate = nextPartySnapshot(sockets[2]!, (value) => field(field(value, "round"), "answers") !== undefined);
    const secondEntered = await postAction(cookies[2]!, "question", roundId, readyAction);
    expect(secondEntered.response.status).toBe(200);
    const secondBoard = { [hostId]: "Answer 1", [firstGuestId]: "Answer 2" };
    expect(field(field(snapshot(secondEntered), "round"), "answers")).toEqual(secondBoard);
    expect(field(field(await secondBoardUpdate, "round"), "answers")).toEqual(secondBoard);
    const duplicateTap = await postAction(cookies[2]!, "question", roundId, readyAction);
    expect(duplicateTap.response.status).toBe(200);
    expect(field(field(snapshot(duplicateTap), "round"), "answers")).toEqual(secondBoard);
    expect((await reportAnswer(cookies[2]!, firstGuestId)).response.status).toBe(201);
    expect((await postAction(cookies[2]!, "voting", roundId, voteAction)).response.status).toBe(200);
    now += 5_000;
    const results = await jsonRequest(app, path, { cookie: host.cookie });
    const resultsSnapshot = snapshot(results);
    const resultsRound = record(field(resultsSnapshot, "round"));
    expect(field(resultsSnapshot, "phase")).toBe("results");
    expect(field(resultsRound, "answers")).toEqual({
      [hostId]: "Answer 1",
      [firstGuestId]: "Answer 2",
      [secondGuestId]: "Answer 3",
    });
    expect((await reportAnswer(host.cookie, firstGuestId)).response.status).toBe(201);
    expect(field(resultsRound, "canVote")).toBe(false);
    expect(resultsRound).toHaveProperty("impostorQuestion");
    expect(resultsRound).toHaveProperty("impostorId", hostId);
  } finally {
    for (const socket of sockets) await closePartySocket(socket);
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
test("next-round consent survives reconnect, resets on departure, and starts on a connected strict majority", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-party-next-round-votes-"));
  let now = 1_700_000_000_000;
  const app = await createApp({
    port: 0,
    hostname: "127.0.0.1",
    dbPath: join(directory, "party.sqlite"),
    now: () => now,
    randomInt: () => 0,
  });
  const sockets: WebSocket[] = [];
  try {
    const host = await makeSession(app);
    const guests = await Promise.all([makeSession(app), makeSession(app), makeSession(app)]);
    const created = await createParty(app, host.cookie, "Host", "private");
    const code = stringField(snapshot(created), "code");
    const path = `/api/parties/${code}`;
    for (const [index, guest] of guests.entries()) {
      const joined = await jsonRequest(app, `${path}/join`, {
        method: "POST",
        cookie: guest.cookie,
        body: { name: `Guest ${index + 1}` },
      });
      expect(joined.response.status).toBe(200);
    }

    const cookies = [host.cookie, ...guests.map((guest) => guest.cookie)];
    for (const cookie of cookies) sockets.push(await connectPartySocket(app, cookie, code));
    const postAction = (cookie: string, expectedPhase: string, roundId: string | null, action: unknown) =>
      jsonRequest(app, `${path}/actions`, {
        method: "POST",
        cookie,
        body: { expectedPhase, roundId, action },
      });
    const configured = await postAction(host.cookie, "lobby", null, {
      type: "set_settings",
      settings: { visibility: "private", questionRevealMode: "auto", questionSource: "builtin", roundCount: 2 },
    });
    expect(configured.response.status).toBe(200);

    const started = await postAction(host.cookie, "lobby", null, { type: "start_round" });
    expect(started.response.status).toBe(200);
    const roundId = stringField(field(snapshot(started), "round"), "id");
    const hostId = stringField(snapshot(started), "selfId");
    const removedSkip = await postAction(host.cookie, "answering", roundId, { type: "skip_round" });
    expect(removedSkip.response.status).toBe(400);
    expect(errorCode(removedSkip)).toBe("VALIDATION_ERROR");

    for (const [index, cookie] of cookies.entries()) {
      const submitted = await postAction(cookie, "answering", roundId, {
        type: "submit_answer",
        answer: `Answer ${index + 1}`,
      });
      expect(submitted.response.status).toBe(200);
    }
    const answers = await jsonRequest(app, path, { cookie: host.cookie });
    const revealAt = numberField(record(field(snapshot(answers), "round")), "questionRevealAt");
    now = revealAt;
    const voting = await jsonRequest(app, path, { cookie: host.cookie });
    expect(field(snapshot(voting), "phase")).toBe("voting");

    for (const cookie of cookies.slice(1)) {
      const vote = await postAction(cookie, "voting", roundId, { type: "vote", targetPlayerId: hostId });
      expect(vote.response.status).toBe(200);
    }
    now += 5_000;
    const results = await jsonRequest(app, path, { cookie: host.cookie });
    expect(field(snapshot(results), "phase")).toBe("results");

    const firstYes = await postAction(guests[0]!.cookie, "results", roundId, { type: "next_round" });
    expect(firstYes.response.status).toBe(200);
    expect(field(record(field(snapshot(firstYes), "round")), "nextRoundVotes")).toBe(1);
    const toggledOff = await postAction(guests[0]!.cookie, "results", roundId, { type: "next_round" });
    expect(field(record(field(snapshot(toggledOff), "round")), "nextRoundVotes")).toBe(0);
    const guestYesAgain = await postAction(guests[0]!.cookie, "results", roundId, { type: "next_round" });
    expect(field(record(field(snapshot(guestYesAgain), "round")), "nextRoundVotes")).toBe(1);

    const disconnectedGuest = await jsonRequest(app, path, { cookie: guests[0]!.cookie });
    const disconnectedGuestId = stringField(snapshot(disconnectedGuest), "selfId");
    const disconnectedNotice = nextPartySnapshot(sockets[0]!, (value) => {
      const player = arrayField(value, "players").find((candidate) => stringField(candidate, "id") === disconnectedGuestId);
      return field(player, "connected") === false;
    });
    await closePartySocket(sockets[1]!);
    await disconnectedNotice;
    const blockedDisconnectedVote = await postAction(guests[0]!.cookie, "results", roundId, { type: "next_round" });
    expect(blockedDisconnectedVote.response.status).toBe(409);
    expect(errorCode(blockedDisconnectedVote)).toBe("NOT_READY");
    const retainedAfterDisconnect = await jsonRequest(app, path, { cookie: host.cookie });
    expect(field(record(field(snapshot(retainedAfterDisconnect), "round")), "nextRoundVotes")).toBe(1);

    sockets[1] = await connectPartySocket(app, guests[0]!.cookie, code);
    const reconnected = await jsonRequest(app, path, { cookie: guests[0]!.cookie });
    expect(field(record(field(snapshot(reconnected), "round")), "myNextRoundVote")).toBe(true);

    const departedVoter = await postAction(guests[2]!.cookie, "results", roundId, { type: "leave" });
    expect(departedVoter.body).toEqual({ left: true });
    const afterDeparture = await jsonRequest(app, path, { cookie: host.cookie });
    expect(field(snapshot(afterDeparture), "phase")).toBe("results");
    expect(field(record(field(snapshot(afterDeparture), "round")), "nextRoundVotes")).toBe(0);
    expect(field(record(field(snapshot(afterDeparture), "round")), "nextRoundThreshold")).toBe(2);

    const remainingDisconnected = await jsonRequest(app, path, { cookie: guests[1]!.cookie });
    const remainingDisconnectedId = stringField(snapshot(remainingDisconnected), "selfId");
    const presenceNotice = nextPartySnapshot(sockets[0]!, (value) => {
      const player = arrayField(value, "players").find((candidate) => stringField(candidate, "id") === remainingDisconnectedId);
      return field(player, "connected") === false;
    });
    await closePartySocket(sockets[2]!);
    await presenceNotice;

    const connectedYes = await postAction(guests[0]!.cookie, "results", roundId, { type: "next_round" });
    expect(field(record(field(snapshot(connectedYes), "round")), "nextRoundVotes")).toBe(1);
    const majority = await postAction(host.cookie, "results", roundId, { type: "next_round" });
    const nextRound = record(field(snapshot(majority), "round"));
    expect(field(snapshot(majority), "phase")).toBe("answering");
    expect(field(nextRound, "id")).not.toBe(roundId);
    expect(field(nextRound, "matchRound")).toBe(2);
    expect(field(nextRound, "nextRoundVotes")).toBe(0);
    expect(field(nextRound, "nextRoundThreshold")).toBe(2);
  } finally {
    for (const socket of sockets) await closePartySocket(socket);
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

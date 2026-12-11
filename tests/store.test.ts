import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PartyState } from "../server/model";
import { PartyService } from "../server/party";
import { PartyStore } from "../server/store";

test("party documents survive store close and reopen", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-store-"));
  const path = join(directory, "party.sqlite");
  const state: PartyState = {
    id: "00000000-0000-4000-8000-000000000001", code: "ABC234", version: 3, createdAt: 100, updatedAt: 200, hostId: "00000000-0000-4000-8000-000000000002", phase: "lobby",
    settings: { visibility: "private", questionRevealMode: "ready", questionSource: "builtin", playMode: "same_room" },
    players: [{ id: "00000000-0000-4000-8000-000000000002", sessionHash: "a".repeat(64), name: "Host", colorId: "coral", joinedAt: 100, connected: true, disconnectedAt: null }],
    customQuestions: [], usedQuestionIds: [], lastRoundNumber: 0, round: null, bannedSessionHashes: [], notice: null,
  };
  try {
    const first = new PartyStore(path);
    first.saveParty(state);
    first.close();
    const reopened = new PartyStore(path);
    const roundState = structuredClone(state);
    roundState.id = "00000000-0000-4000-8000-000000000004";
    roundState.code = "DEF345";
    roundState.phase = "results";
    roundState.round = {
      id: "00000000-0000-4000-8000-000000000005",
      number: 1,
      matchRound: 1,
      participants: state.players.map(({ id, name, colorId }) => ({ id, name, colorId })),
      normalQuestion: "Normal question?",
      impostorQuestion: "Odd question?",
      impostorId: state.hostId,
      answers: { [state.hostId]: "Answer" },
      readyPlayerIds: [],
      rerollVoterIds: [],
      nextRoundVoterIds: [state.hostId],
      votes: {},
      questionRevealAt: null,
    };
    const legacyState = structuredClone(roundState);
    legacyState.id = "00000000-0000-4000-8000-000000000003";
    legacyState.code = "DEF234";
    delete legacyState.settings.playMode;
    if (legacyState.round) delete legacyState.round.nextRoundVoterIds;
    reopened.saveParty(roundState);
    reopened.saveParty(legacyState);

    const invalidVoters = structuredClone(roundState);
    invalidVoters.id = "00000000-0000-4000-8000-000000000006";
    invalidVoters.code = "GHJ345";
    invalidVoters.round!.nextRoundVoterIds = [state.hostId, state.hostId];
    expect(() => reopened.saveParty(invalidVoters)).toThrow();

    const nonmemberVoter = structuredClone(roundState);
    nonmemberVoter.id = "00000000-0000-4000-8000-000000000007";
    nonmemberVoter.code = "KLM345";
    nonmemberVoter.round!.nextRoundVoterIds = ["00000000-0000-4000-8000-000000000099"];
    expect(() => reopened.saveParty(nonmemberVoter)).toThrow();

    const invalidRerollVoter = structuredClone(roundState);
    invalidRerollVoter.id = "00000000-0000-4000-8000-000000000008";
    invalidRerollVoter.code = "NOP345";
    invalidRerollVoter.round!.rerollVoterIds = ["00000000-0000-4000-8000-000000000099"];
    expect(() => reopened.saveParty(invalidRerollVoter)).toThrow();

    expect(reopened.getPartyByCode("ABC234")).toEqual(state);
    expect(reopened.getPartyByCode("DEF345")).toEqual(roundState);
    expect(reopened.getPartyByCode("DEF234")).toEqual(legacyState);
    expect(reopened.getPartyByCode("DEF234")?.settings.playMode).toBeUndefined();
    expect(reopened.getPartyByCode("DEF234")?.round?.nextRoundVoterIds).toBeUndefined();

    reopened.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an unsupported database version is rejected without resetting it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-version-"));
  const path = join(directory, "party.sqlite");
  try {
    const raw = new Database(path);
    raw.exec("PRAGMA user_version = 27");
    raw.close();
    expect(() => new PartyStore(path)).toThrow("Unsupported database schema version 27");
    const unchanged = new Database(path);
    const versionRow = unchanged.query("PRAGMA user_version").get() as { user_version: number };
    expect(versionRow.user_version).toBe(27);
    unchanged.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("corrupt party JSON reports an error and remains preserved", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-corrupt-"));
  const path = join(directory, "party.sqlite");
  try {
    const store = new PartyStore(path);
    const corruptJson = "{not valid json";
    store.db.query("INSERT INTO parties(id,code,state_json,updated_at) VALUES(?,?,?,?)").run(
      "00000000-0000-4000-8000-000000000001",
      "ABC234",
      corruptJson,
      100,
    );
    store.close();
    const reopened = new PartyStore(path);
    expect(() => reopened.getPartyByCode("ABC234")).toThrow("Corrupt stored party ABC234");
    reopened.close();
    const raw = new Database(path);
    const row = raw.query("SELECT state_json FROM parties WHERE code = ?").get("ABC234") as { state_json: string };
    expect(row.state_json).toBe(corruptJson);
    raw.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("legacy eight-player parties survive startup recovery", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-legacy-party-"));
  const path = join(directory, "party.sqlite");
  let store: PartyStore | undefined;
  let recoveredStore: PartyStore | undefined;
  try {
    const now = 1_700_000_000_000;
    store = new PartyStore(path);
    const colors = ["coral", "amber", "mint", "cyan", "blue", "violet", "rose", "lime"] as const;
    const players = colors.map((colorId, index) => ({
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      sessionHash: String(index + 1).repeat(64),
      name: `Player ${index + 1}`,
      colorId,
      joinedAt: now + index,
      connected: true,
      disconnectedAt: null,
    }));
    const state: PartyState = {
      id: "00000000-0000-4000-8000-000000000099",
      code: "ABC234",
      version: 1,
      createdAt: now,
      updatedAt: now,
      hostId: players[0]!.id,
      phase: "lobby",
      settings: { visibility: "private", questionRevealMode: "ready", questionSource: "builtin" },
      players,
      customQuestions: [],
      usedQuestionIds: [],
      lastRoundNumber: 0,
      round: null,
      bannedSessionHashes: [],
      notice: null,
    };

    for (const player of players) store.insertSession(player.sessionHash, now + 60_000);
    store.saveParty(state);
    for (const player of players) store.putMembership(player.sessionHash, state.id, player.id);
    store.close();
    store = undefined;

    recoveredStore = new PartyStore(path);
    new PartyService(recoveredStore, () => now, () => 0);
    const recovered = recoveredStore.getPartyByCode(state.code);
    expect(recovered?.players).toHaveLength(8);
    expect(recovered?.players.every((player) => !player.connected)).toBe(true);
  } finally {
    store?.close();
    recoveredStore?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a version-zero database with existing tables is rejected intact", async () => {
  const directory = await mkdtemp(join(tmpdir(), "impostor-unversioned-"));
  const path = join(directory, "party.sqlite");
  let openedStore: PartyStore | undefined;
  try {
    const raw = new Database(path);
    raw.exec("CREATE TABLE unrelated(value TEXT); PRAGMA user_version = 0;");
    raw.close();
    expect(() => {
      openedStore = new PartyStore(path);
    }).toThrow();
    openedStore?.close();
    const unchanged = new Database(path);
    const versionRow = unchanged.query("PRAGMA user_version").get() as { user_version: number };
    const tableRow = unchanged.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'unrelated'").get();
    expect(versionRow.user_version).toBe(0);
    expect(tableRow).toBeTruthy();
    unchanged.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

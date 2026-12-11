import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { PartySnapshot } from "../shared/protocol";
import { createSession, getAppConfig, listParties, listReports, normalizePartyCode, reportContent } from "../client/api";
import { Round } from "../client/Round";
import { playCueOncePerKey, playFlipSound, playQuestionSound } from "../client/sfx";

test("party codes normalize case, spaces, and pasted hyphens without accepting excluded letters", () => {
  expect(normalizePartyCode("  abc-234  ")).toBe("ABC234");
  expect(normalizePartyCode("abc 234")).toBe("ABC234");
  expect(normalizePartyCode("ABC1O4")).toBeNull();
  expect(normalizePartyCode("ABC23")).toBeNull();
});

test("edition discovery rejects malformed config rather than assuming ordinary web", async () => {
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = Object.assign(async () => Response.json({
    edition: "play",
    termsVersion: "play-v1",
    privacyContactEmail: "privacy@example.test",
  }), { preconnect: fetchBefore.preconnect });
  try {
    expect(await getAppConfig()).toEqual({
      edition: "play",
      termsVersion: "play-v1",
      privacyContactEmail: "privacy@example.test",
    });
    globalThis.fetch = Object.assign(async () => Response.json({
      edition: "unknown",
      termsVersion: "play-v1",
    }), { preconnect: fetchBefore.preconnect });
    await expect(getAppConfig()).rejects.toThrow();
  } finally {
    globalThis.fetch = fetchBefore;
  }
});

test("reporting sends only the selected target, not user-entered evidence", async () => {
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = Object.assign(async (path: string, init?: RequestInit) => {
    expect(path).toBe("/api/parties/ABC234/reports");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ playerId: "other", kind: "answer" });
    return Response.json({ ok: true });
  }, { preconnect: fetchBefore.preconnect }) as typeof fetch;
  try {
    await reportContent("ABC234", "answer", "other");
  } finally {
    globalThis.fetch = fetchBefore;
  }
});

test("the guest session recognizes previously accepted Play terms without sending acceptance", async () => {
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = Object.assign(async (path: string, init?: RequestInit) => {
    expect(path).toBe("/api/session");
    expect(JSON.parse(String(init?.body))).toEqual({});
    return Response.json({ currentPartyCode: null, acceptedTermsVersion: "play-v1" });
  }, { preconnect: fetchBefore.preconnect }) as typeof fetch;
  try {
    expect((await createSession()).acceptedTermsVersion).toBe("play-v1");
  } finally {
    globalThis.fetch = fetchBefore;
  }
});

test("moderators can filter reports with a bearer credential", async () => {
  const fetchBefore = globalThis.fetch;
  const report = { id: "report-id", kind: "answer" as const, playerName: "Morgan", text: "Evidence", status: "resolved" as const, createdAt: 1 };
  globalThis.fetch = Object.assign(async (path: string, init?: RequestInit) => {
    expect(path).toBe("/api/admin/reports?status=resolved");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer test-credential");
    return Response.json({ reports: [report] });
  }, { preconnect: fetchBefore.preconnect }) as typeof fetch;
  try {
    expect(await listReports("test-credential", "resolved")).toEqual([report]);
  } finally {
    globalThis.fetch = fetchBefore;
  }
});

test("public discovery accepts rooms advertising the playable capacity", async () => {
  const fetchBefore = globalThis.fetch;
  const room = { code: "ABC234", hostName: "Alex", playerCount: 5, maxPlayers: 6 as const };
  globalThis.fetch = Object.assign(async () => Response.json({ parties: [room] }), { preconnect: fetchBefore.preconnect });
  try {
    expect(await listParties()).toEqual([room]);
  } finally {
    globalThis.fetch = fetchBefore;
  }
});

const participants = [
  { id: "host", name: "Alex", colorId: "coral" },
  { id: "other", name: "Morgan", colorId: "mint" },
  { id: "offline", name: "Taylor", colorId: "amber" },
  { id: "spare", name: "Pat", colorId: "cyan" },
] as const;

const round: NonNullable<PartySnapshot["round"]> = {
  id: "550e8400-e29b-41d4-a716-446655440000",
  number: 2,
  matchRound: 2,
  totalRounds: 3,
  isSpicy: false,
  canVote: true,
  participants: [...participants],
  privateQuestion: "What color is your favorite sweater?",
  normalQuestion: "Which color would you paint a garden gate?",
  impostorQuestion: "What color is your favorite sweater?",
  myAnswer: null,
  myVote: null,
  answerDeadlineAt: null,
  questionRevealAt: null,
  voteDeadlineAt: null,
  rerollVotes: 0,
  rerollThreshold: 3,
  myRerollVote: false,
  nextRoundVotes: 1,
  nextRoundThreshold: 3,
  myNextRoundVote: true,
};

function renderRound(phase: PartySnapshot["phase"], currentRound = round, playMode?: "same_room") {
  return renderToStaticMarkup(createElement(Round, {
    snapshot: {
      code: "ABC234",
      version: 5,
      phase,
      hostId: "host",
      selfId: "host",
      settings: { visibility: "private", questionRevealMode: "ready", questionSource: "builtin", playMode },
      players: participants.map((participant) => ({
        ...participant,
        connected: participant.id !== "offline",
        hasAnswered: true,
        isReady: true,
        hasVoted: true,
        score: 0,
      })),
      round: currentRound,
      notice: null,
    },
    connected: true,
    busy: false,
    act: async () => null,
    onLeave: () => {},
  }));
}

test("the answers board keeps the normal and impostor prompts out of the copy surface", () => {
  const html = renderRound("answers");
  expect(html).not.toContain("Copy question");
  expect(html).not.toContain(round.normalQuestion!);
  expect(html).not.toContain(round.impostorQuestion!);
});

test("same-room voting does not render answers before results", () => {
  const currentRound = { ...round, answers: { other: "Unrevealed garden gate answer" } };
  expect(renderRound("voting", currentRound, "same_room")).not.toContain("Unrevealed garden gate answer");
  expect(renderRound("results", currentRound, "same_room")).toContain("Unrevealed garden gate answer");
});

test("results give each disclosed prompt a copy control and keep next-round voting available with an offline seat", () => {
  const html = renderRound("results");
  expect(html.match(/>Copy question<\/button>/g)).toHaveLength(2);
  expect(html).toContain(round.normalQuestion!);
  expect(html).toContain(round.impostorQuestion!);
  const button = html.match(/<button[^>]*next-round-button[^>]*>/)?.[0];
  expect(button).toContain('aria-pressed="true"');
  expect(button).not.toContain("disabled");
  expect(html).toContain("1/3 votes needed");
  expect(renderRound("results", { ...round, matchRound: 3 })).not.toContain("Next round");
});

test("round cues play once per key across repeated effect setup", () => {
  const lastCue = { current: null as string | null };
  let plays = 0;
  const playCue = () => {
    plays += 1;
  };

  playCueOncePerKey(lastCue, "round-1:draw", playCue);
  playCueOncePerKey(lastCue, "round-1:draw", playCue);
  expect(plays).toBe(1);

  playCueOncePerKey(lastCue, "round-2:draw", playCue);
  expect(plays).toBe(2);
});
test("card placement and question reveal cues stay quiet", () => {
  const keys = ["Audio", "window", "localStorage"] as const;
  const originalDescriptors = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const audios: Array<{ src: string; volume: number }> = [];
  class FakeAudio {
    volume = 1;
    preload = "auto";
    constructor(public src: string) {
      audios.push(this);
    }
    addEventListener(type: string, listener: () => void) {
      if (type === "ended") listener();
    }
    play() {
      return Promise.resolve();
    }
  }

  Object.defineProperty(globalThis, "Audio", { value: FakeAudio, configurable: true });
  Object.defineProperty(globalThis, "window", { value: {}, configurable: true });
  Object.defineProperty(globalThis, "localStorage", {
    value: { getItem: () => null, setItem: () => {} },
    configurable: true,
  });
  try {
    playFlipSound();
    playQuestionSound();

    expect(audios.map((audio) => audio.src)).toEqual(["/audio/flip.ogg?v=2", "/audio/question.ogg?v=2"]);
    expect(audios[0]?.volume).toBeLessThanOrEqual(0.11);
    expect(audios[1]?.volume).toBeLessThanOrEqual(0.14);
  } finally {
    for (const [key, descriptor] of originalDescriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

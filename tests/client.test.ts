import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { PartySnapshot } from "../shared/protocol";
import { createSession, getAppConfig, listParties, listReports, normalizePartyCode, reportContent } from "../client/api";
import { Round } from "../client/Round";
import { AudioControls } from "../client/AudioControls";
import {
  getMusicEnabled,
  getMusicVolume,
  getSoundVolume,
  playCueOncePerKey,
  playFlipSound,
  playQuestionSound,
  setMusicVolume,
  setSoundVolume,
  startLobbyMusic,
  stopLobbyMusic,
} from "../client/sfx";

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

function renderRound(phase: PartySnapshot["phase"], currentRound = round, playMode?: "same_room", selfReady = true, handset = false) {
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
        isReady: participant.id !== "host" || selfReady,
        hasVoted: true,
        score: 0,
      })),
      round: currentRound,
      notice: null,
    },
    connected: true,
    handset,
    busy: false,
    act: async () => null,
    onLeave: () => {},
  }));
}

test("the answers board keeps the normal and impostor prompts private before the reveal", () => {
  const html = renderRound("answers");
  expect(html).not.toContain(round.normalQuestion!);
  expect(html).not.toContain(round.impostorQuestion!);
});

test("same-room shows only your own card until you enter the ballot", () => {
  const ownAnswer = "My submitted garden gate answer";
  const otherAnswer = "Unrevealed garden gate answer";
  const currentRound = { ...round, myAnswer: ownAnswer, answers: { other: otherAnswer } };
  const sharing = renderRound("answers", currentRound, "same_room", false);
  const card = sharing.match(/<button\b[^>]*aria-label="Show my answer"[^>]*>[\s\S]*?<\/button>/)?.[0];
  expect(card?.replace(/<[^>]*>/g, "")).toBe("?");
  expect(sharing).toContain('aria-label="The shared question"');
  expect(sharing).not.toContain(round.normalQuestion!);
  expect(sharing).not.toContain('aria-label="Ready to vote"');
  expect(sharing).not.toContain(ownAnswer);
  expect(sharing).not.toContain(otherAnswer);
  const flipped = renderRound("answers", currentRound, "same_room");
  expect(flipped).toContain(ownAnswer);
  expect(flipped).not.toContain(round.normalQuestion!);

  const revealing = renderRound("answers", { ...currentRound, questionRevealAt: 5_000 }, "same_room");
  expect(revealing).toContain(">Flipping the real question now…<");
  expect(revealing).toContain(ownAnswer);
  expect(revealing).not.toContain(round.normalQuestion!);
  expect(revealing).not.toContain('aria-label="Ready to vote"');

  for (const phase of ["question", "voting"] as const) {
    const waiting = renderRound(phase, currentRound, "same_room", false);
    expect(waiting).toContain('aria-label="Ready to vote"');
    expect(waiting).toContain(round.normalQuestion!);
    expect(waiting).toContain(ownAnswer);
    expect(waiting).not.toContain(otherAnswer);
  }

  const voting = renderRound("voting", currentRound, "same_room");
  expect(voting).toContain(otherAnswer);
  expect(voting).not.toContain(ownAnswer);
  expect(voting.match(/<button\b[^>]*aria-pressed=/g)).toHaveLength(participants.length - 1);
  const impostor = renderRound("voting", { ...currentRound, canVote: false }, "same_room");
  expect(impostor).toContain(otherAnswer);
  expect(impostor).not.toContain("aria-pressed");
  expect(renderRound("results", currentRound, "same_room")).toContain(otherAnswer);
});

test("mobile ballots show your answer as reference, never as a vote target", () => {
  const ownAnswer = "My own remembered answer";
  const otherAnswer = "Someone else's answer";
  const currentRound = { ...round, myAnswer: ownAnswer, answers: { host: ownAnswer, other: otherAnswer } };
  for (const mode of [undefined, "same_room"] as const) {
    const html = renderRound("voting", currentRound, mode, true, true);
    expect(html).toContain(`<strong>Your answer:</strong> ${ownAnswer}`);
    expect(html).toContain(otherAnswer.replace("'", "&#x27;"));
    const buttons = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? [];
    expect(buttons.some((button) => button.includes(ownAnswer))).toBe(false);
    expect(buttons.filter((button) => button.includes("aria-pressed"))).toHaveLength(participants.length - 1);
  }
  const beforeEntry = renderRound("voting", currentRound, "same_room", false, true);
  expect(beforeEntry).not.toContain("<strong>Your answer:</strong>");
  expect(beforeEntry).not.toContain(otherAnswer.replace("'", "&#x27;"));
});

test("results reveal both prompts and keep next-round voting available with an offline seat", () => {
  const html = renderRound("results");
  const headings = Array.from(html.matchAll(/<h2\b[^>]*>([^<]*)<\/h2>/g), ([, text]) => text);
  expect(headings).toContain(round.normalQuestion!);
  expect(headings).toContain(round.impostorQuestion!);
  const button = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g)?.find((candidate) => candidate.includes(">Vote for next round<"));
  expect(button).toContain('aria-pressed="true"');
  expect(button).not.toContain("disabled");
  expect(html).toContain("1/3 votes needed");
  expect(renderRound("results", { ...round, matchRound: 3 })).not.toContain("Vote for next round");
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
test("music is enabled on a fresh browser but respects an explicit opt-out", () => {
  const keys = ["window", "localStorage"] as const;
  const originalDescriptors = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "window", {
    value: { dispatchEvent: () => true, addEventListener: () => {}, removeEventListener: () => {} },
    configurable: true,
  });
  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    },
    configurable: true,
  });
  try {
    expect(getMusicEnabled()).toBe(true);
    values.set("impostor_music_enabled", "false");
    expect(getMusicEnabled()).toBe(false);
  } finally {
    for (const [key, descriptor] of originalDescriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("music volume is independent from sound volume and uses the refreshed track URL", () => {
  const keys = ["Audio", "window", "localStorage"] as const;
  const originalDescriptors = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const values = new Map<string, string>();
  const audios: Array<{ src: string; volume: number; paused: boolean }> = [];
  const timers: Array<() => void> = [];
  class FakeAudio {
    volume = 1;
    paused = true;
    loop = false;
    preload = "auto";
    constructor(public src: string) {
      audios.push(this);
    }
    addEventListener() {}
    play() {
      this.paused = false;
      return Promise.resolve();
    }
    pause() {
      this.paused = true;
    }
    removeAttribute() {}
    load() {}
  }
  let now = Date.now();
  const originalNow = Date.now;
  Date.now = () => now;
  Object.defineProperty(globalThis, "Audio", { value: FakeAudio, configurable: true });
  Object.defineProperty(globalThis, "window", {
    value: {
      dispatchEvent: () => true,
      addEventListener: () => {},
      removeEventListener: () => {},
      setInterval: (callback: () => void) => {
        timers.push(callback);
        return timers.length;
      },
      clearInterval: () => {},
    },
    configurable: true,
  });
  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    },
    configurable: true,
  });
  try {
    setSoundVolume(0.25);
    expect(getSoundVolume()).toBe(0.25);
    expect(getMusicVolume()).toBe(0.65);
    setMusicVolume(0.65);
    startLobbyMusic();

    expect(audios[0]?.src).toBe("/audio/lobby.ogg?v=2");
    expect(audios[0]?.volume).toBeCloseTo(0.65 * 0.45);
  } finally {
    stopLobbyMusic();
    now += 300;
    timers[0]?.();
    Date.now = originalNow;
    for (const [key, descriptor] of originalDescriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
test("shared audio controls expose independent, accessible volume sliders", () => {
  const html = renderToStaticMarkup(createElement(AudioControls));

  expect(html.match(/type="range"/g)).toHaveLength(2);
  expect(html).toContain('aria-label="Music volume"');
  expect(html).toContain('aria-label="Sound effects volume"');
  expect(html).toContain(">Music</span>");
  expect(html).toContain(">Sound effects</span>");
  expect(html).toContain("Music: On");
});

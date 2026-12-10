import { expect, test } from "bun:test";
import { normalizePartyCode } from "../client/api";
import { playCueOncePerKey, playFlipSound, playQuestionSound } from "../client/sfx";

test("party codes normalize case, spaces, and pasted hyphens without accepting excluded letters", () => {
  expect(normalizePartyCode("  abc-234  ")).toBe("ABC234");
  expect(normalizePartyCode("abc 234")).toBe("ABC234");
  expect(normalizePartyCode("ABC1O4")).toBeNull();
  expect(normalizePartyCode("ABC23")).toBeNull();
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

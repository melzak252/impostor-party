import { expect, test } from "bun:test";
import { normalizePartyCode } from "../client/api";
import { playCueOncePerKey } from "../client/sfx";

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

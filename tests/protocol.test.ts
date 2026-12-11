import { expect, test } from "bun:test";
import { ActionRequestSchema, MAX_PLAYERS, MIN_PLAYERS, PartyActionSchema, PartySettingsSchema } from "../shared/protocol";

test("shared live player limits match the playable room size", () => {
  expect(MIN_PLAYERS).toBe(3);
  expect(MAX_PLAYERS).toBe(6);
});

test("action requests reject unknown actions, enums, and extra object keys", () => {
  expect(ActionRequestSchema.safeParse({ expectedPhase: "lobby", roundId: null, action: { type: "made_up" } }).success).toBe(false);
  expect(ActionRequestSchema.safeParse({ expectedPhase: "lobby", roundId: null, extra: true, action: { type: "start_round" } }).success).toBe(false);
  expect(ActionRequestSchema.safeParse({ expectedPhase: "lobby", roundId: null, action: { type: "set_color", colorId: "chartreuse" } }).success).toBe(false);
  expect(ActionRequestSchema.safeParse({ expectedPhase: "lobby", roundId: null, action: { type: "start_round", hidden: true } }).success).toBe(false);
  expect(PartyActionSchema.safeParse({ type: "skip_round" }).success).toBe(false);
});
test("party settings accept an optional play mode and reject unknown modes", () => {
  const onlineSettings = { visibility: "private", questionRevealMode: "auto", questionSource: "builtin" };
  expect(PartySettingsSchema.safeParse(onlineSettings).success).toBe(true);
  expect(PartySettingsSchema.safeParse({ ...onlineSettings, playMode: "same_room" }).success).toBe(true);
  expect(PartySettingsSchema.safeParse({ ...onlineSettings, playMode: "local" }).success).toBe(false);
});

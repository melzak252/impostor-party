import { expect, test } from "bun:test";
import { collectAlternatives, renderQuestionPreview } from "../scripts/preview-question";

test("question preview requires a known card ID", () => {
  expect(() => renderQuestionPreview([])).toThrow(/Usage.*card-id/s);
  expect(() => renderQuestionPreview(["not-a-question-card"])).toThrow(/Unknown question card ID/);
});

test("question preview reports stable coverage and bounded examples", () => {
  const first = renderQuestionPreview(["party-num-19"]);
  expect(first).toBe(renderQuestionPreview(["party-num-19"]));
  expect(first).toContain("Room language: en (default from shared English)");
  expect(first).toContain("All topics");
  expect(first).toContain("Own topic (everyday)");
  expect(first).toContain("Normal/Friendly");
  expect(first).toContain("Spicy");
  expect(first).toContain("deterministic candidates, not random gameplay samples");
});

test("question alternatives are scoped by the exact normal card ID", () => {
  const pairs = [
    {
      id: "mix:numbers_small:card-a:other-a",
      normalQuestion: "same prompt",
      impostorQuestion: "alternative A",
    },
    {
      id: "mix:numbers_small:card-b:other-b",
      normalQuestion: "same prompt",
      impostorQuestion: "alternative B",
    },
    {
      id: "mix:numbers_small:card-a:other-c",
      normalQuestion: "same prompt",
      impostorQuestion: " ALTERNATIVE A ",
    },
  ];

  const alternatives = collectAlternatives("card-a", pairs);
  expect(alternatives.map((alternative) => alternative.text)).toEqual(["alternative A"]);
});

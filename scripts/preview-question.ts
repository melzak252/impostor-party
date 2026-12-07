import {
  GameLanguageSchema,
  QUESTION_TOPIC_LIST,
  type GameLanguage,
  type QuestionPair,
} from "../shared/protocol";
import { getBuiltinQuestionPairs, getQuestionCatalog } from "../server/questions";
import { questionPairSameAngle } from "../server/questionMatching";

const MAX_EXAMPLES = 5;
const USAGE = "Usage: bun run preview:question <card-id> [--language <en|pl|es|de|fr>]";

type CatalogQuestion = {
  id: string;
  pool: string;
  language: string;
  angle: string;
  spicy: boolean;
  text: string;
};

type Alternative = {
  text: string;
  sameAngle: boolean | undefined;
};

type PreviewOptions = {
  cardId: string;
  language?: GameLanguage;
};

function parseLanguage(value: string): GameLanguage {
  const parsed = GameLanguageSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`Invalid room language "${value}". Supported languages: ${GameLanguageSchema.options.join(", ")}.`);
  }
  return parsed.data;
}

function parseArgs(args: readonly string[]): PreviewOptions | { help: true } {
  let cardId: string | undefined;
  let language: GameLanguage | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--language") {
      const value = args[index + 1];
      if (!value) throw new Error(`Missing value for --language.\n${USAGE}`);
      language = parseLanguage(value);
      index += 1;
      continue;
    }
    if (arg.startsWith("--language=")) {
      language = parseLanguage(arg.slice("--language=".length));
      continue;
    }
    if (arg.startsWith("-")) throw new Error(`Unknown option "${arg}".\n${USAGE}`);
    if (cardId !== undefined) throw new Error(`Unexpected extra argument "${arg}".\n${USAGE}`);
    cardId = arg;
  }

  if (!cardId) throw new Error(`Missing required card ID.\n${USAGE}`);
  return language === undefined ? { cardId } : { cardId, language };
}

function normalizeText(text: string): string {
  return text.trim().toLowerCase();
}

export function collectAlternatives(cardId: string, pairs: readonly QuestionPair[]): Alternative[] {
  const alternatives = new Map<string, Alternative>();

  for (const pair of pairs) {
    if (!pair.id.startsWith("mix:")) continue;
    const poolEnd = pair.id.indexOf(":", "mix:".length);
    if (poolEnd < 0) continue;
    const normalIdEnd = pair.id.indexOf(":", poolEnd + 1);
    if (normalIdEnd < 0 || pair.id.slice(poolEnd + 1, normalIdEnd) !== cardId) continue;

    const normalKey = normalizeText(pair.normalQuestion);
    const key = normalizeText(pair.impostorQuestion);
    if (!key || key === normalKey || alternatives.has(key)) continue;
    alternatives.set(key, {
      text: pair.impostorQuestion,
      sameAngle: questionPairSameAngle(pair),
    });
  }

  return [...alternatives.values()];
}

function selectExamples(alternatives: readonly Alternative[]): Alternative[] {
  const buckets = [
    alternatives.filter((alternative) => alternative.sameAngle === true),
    alternatives.filter((alternative) => alternative.sameAngle === false),
    alternatives.filter((alternative) => alternative.sameAngle === undefined),
  ];
  const examples: Alternative[] = [];

  for (let index = 0; examples.length < MAX_EXAMPLES; index += 1) {
    let found = false;
    for (const bucket of buckets) {
      const alternative = bucket[index];
      if (!alternative) continue;
      examples.push(alternative);
      found = true;
      if (examples.length === MAX_EXAMPLES) break;
    }
    if (!found) break;
  }

  return examples;
}

function unavailableReason(card: CatalogQuestion, language: GameLanguage, spicy: boolean): string | undefined {
  if (card.angle === "community") return "community suggestions are not included in built-in rounds";
  if (card.language !== "en" && card.language !== language) {
    return `this card is native to ${card.language}, not ${language}`;
  }
  if (card.spicy && !spicy) return "Spicy cards are excluded from Normal/Friendly rounds";
  return undefined;
}

function formatAlternativeCount(count: number): string {
  return `${count} distinct alternative${count === 1 ? "" : "s"}`;
}

function renderMode(
  lines: string[],
  card: CatalogQuestion,
  language: GameLanguage,
  ownTopicIds: readonly (typeof QUESTION_TOPIC_LIST)[number]["id"][],
  spicy: boolean,
): void {
  const label = spicy ? "Spicy" : "Normal/Friendly";
  lines.push(`${label}:`);

  const reason = unavailableReason(card, language, spicy);
  if (reason) {
    lines.push(`  Unavailable: ${reason}.`);
    return;
  }

  const allPairs = getBuiltinQuestionPairs(spicy, language);
  const allAlternatives = collectAlternatives(card.id, allPairs);
  lines.push(`  All topics: ${formatAlternativeCount(allAlternatives.length)}.`);

  if (ownTopicIds.length === 0) {
    lines.push(`  Own topic: unavailable (pool "${card.pool}" is not assigned to a room topic).`);
  } else {
    const ownPairs = getBuiltinQuestionPairs(spicy, language, ownTopicIds);
    const ownAlternatives = collectAlternatives(card.id, ownPairs);
    const names = ownTopicIds.join(", ");
    lines.push(`  Own topic (${names}): ${formatAlternativeCount(ownAlternatives.length)}.`);
  }

  const examples = selectExamples(allAlternatives);
  if (examples.length === 0) {
    lines.push("  Examples: none (no distinct alternatives).");
    return;
  }

  lines.push("  Examples (all topics; up to 5; deterministic candidates, not random gameplay samples):");
  for (let index = 0; index < examples.length; index += 1) {
    const example = examples[index]!;
    const angle = example.sameAngle === true
      ? "same angle"
      : example.sameAngle === false
        ? "different angle"
        : "angle class unknown";
    lines.push(`    ${index + 1}. [${angle}] ${example.text}`);
  }
}

export function renderQuestionPreview(args: readonly string[]): string {
  const options = parseArgs(args);
  if ("help" in options) return `${USAGE}\n`;

  const catalog = getQuestionCatalog();
  const card = catalog.questions.find((question) => question.id === options.cardId);
  if (!card) throw new Error(`Unknown question card ID "${options.cardId}". The ID is not in the built-in question catalog.`);

  const cardLanguage = GameLanguageSchema.safeParse(card.language);
  if (!cardLanguage.success) {
    throw new Error(`Question card "${card.id}" has unsupported catalog language "${card.language}".`);
  }
  const language = options.language ?? cardLanguage.data;
  const languageDescription = options.language !== undefined
    ? `${language} (override)`
    : language === "en"
      ? "en (default from shared English)"
      : `${language} (default from the card's native locale)`;
  const ownTopicIds = QUESTION_TOPIC_LIST
    .filter((topic) => topic.pools.includes(card.pool))
    .map((topic) => topic.id);
  const ownTopicDescription = ownTopicIds.length > 0 ? ownTopicIds.join(", ") : "none";
  const lines = [
    `Question preview: ${card.id}`,
    `Prompt: ${card.text}`,
    `Pool: ${card.pool}`,
    `Source language: ${card.language}`,
    `Angle: ${card.angle}`,
    `Room language: ${languageDescription}`,
    `Own topic: ${ownTopicDescription}`,
    "",
  ];

  renderMode(lines, card, language, ownTopicIds, false);
  lines.push("");
  renderMode(lines, card, language, ownTopicIds, true);
  return `${lines.join("\n")}\n`;
}

if (import.meta.main) {
  try {
    process.stdout.write(renderQuestionPreview(process.argv.slice(2)));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

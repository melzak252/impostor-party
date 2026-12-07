import {
  APP_VERSION,
  QUESTION_TOPIC_LIST,
  type GameLanguage,
  GameLanguageSchema,
  type QuestionPair,
  type QuestionSuggestion,
  type QuestionTopicId,
} from "../shared/protocol";
import { POP_QUESTION_ITEMS } from "./questionsPop";
import { PARTY_QUESTION_ITEMS } from "./questionsParty";
import { TOPIC_QUESTION_ITEMS } from "./questionTopics";
import { getLocalizedItems } from "./questionsLocalized";
import { CLASSIC_QUESTION_ITEMS } from "./questionsClassic";
import { EXPANDED_QUESTION_ITEMS } from "./questionsExpanded";
import { buildQuestionPairs, type QuestionPoolItem } from "./questionMatching";

const ALL_POOL_ITEMS: readonly QuestionPoolItem[] = [
  ...POP_QUESTION_ITEMS,
  ...PARTY_QUESTION_ITEMS,
  ...TOPIC_QUESTION_ITEMS,
  ...CLASSIC_QUESTION_ITEMS,
  ...EXPANDED_QUESTION_ITEMS,
];

function buildDecks(items: readonly QuestionPoolItem[]) {
  return {
    friendly: buildQuestionPairs(items.filter((item) => !item.spicy)),
    spicy: buildQuestionPairs(items),
  };
}

const englishDecks = buildDecks(ALL_POOL_ITEMS);
const localizedItems = getLocalizedItems();
const poolByQuestionId = new Map(
  [...ALL_POOL_ITEMS, ...localizedItems].map((item) => [item.id, item.pool] as const),
);
const decksByLanguage = new Map(GameLanguageSchema.options.map((language) => {
  if (language === "en") return [language, englishDecks] as const;
  const native = localizedItems.filter((item) => item.language === language);
  return [language, buildDecks([...ALL_POOL_ITEMS, ...native])] as const;
}));

let approvedSuggestions: readonly QuestionSuggestion[] = [];

const TOPIC_DEFAULT_POOL: Readonly<Record<QuestionTopicId, string>> = {
  animals: "animals",
  movies_tv: "movies",
  games: "games",
  music: "songs",
  friends: "island_person",
  superpowers: "superpowers",
  food_places: "foods",
  everyday: "things_objects",
  pop_life: "characters",
};

export function setApprovedSuggestions(suggestions: readonly QuestionSuggestion[]): void {
  approvedSuggestions = [...suggestions];
}

// Generated IDs carry their topic pool; host-created pair IDs are UUIDs.
export function questionPairPool(pairId: string): string | undefined {
  const start = pairId.indexOf(":");
  const end = pairId.indexOf(":", start + 1);
  return start >= 0 && end > start + 1 ? pairId.slice(start + 1, end) : undefined;
}

export function getBuiltinQuestionPairs(
  spicyMode: boolean,
  language: GameLanguage = "en",
  enabledTopics?: readonly QuestionTopicId[],
): readonly QuestionPair[] {
  const decks = decksByLanguage.get(language)!;
  const pairs = spicyMode ? decks.spicy : decks.friendly;
  if (!enabledTopics?.length) return pairs;

  const topicSet = new Set(enabledTopics);
  const allowedPools = new Set<string>();
  for (const topic of QUESTION_TOPIC_LIST) {
    if (topicSet.has(topic.id)) {
      for (const pool of topic.pools) allowedPools.add(pool);
    }
  }
  return pairs.filter((pair) => {
    if (!pair.id.startsWith("mix:")) return false;
    const poolEnd = pair.id.indexOf(":", 4);
    const normalIdEnd = pair.id.indexOf(":", poolEnd + 1);
    if (poolEnd < 0 || normalIdEnd < 0) return false;
    const normalPool = poolByQuestionId.get(pair.id.slice(poolEnd + 1, normalIdEnd));
    const otherPool = poolByQuestionId.get(pair.id.slice(normalIdEnd + 1));
    return normalPool !== undefined
      && otherPool !== undefined
      && allowedPools.has(normalPool)
      && allowedPools.has(otherPool);
  });
}

export function getQuestionCatalog() {
  const englishPoolQuestions = ALL_POOL_ITEMS.map((item) => ({
    id: item.id,
    pool: item.pool,
    language: "en",
    angle: item.pool === "classic" ? "classic" : item.angle,
    spicy: Boolean(item.spicy),
    text: item.text,
  }));
  const localizedQuestions = localizedItems.map((item) => ({
    id: item.id,
    pool: item.pool,
    language: item.language,
    angle: item.angle,
    spicy: Boolean(item.spicy),
    text: item.text,
  }));
  const communityQuestions = approvedSuggestions.map((item) => ({
    id: `sug-${item.id}`,
    pool: TOPIC_DEFAULT_POOL[item.topic],
    language: item.language,
    angle: "community",
    spicy: item.spicy,
    text: item.text,
  }));
  const questions = [...communityQuestions, ...englishPoolQuestions, ...localizedQuestions];
  return {
    version: APP_VERSION,
    totalQuestions: questions.length,
    friendlyCombos: englishDecks.friendly.length,
    spicyCombos: englishDecks.spicy.length,
    questions,
  };
}

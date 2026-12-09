import type { QuestionPair } from "../shared/protocol";

export type MatchGroup =
  | "animal" | "app_or_website" | "brand_or_store" | "celebrity_name" | "city" | "clothing_item"
  | "country_or_city" | "dating_behavior" | "dish" | "drink" | "excuse_or_lie"
  | "fictional_character" | "friend_name" | "game_title" | "hobby_or_skill"
  | "ingredient" | "job" | "kink" | "movie_title" | "music_artist"
  | "num_100_250" | "num_micro" | "num_minutes" | "num_percentage" | "num_scale_10" | "num_teens" | "num_year"
  | "object" | "person_name" | "pickup_line" | "player_name" | "screen_star"
  | "sex_position" | "song" | "sound" | "sport_or_activity" | "superpower" | "time_of_day" | "tv_title" | "venue";
export type QuestionAngle = "pos" | "neg" | "neutral" | "weird" | "random";

export interface QuestionPoolItem {
  id: string;
  pool: string;
  matchGroup: MatchGroup;
  angle: QuestionAngle;
  text: string;
  spicy?: boolean;
  /** Cards sharing the same premise within a matchGroup are never paired together. */
  premise?: string;
}

export function defineCategory(
  matchGroup: MatchGroup,
  defaultPool: string,
  cards: readonly Omit<QuestionPoolItem, "matchGroup" | "pool">[],
  poolOverrides?: Readonly<Record<string, string>>,
): QuestionPoolItem[] {
  return cards.map((card) => ({
    ...card,
    pool: poolOverrides?.[card.id] ?? defaultPool,
    matchGroup,
  }));
}

const POOL_ALIAS: Readonly<Record<string, string>> = {
  spicy_numbers: "numbers_small",
  spicy_person: "table_players",
};

const pairSameAngle = new WeakMap<QuestionPair, boolean>();

export function questionPairSameAngle(pair: QuestionPair): boolean | undefined {
  return pairSameAngle.get(pair);
}

export function buildQuestionPairs(items: readonly QuestionPoolItem[]): QuestionPair[] {
  const groups = new Map<MatchGroup, { item: QuestionPoolItem; pool: string; textKey: string }[]>();

  for (const item of items) {
    const pool = POOL_ALIAS[item.pool] ?? item.pool;
    let group = groups.get(item.matchGroup);
    if (!group) {
      group = [];
      groups.set(item.matchGroup, group);
    }
    group.push({ item, pool, textKey: item.text.trim().toLowerCase() });
  }

  const pairs: QuestionPair[] = [];
  for (const entries of groups.values()) {
    for (let i = 0; i < entries.length; i += 1) {
      const { item: normal, pool: normalPool, textKey } = entries[i]!;
      for (let j = i + 1; j < entries.length; j += 1) {
        const { item: other, pool: otherPool, textKey: otherKey } = entries[j]!;
        if (textKey === otherKey) continue;
        if (normal.premise && normal.premise === other.premise) continue;
        const sameAngle = normal.angle === other.angle;
        const normalPair: QuestionPair = {
          id: `mix:${normalPool}:${normal.id}:${other.id}`,
          normalQuestion: normal.text,
          impostorQuestion: other.text,
        };
        const impostorPair: QuestionPair = {
          id: `mix:${otherPool}:${other.id}:${normal.id}`,
          normalQuestion: other.text,
          impostorQuestion: normal.text,
        };
        pairs.push(normalPair, impostorPair);
        pairSameAngle.set(normalPair, sameAngle);
        pairSameAngle.set(impostorPair, sameAngle);
      }
    }
  }
  return pairs;
}

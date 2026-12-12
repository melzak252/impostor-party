import { expect, test } from "bun:test";
import { GameLanguageSchema, MAX_PLAYERS, MIN_PLAYERS, QUESTION_TOPIC_LIST, type ColorId } from "../shared/protocol";
import { projectParty } from "../server/view";
import { PartyError, type DeferredActionRequest, type PartyActionContext } from "../server/party";
import type { PartyState, PlayerState } from "../server/model";
import { advanceGameDeadline, applyGameAction } from "../server/game";
import { getBuiltinQuestionPairs, getQuestionCatalog, questionPairPool } from "../server/questions";
import { buildQuestionPairs, questionPairSameAngle, type QuestionPoolItem } from "../server/questionMatching";

const PLAYER_IDS = [
  "00000000-0000-4000-8000-000000000001",
  "00000000-0000-4000-8000-000000000002",
  "00000000-0000-4000-8000-000000000003",
] as const;
const PLAYER_COLORS: readonly ColorId[] = ["coral", "amber", "mint"];
const HOST_ID = PLAYER_IDS[0];

function makeParty(overrides: Partial<PartyState> = {}): PartyState {
  const players: PlayerState[] = PLAYER_IDS.map((id, index) => ({
    id,
    sessionHash: String(index + 1).repeat(64),
    name: `Player ${index + 1}`,
    colorId: PLAYER_COLORS[index]!,
    joinedAt: index,
    connected: true,
    disconnectedAt: null,
  }));
  return {
    id: "00000000-0000-4000-8000-000000000010",
    code: "ABC234",
    version: 1,
    createdAt: 0,
    updatedAt: 0,
    hostId: HOST_ID,
    phase: "lobby",
    settings: { visibility: "private", questionRevealMode: "ready", questionSource: "builtin" },
    players,
    customQuestions: [],
    usedQuestionIds: [],
    lastRoundNumber: 0,
    round: null,
    bannedSessionHashes: [],
    notice: null,
    ...overrides,
  };
}

function makeContext(draws: number[] = []): PartyActionContext {
  let nextDraw = 0;
  return {
    now: 1234,
    connectedIds: new Set(PLAYER_IDS),
    randomInt(maxExclusive) {
      const draw = draws[nextDraw++];
      if (draw === undefined || draw < 0 || draw >= maxExclusive) throw new Error("Unexpected deterministic random draw");
      return draw;
    },
  };
}

function startRound(state: PartyState, context: PartyActionContext): void {
  const request: DeferredActionRequest = {
    expectedPhase: "lobby",
    roundId: null,
    action: { type: "start_round" },
  };
  applyGameAction(state, HOST_ID, request, context);
}

function caughtPartyError(run: () => void): PartyError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(PartyError);
    return error as PartyError;
  }
  throw new Error("Expected a party action to fail");
}
function pairHasSameAngle(pairId: string, angleByQuestionId: ReadonlyMap<string, string>): boolean {
  const [, , normalId, impostorId] = pairId.split(":");
  const normalAngle = normalId ? angleByQuestionId.get(normalId) : undefined;
  const impostorAngle = impostorId ? angleByQuestionId.get(impostorId) : undefined;
  if (normalAngle === undefined || impostorAngle === undefined) {
    throw new Error(`Missing question angle for pair: ${pairId}`);
  }
  return normalAngle === impostorAngle;
}

function builtinAngleGroups() {
  const pairs = getBuiltinQuestionPairs(false, "en");
  const pairById = new Map(pairs.map((pair) => [pair.id, pair] as const));
  const groups = new Map<string, { sameAngleCount: number; differentAngleCount: number }>();
  for (const pair of pairs) {
    let group = groups.get(pair.normalQuestion);
    if (!group) {
      group = { sameAngleCount: 0, differentAngleCount: 0 };
      groups.set(pair.normalQuestion, group);
    }
    if (questionPairSameAngle(pair)) group.sameAngleCount += 1;
    else group.differentAngleCount += 1;
  }
  return { pairById, groups };
}


test("every built-in question has at least two distinct written alternatives per topic, language, and available mode", () => {
  const questions = getQuestionCatalog().questions.filter((question) => question.angle !== "community");
  for (const language of GameLanguageSchema.options) {
    for (const spicy of [false, true]) {
      for (const { id: topicId, pools } of QUESTION_TOPIC_LIST) {
        const topicPools = new Set(pools);
        const playable = questions.filter((question) =>
          topicPools.has(question.pool)
          && (question.language === "en" || question.language === language)
          && (spicy || !question.spicy),
        );
        const byId = new Map(playable.map((question) => [question.id, question]));
        expect(byId.size).toBe(playable.length);
        const alternates = new Map<string, Set<string>>();
        const sharedAlternates = new Map<string, Set<string>>();

        for (const pair of getBuiltinQuestionPairs(spicy, language, [topicId])) {
          const [prefix, , normalId, otherId] = pair.id.split(":");
          const normal = byId.get(normalId!);
          const other = byId.get(otherId!);
          if (
            !normal
            || !other
            || prefix !== "mix"
            || !topicPools.has(normal.pool)
            || !topicPools.has(other.pool)
          ) {
            throw new Error(`Pair outside the playable language, mode, or topic: ${pair.id}`);
          }
          const options = alternates.get(normal.id) ?? new Set<string>();
          options.add(pair.impostorQuestion.trim().toLowerCase());
          alternates.set(normal.id, options);
          if (normal.language !== "en" && other.language === "en") {
            const shared = sharedAlternates.get(normal.id) ?? new Set<string>();
            shared.add(other.text.trim().toLowerCase());
            sharedAlternates.set(normal.id, shared);
          }
        }

        const underPaired = playable
          .filter((question) => (alternates.get(question.id)?.size ?? 0) < 2)
          .map((question) => question.id);
        expect(underPaired).toEqual([]);
        const isolated = playable
          .filter((question) => question.language !== "en" && (sharedAlternates.get(question.id)?.size ?? 0) < 2)
          .map((question) => question.id);
        expect(isolated).toEqual([]);
      }
    }
  }
});

test("every built-in question has at least five distinct written alternatives in the full deck", () => {
  const questions = getQuestionCatalog().questions.filter((question) => question.angle !== "community");
  for (const language of GameLanguageSchema.options) {
    for (const spicy of [false, true]) {
      const playable = questions.filter((question) =>
        (question.language === "en" || question.language === language)
        && (spicy || !question.spicy),
      );
      const alternates = new Map<string, Set<string>>();
      for (const pair of getBuiltinQuestionPairs(spicy, language)) {
        const [, , normalId] = pair.id.split(":");
        if (!normalId) continue;
        const options = alternates.get(normalId) ?? new Set<string>();
        options.add(pair.impostorQuestion.trim().toLowerCase());
        alternates.set(normalId, options);
      }
      const underFive = playable
        .filter((question) => (alternates.get(question.id)?.size ?? 0) < 5)
        .map((question) => `${question.id} (${alternates.get(question.id)?.size ?? 0})`);
      expect(underFive).toEqual([]);
    }
  }
});

test("real numeric deck cards pair across plausible scales but not between incompatible scales", () => {
  const friendly = getBuiltinQuestionPairs(false, "en", ["everyday"]);
  const spicy = getBuiltinQuestionPairs(true, "en", ["everyday"]);
  const hasPair = (
    pairs: readonly { normalQuestion: string; impostorQuestion: string }[],
    first: string,
    second: string,
  ) => pairs.some((pair) =>
    (pair.normalQuestion === first && pair.impostorQuestion === second)
    || (pair.normalQuestion === second && pair.impostorQuestion === first),
  );
  const sumo = "How much does a pro sumo wrestler weigh on average (kg)?";
  const doubleFeature = "How many minutes should a double feature last?";
  const averageHeight = "Average height in your country (cm)?";
  const tall = "From what height does a man count as tall (cm)?";
  const short = "From what height is a guy considered short (cm)?";
  const flirtingRating = "1 to 10, how good are you at flirting?";
  const bodyCountRating = "1 to 10, how honest are you about your body count?";
  const messagesRating = "On a scale of 1 to 10, how bad are you at answering messages?";
  const lowCount = "How many cups of coffee are too many in a day?";
  const bodyCount = "What body count is too high?";
  const bodyCountPercentage = "What % of your body count would you admit to on a first date?";

  expect(hasPair(spicy, sumo, doubleFeature)).toBe(true);
  expect(hasPair(spicy, sumo, averageHeight)).toBe(true);
  expect(hasPair(spicy, tall, short)).toBe(true);
  expect(hasPair(friendly, flirtingRating, messagesRating)).toBe(true);
  expect(hasPair(spicy, bodyCountRating, messagesRating)).toBe(true);
  expect(hasPair(friendly, bodyCountRating, messagesRating)).toBe(false);
  expect(hasPair(spicy, bodyCountRating, lowCount)).toBe(false);
  expect(hasPair(spicy, bodyCountRating, sumo)).toBe(false);
  expect(hasPair(spicy, bodyCount, lowCount)).toBe(true);
  expect(hasPair(friendly, bodyCount, lowCount)).toBe(false);
  expect(hasPair(spicy, bodyCount, bodyCountPercentage)).toBe(false);
});

test("matching keeps distinct alternatives with the same angle", () => {
  const pairs = buildQuestionPairs([
    { id: "same-a", pool: "animals", matchGroup: "animal", angle: "pos", text: "Best animal to have as a pet?" },
    { id: "same-b", pool: "animals", matchGroup: "animal", angle: "pos", text: "Animal you would most like to meet?" },
  ]);
  expect(pairs.map((pair) => pair.id)).toEqual([
    "mix:animals:same-a:same-b",
    "mix:animals:same-b:same-a",
  ]);
});

test("builtin angle class choice is weighted independently of a skewed option count", () => {
  const { pairById, groups } = builtinAngleGroups();
  const skewed = [...groups.entries()]
    .filter(([, counts]) =>
      counts.sameAngleCount > 0
      && counts.differentAngleCount > counts.sameAngleCount,
    )
    .sort(([, left], [, right]) =>
      right.differentAngleCount / right.sameAngleCount
      - left.differentAngleCount / left.sameAngleCount,
    )[0];
  expect(skewed).toBeDefined();
  const normalQuestion = skewed![0];
  const normalGroupIndex = [...groups.keys()].indexOf(normalQuestion);

  const startWithAngleDraw = (angleDraw: number): boolean => {
    const state = makeParty();
    startRound(state, makeContext([normalGroupIndex, angleDraw, 0]));
    const pairId = state.usedQuestionIds.at(-1);
    const pair = pairId ? pairById.get(pairId) : undefined;
    if (!pair) throw new Error("Round did not record its selected question pair");
    return Boolean(questionPairSameAngle(pair));
  };

  expect(startWithAngleDraw(0)).toBe(true);
  expect(startWithAngleDraw(1)).toBe(false);
});

test("Spicy pairs receive an even class choice despite a skewed eligible deck", () => {
  const friendly = getBuiltinQuestionPairs(false, "en", ["animals"]);
  const allSpicyMode = getBuiltinQuestionPairs(true, "en", ["animals"]);
  const friendlyIds = new Set(friendly.map((pair) => pair.id));
  const spicy = allSpicyMode.filter((pair) => !friendlyIds.has(pair.id));
  expect(friendly.length).toBeGreaterThan(spicy.length);

  for (const classDraw of [0, 1]) {
    const state = makeParty({
      settings: {
        visibility: "private",
        questionRevealMode: "ready",
        questionSource: "builtin",
        spicyMode: true,
        enabledTopics: ["animals"],
      },
    });
    startRound(state, makeContext([classDraw, 0, 0, 0]));
    expect(state.round?.isSpicy).toBe(classDraw === 1);
  }
});

test("Spicy class selection precedes pool rotation and preserves diversity inside that class", () => {
  const allSpicyMode = getBuiltinQuestionPairs(true, "en");
  const friendly = getBuiltinQuestionPairs(false, "en");
  const friendlyIds = new Set(friendly.map((pair) => pair.id));
  const spicy = allSpicyMode.filter((pair) => !friendlyIds.has(pair.id));
  const previous = spicy.find((pair) => questionPairPool(pair.id) === "animals")!;
  const previousPool = questionPairPool(previous.id)!;
  const samePoolSpicy = spicy.find((pair) =>
    questionPairPool(pair.id) === previousPool && pair.normalQuestion !== previous.normalQuestion,
  )!;
  const otherPoolSpicy = spicy.find((pair) =>
    questionPairPool(pair.id) !== previousPool
    && pair.normalQuestion !== previous.normalQuestion
    && pair.normalQuestion !== samePoolSpicy.normalQuestion,
  )!;
  const otherPoolFriendly = friendly.find((pair) =>
    questionPairPool(pair.id) !== previousPool
    && pair.normalQuestion !== previous.normalQuestion
    && pair.normalQuestion !== samePoolSpicy.normalQuestion
    && pair.normalQuestion !== otherPoolSpicy.normalQuestion,
  )!;
  const startWithPairs = (pairs: readonly { id: string }[]) => {
    const included = new Set(pairs.map((pair) => pair.id));
    const state = makeParty({
      settings: { visibility: "private", questionRevealMode: "ready", questionSource: "builtin", spicyMode: true },
      usedQuestionIds: [
        ...allSpicyMode.filter((pair) => !included.has(pair.id)).map((pair) => pair.id),
        previous.id,
      ],
      usedNormalQuestions: [previous.normalQuestion],
    });
    const context = {
      ...makeContext(),
      randomInt(maxExclusive: number) {
        return maxExclusive === 2 ? 1 : 0;
      },
    };
    startRound(state, context);
    return state;
  };

  const classPriority = startWithPairs([samePoolSpicy, otherPoolFriendly]);
  expect(classPriority.round?.isSpicy).toBe(true);
  expect(questionPairPool(classPriority.usedQuestionIds.at(-1)!)).toBe(previousPool);

  const poolDiversity = startWithPairs([samePoolSpicy, otherPoolSpicy, otherPoolFriendly]);
  expect(poolDiversity.round?.isSpicy).toBe(true);
  expect(questionPairPool(poolDiversity.usedQuestionIds.at(-1)!)).not.toBe(previousPool);
});

test("Spicy selection uses the only available class and keeps custom pairs unflagged", () => {
  const friendlyMoviePairs = getBuiltinQuestionPairs(false, "en", ["movies_tv"]);
  const noSpicyClass = makeParty({
    settings: {
      visibility: "private",
      questionRevealMode: "ready",
      questionSource: "builtin",
      spicyMode: true,
      enabledTopics: ["movies_tv"],
    },
  });
  startRound(noSpicyClass, makeContext([0, 0, 0]));
  expect(noSpicyClass.round?.isSpicy).toBe(false);

  const custom = { id: "custom:mixed", normalQuestion: "A custom normal prompt?", impostorQuestion: "A custom odd prompt?" };
  const mixedCustomOnly = makeParty({
    settings: {
      visibility: "private",
      questionRevealMode: "ready",
      questionSource: "mixed",
      spicyMode: true,
      enabledTopics: ["movies_tv"],
    },
    customQuestions: [custom],
    usedNormalQuestions: [...new Set(friendlyMoviePairs.map((pair) => pair.normalQuestion))],
  });
  startRound(mixedCustomOnly, makeContext([0, 0]));
  expect(mixedCustomOnly.round).toMatchObject({
    normalQuestion: custom.normalQuestion,
    impostorQuestion: custom.impostorQuestion,
    isSpicy: false,
  });
});

test("Spicy-only normal prompts remain available after all Friendly normals are exhausted", () => {
  const friendly = getBuiltinQuestionPairs(false, "en", ["animals"]);
  const friendlyIds = new Set(friendly.map((pair) => pair.id));
  const friendlyNormals = new Set(friendly.map((pair) => pair.normalQuestion));
  const spicyOnlyNormals = getBuiltinQuestionPairs(true, "en", ["animals"])
    .filter((pair) => !friendlyIds.has(pair.id) && !friendlyNormals.has(pair.normalQuestion));
  expect(spicyOnlyNormals.length).toBeGreaterThan(0);

  const state = makeParty({
    settings: {
      visibility: "private",
      questionRevealMode: "ready",
      questionSource: "builtin",
      spicyMode: true,
      enabledTopics: ["animals"],
    },
    usedNormalQuestions: [...friendlyNormals],
  });
  startRound(state, makeContext([0, 0, 0]));
  expect(state.round?.isSpicy).toBe(true);
  expect(friendlyNormals.has(state.round!.normalQuestion)).toBe(false);
});

test("a builtin normal with only one available angle class still selects from that class", () => {
  const { pairById, groups } = builtinAngleGroups();
  const soleClass = [...groups.entries()].find(([, counts]) =>
    (counts.sameAngleCount > 0) !== (counts.differentAngleCount > 0),
  );
  expect(soleClass).toBeDefined();
  const [normalQuestion, counts] = soleClass!;
  const normalGroupIndex = [...groups.keys()].indexOf(normalQuestion);
  const state = makeParty();
  startRound(state, makeContext([normalGroupIndex, 0, 0]));
  const pairId = state.usedQuestionIds.at(-1);
  const pair = pairId ? pairById.get(pairId) : undefined;
  if (!pair) throw new Error("Round did not record its selected question pair");

  expect(Boolean(questionPairSameAngle(pair))).toBe(counts.sameAngleCount > 0);
});


test("matching blocks normalized duplicate wording and same-premise pairs", () => {
  const items: readonly QuestionPoolItem[] = [
    { id: "balance", pool: "classic", matchGroup: "num_minutes", angle: "pos", text: "How many seconds can you balance on one foot?" },
    { id: "balance-again", pool: "classic", matchGroup: "num_minutes", angle: "neg", text: "What's your limit for standing on one leg in seconds?" },
    { id: "plank", pool: "classic", matchGroup: "num_minutes", angle: "weird", text: "How many seconds can you hold a plank?" },
    { id: "duplicate-a", pool: "classic", matchGroup: "num_100_250", angle: "pos", text: "  How many people could fit in that room? " },
    { id: "duplicate-b", pool: "classic", matchGroup: "num_100_250", angle: "neg", text: "how many people could fit in that room?" },
    { id: "prem-a", pool: "games", matchGroup: "game_title", angle: "neg", premise: "toxic_community", text: "Game with the most toxic lobbies?" },
    { id: "prem-b", pool: "games", matchGroup: "game_title", angle: "neg", premise: "toxic_community", text: "Game with the most toxic fanbase?" },
    { id: "prem-c", pool: "games", matchGroup: "game_title", angle: "pos", text: "Game with the friendliest community?" },
  ];

  const pairs = buildQuestionPairs(items);
  const alternatives = pairs
    .filter((pair) => pair.normalQuestion === items[0]!.text)
    .map((pair) => pair.impostorQuestion);
  expect(alternatives).toEqual([
    "What's your limit for standing on one leg in seconds?",
    "How many seconds can you hold a plank?",
  ]);
  expect(pairs.some((pair) =>
    pair.normalQuestion.trim().toLowerCase() === pair.impostorQuestion.trim().toLowerCase(),
  )).toBe(false);
  expect(pairs.some((pair) =>
    (pair.id.includes("prem-a") && pair.id.includes("prem-b")),
  )).toBe(false);
  expect(pairs.some((pair) =>
    (pair.id.includes("prem-a") && pair.id.includes("prem-c")),
  )).toBe(true);
});

test("actors match selected screen-star prompts, not movie titles or disabled-topic prompts", () => {
  const bothTopics = getBuiltinQuestionPairs(true, "en", ["movies_tv", "friends"]);
  const actorPairs = bothTopics.filter((pair) => pair.id.split(":")[2]?.startsWith("pop-actors-"));
  const partnerIds = new Set(actorPairs.map((pair) => pair.id.split(":")[3]!));
  const friendScreenStars: Readonly<Record<string, true>> = {
    "party-person-10": true,
    "party-person-30": true,
    "party-person-actor-secret": true,
    "party-person-actor-pickup": true,
    "exp-star-01": true,
    "exp-star-02": true,
    "exp-star-03": true,
    "exp-star-04": true,
  };
  expect(actorPairs.length).toBeGreaterThan(2);
  expect([...partnerIds].some((id) => friendScreenStars[id] === true)).toBe(true);
  expect([...partnerIds].every((id) => id.startsWith("pop-actors-") || friendScreenStars[id] === true)).toBe(true);
  expect(partnerIds.has("party-person-29")).toBe(false);
  expect(partnerIds.has("party-person-36")).toBe(false);

  const includesActorFriendPair = (pairs: readonly { id: string }[]) => pairs.some((pair) => {
    const endpoints = pair.id.split(":").slice(2);
    return endpoints.includes("pop-actors-04") && endpoints.includes("party-person-actor-secret");
  });
  expect(includesActorFriendPair(bothTopics)).toBe(true);
  expect(includesActorFriendPair(getBuiltinQuestionPairs(true, "en", ["movies_tv"]))).toBe(false);
  expect(includesActorFriendPair(getBuiltinQuestionPairs(true, "en", ["friends"]))).toBe(false);
});

test("both funeral song prompts can face each other in ordinary music rounds", () => {
  const sincere = "What song would you want played at your funeral?";
  const funny = "What song would be hilarious to play at a funeral?";
  const pairs = getBuiltinQuestionPairs(false, "en", ["music"]);
  expect(pairs.some((pair) => pair.normalQuestion === sincere)).toBe(true);
  expect(pairs.some((pair) => pair.normalQuestion === funny)).toBe(true);
  expect(pairs.some((pair) =>
    (pair.normalQuestion === sincere && pair.impostorQuestion === funny)
    || (pair.normalQuestion === funny && pair.impostorQuestion === sincere),
  )).toBe(true);
});

test("the approved adult counts are playable only with Spicy on", () => {
  const normal = getBuiltinQuestionPairs(false, "en", ["everyday"]);
  const spicy = getBuiltinQuestionPairs(true, "en", ["everyday"]);
  for (const prompt of ["How many sex toys is too many?", "How many condoms would you pack for a weekend away?"]) {
    expect(normal.some((pair) => pair.normalQuestion === prompt || pair.impostorQuestion === prompt)).toBe(false);
    expect(new Set(spicy.filter((pair) => pair.normalQuestion === prompt).map((pair) => pair.impostorQuestion)).size).toBeGreaterThanOrEqual(2);
  }
});

test("custom-only source starts a round from its saved pair", () => {
  const custom = {
    id: "00000000-0000-4000-8000-000000000020",
    normalQuestion: "Favourite fruit?",
    impostorQuestion: "Favourite vegetable?",
  };
  const state = makeParty({
    settings: { visibility: "private", questionRevealMode: "ready", questionSource: "custom" },
    customQuestions: [custom],
  });

  startRound(state, makeContext([0, 1]));

  expect(state.phase).toBe("answering");
  expect(state.round?.normalQuestion).toBe(custom.normalQuestion);
  expect(state.round?.impostorQuestion).toBe(custom.impostorQuestion);
  expect(state.usedQuestionIds).toEqual([custom.id]);
});

test("custom-only source without pairs fails with NO_QUESTIONS without changing party state", () => {
  const state = makeParty({
    settings: { visibility: "private", questionRevealMode: "ready", questionSource: "custom" },
    usedQuestionIds: ["old-question"],
  });
  const error = caughtPartyError(() => startRound(state, makeContext()));

  expect(error.code).toBe("NO_QUESTIONS");
  expect(error.status).toBe(409);
  expect(state.phase).toBe("lobby");
  expect(state.round).toBeNull();
  expect(state.usedQuestionIds).toEqual(["old-question"]);
});

test("a deterministic round gives one player the alternate prompt without leaking secrets", () => {
  const state = makeParty();
  startRound(state, makeContext([0, 0, 2]));

  const round = state.round!;
  const assignedQuestions = PLAYER_IDS.map((playerId) => {
    const snapshot = projectParty(state, playerId, new Set(PLAYER_IDS));
    expect(snapshot.round).not.toHaveProperty("impostorQuestion");
    expect(snapshot.round).not.toHaveProperty("impostorId");
    expect(snapshot.round).not.toHaveProperty("votes");
    return snapshot.round!.privateQuestion;
  });

  expect(round.normalQuestion).not.toBe(round.impostorQuestion);
  expect(assignedQuestions).toEqual([round.normalQuestion, round.normalQuestion, round.impostorQuestion]);
});

test("custom pair edits are host-only, lobby-only, trimmed, and clear the used bag", () => {
  const state = makeParty({ usedQuestionIds: ["previous"] });
  const request: DeferredActionRequest = {
    expectedPhase: "lobby",
    roundId: null,
    action: { type: "add_question", normalQuestion: "  What is your favourite season?  ", impostorQuestion: "  What is your favourite month?  " },
  };

  applyGameAction(state, HOST_ID, request, makeContext());

  expect(state.customQuestions).toHaveLength(1);
  expect(state.customQuestions[0]).toMatchObject({
    normalQuestion: "What is your favourite season?",
    impostorQuestion: "What is your favourite month?",
  });
  expect(state.customQuestions[0]!.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  expect(state.usedQuestionIds).toEqual([]);

  const invalidRequest: DeferredActionRequest = {
    ...request,
    action: { type: "add_question", normalQuestion: " SAME ", impostorQuestion: "same" },
  };
  const error = caughtPartyError(() => applyGameAction(state, HOST_ID, invalidRequest, makeContext()));
  expect(error.code).toBe("VALIDATION_ERROR");
  expect(state.customQuestions).toHaveLength(1);
});
test("custom question pairs are visible only to the host in the lobby", () => {
  const pair = {
    id: "00000000-0000-4000-8000-000000000020",
    normalQuestion: "Favourite fruit?",
    impostorQuestion: "Favourite vegetable?",
  };
  const state = makeParty({ customQuestions: [pair] });

  expect(projectParty(state, HOST_ID, new Set(PLAYER_IDS)).customQuestions).toEqual([pair]);
  expect(projectParty(state, PLAYER_IDS[1]!, new Set(PLAYER_IDS))).not.toHaveProperty("customQuestions");

  startRound(state, makeContext([0, 0, 1]));
  expect(projectParty(state, HOST_ID, new Set(PLAYER_IDS))).not.toHaveProperty("customQuestions");
  expect(projectParty(state, PLAYER_IDS[1]!, new Set(PLAYER_IDS))).not.toHaveProperty("customQuestions");
});

function actionRequest(state: PartyState, action: DeferredActionRequest["action"]): DeferredActionRequest {
  return {
    expectedPhase: state.phase,
    roundId: state.round?.id ?? null,
    action,
  };
}

function apply(state: PartyState, actorId: string, action: DeferredActionRequest["action"], context = makeContext()): void {
  applyGameAction(state, actorId, actionRequest(state, action), context);
}

function makeResultsParty(playerCount: number): PartyState {
  const state = makeParty({
    phase: "results",
    settings: { visibility: "private", questionRevealMode: "ready", questionSource: "custom", roundCount: 5 },
    customQuestions: [{ id: "custom:next", normalQuestion: "Favourite season?", impostorQuestion: "Favourite month?" }],
  });
  const ids = Array.from({ length: playerCount }, (_, index) =>
    PLAYER_IDS[index] ?? `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`);
  const colors: readonly ColorId[] = ["coral", "amber", "mint", "cyan", "blue", "violet"];
  const template = state.players[0]!;
  state.players = ids.map((id, index) => ({
    ...template,
    id,
    sessionHash: String(index + 1).repeat(64),
    name: `Player ${index + 1}`,
    colorId: colors[index]!,
    joinedAt: index,
    connected: true,
    disconnectedAt: null,
  }));
  state.hostId = ids[0]!;
  state.lastRoundNumber = 1;
  state.round = {
    id: "00000000-0000-4000-8000-000000000099",
    number: 1,
    matchRound: 1,
    participants: state.players.map(({ id, name, colorId }) => ({ id, name, colorId })),
    normalQuestion: "Favourite season?",
    impostorQuestion: "Favourite month?",
    impostorId: ids[0]!,
    answers: {},
    readyPlayerIds: [],
    rerollVoterIds: [],
    nextRoundVoterIds: [],
    votes: {},
    questionRevealAt: null,
  };
  return state;
}

function submitAnswers(state: PartyState, context: PartyActionContext): void {
  for (const [index, playerId] of PLAYER_IDS.entries()) {
    apply(state, playerId, { type: "submit_answer", answer: `answer ${index + 1}` }, context);
  }
}

function readyAll(state: PartyState, context: PartyActionContext): void {
  for (const playerId of PLAYER_IDS) {
    apply(state, playerId, { type: "set_ready", ready: true }, context);
  }
}

test("answer submissions mark players ready and preserve answer privacy until the final submission", () => {
  const state = makeParty();
  const context = makeContext([0, 0, 2, 0, 0, 1]);
  startRound(state, context);
  const { normalQuestion, impostorQuestion } = state.round!;
  apply(state, PLAYER_IDS[0], { type: "submit_answer", answer: "answer 1" }, context);
  apply(state, PLAYER_IDS[1], { type: "submit_answer", answer: "answer 2" }, context);
  expect(state.phase).toBe("answering");

  for (const [index, playerId] of PLAYER_IDS.entries()) {
    const snapshot = projectParty(state, playerId, new Set(PLAYER_IDS));
    expect(snapshot.phase).toBe("answering");
    expect(snapshot.round?.myAnswer).toBe(index < 2 ? `answer ${index + 1}` : null);
    expect(snapshot.round).not.toHaveProperty("answers");
    expect(snapshot.players.map((player) => player.isReady)).toEqual([true, true, false]);
  }

  apply(state, PLAYER_IDS[2], { type: "submit_answer", answer: "answer 3" }, context);
  expect(state.phase).toBe("answers");
  expect(state.round?.readyPlayerIds).toEqual([]);
  expect(caughtPartyError(() => apply(state, PLAYER_IDS[0]!, { type: "vote_reroll" }, context)).code).toBe("FORBIDDEN");
  expect(caughtPartyError(() => apply(state, PLAYER_IDS[0]!, { type: "next_round" }, context)).code).toBe("FORBIDDEN");

  for (const playerId of PLAYER_IDS) {
    const snapshot = projectParty(state, playerId, new Set(PLAYER_IDS));
    const round = snapshot.round!;
    expect(Object.keys(round).sort()).toEqual([
      "answerDeadlineAt", "answers", "canVote", "id", "isSpicy", "matchRound", "myAnswer", "myNextRoundVote", "myRerollVote", "myVote", "nextRoundThreshold", "nextRoundVotes", "number", "participants", "privateQuestion", "questionRevealAt", "rerollThreshold", "rerollVotes", "totalRounds", "voteDeadlineAt",
    ]);
    expect(round.answers).toEqual({
      [PLAYER_IDS[0]]: "answer 1",
      [PLAYER_IDS[1]]: "answer 2",
      [PLAYER_IDS[2]]: "answer 3",
    });
    expect(round).not.toHaveProperty("normalQuestion");
    expect(round).not.toHaveProperty("impostorQuestion");
    expect(round).not.toHaveProperty("impostorId");
    expect(round).not.toHaveProperty("votes");
  }


  readyAll(state, context);
  expect(state.phase).toBe("voting");
  for (const playerId of PLAYER_IDS) {
    const round = projectParty(state, playerId, new Set(PLAYER_IDS)).round!;
    expect(Object.keys(round).sort()).toEqual([
      "answerDeadlineAt", "answers", "canVote", "id", "isSpicy", "matchRound", "myAnswer", "myNextRoundVote", "myRerollVote", "myVote", "nextRoundThreshold", "nextRoundVotes", "normalQuestion", "number", "participants", "privateQuestion", "questionRevealAt", "rerollThreshold", "rerollVotes", "totalRounds", "voteDeadlineAt",
    ]);
    expect(round.normalQuestion).toBe(normalQuestion);
    expect(round.myVote).toBeNull();
    expect(round).not.toHaveProperty("votes");
    expect(round).not.toHaveProperty("impostorId");
    expect(projectParty(state, playerId, new Set(PLAYER_IDS)).players.every((player) => !player.hasVoted)).toBe(true);
  }

  // PLAYER_IDS[2] is the impostor in this deterministic round.
  expect(caughtPartyError(() => apply(state, PLAYER_IDS[2]!, { type: "vote", targetPlayerId: PLAYER_IDS[0]! }, context)).code).toBe("FORBIDDEN");

  apply(state, PLAYER_IDS[0]!, { type: "vote", targetPlayerId: PLAYER_IDS[1]! }, context);
  expect(projectParty(state, PLAYER_IDS[0]!, new Set(PLAYER_IDS)).round!.myVote).toBe(PLAYER_IDS[1]);
  expect(projectParty(state, PLAYER_IDS[0]!, new Set(PLAYER_IDS)).round!).not.toHaveProperty("votes");
  const nonVoterRound = projectParty(state, PLAYER_IDS[1]!, new Set(PLAYER_IDS)).round!;
  expect(nonVoterRound.myVote).toBeNull();
  expect(nonVoterRound).not.toHaveProperty("votes");

  apply(state, PLAYER_IDS[1]!, { type: "vote", targetPlayerId: PLAYER_IDS[2]! }, context);
  expect(state.phase).toBe("voting");
  expect(state.round?.voteDeadlineAt).toBe(context.now + 5_000);
  expect(advanceGameDeadline(state, { ...context, now: context.now + 4_999 })).toBe(false);
  expect(advanceGameDeadline(state, { ...context, now: context.now + 5_000 })).toBe(true);
  expect(state.phase).toBe("results");
  for (const playerId of PLAYER_IDS) {
    const round = projectParty(state, playerId, new Set(PLAYER_IDS)).round!;
    expect(Object.keys(round).sort()).toEqual([
      "answerDeadlineAt", "answers", "canVote", "id", "impostorId", "impostorQuestion", "isSpicy", "matchRound", "myAnswer", "myNextRoundVote", "myRerollVote", "myVote", "nextRoundThreshold", "nextRoundVotes", "normalQuestion",
      "number", "participants", "privateQuestion", "questionRevealAt", "rerollThreshold", "rerollVotes", "roundPoints", "totalRounds", "voteDeadlineAt", "votes",
    ]);
    expect(round.participants.map((participant) => participant.id)).toEqual([...PLAYER_IDS]);
    expect(round.impostorQuestion).toBe(impostorQuestion);
    expect(round.impostorId).toBe(PLAYER_IDS[2]);
    expect(round.votes).toEqual({
      [PLAYER_IDS[0]]: PLAYER_IDS[1],
      [PLAYER_IDS[1]]: PLAYER_IDS[2],
    });
  }

  const nextRound = structuredClone(state);
  apply(nextRound, PLAYER_IDS[1], { type: "next_round" }, context);
  expect(nextRound.phase).toBe("results");
  expect(nextRound.round?.nextRoundVoterIds).toEqual([PLAYER_IDS[1]]);
  expect(projectParty(nextRound, PLAYER_IDS[1], new Set(PLAYER_IDS)).round).toMatchObject({
    nextRoundVotes: 1,
    nextRoundThreshold: 2,
    myNextRoundVote: true,
  });
  apply(nextRound, PLAYER_IDS[2], { type: "next_round" }, context);
  expect(nextRound.phase).toBe("answering");
  expect(nextRound.round?.id).not.toBe(state.round?.id);
  expect(nextRound.round?.number).toBe(2);
  expect(nextRound.round?.answers).toEqual({});
  expect(nextRound.round?.votes).toEqual({});
  expect(nextRound.round?.readyPlayerIds).toEqual([]);
  expect(nextRound.round?.rerollVoterIds).toEqual([]);
  expect(nextRound.round?.nextRoundVoterIds).toEqual([]);
  expect(nextRound.usedQuestionIds).toHaveLength(2);

  expect(caughtPartyError(() => apply(state, PLAYER_IDS[1], { type: "return_to_lobby" }, context)).code).toBe("FORBIDDEN");
  apply(state, HOST_ID, { type: "return_to_lobby" }, context);
  expect(state.phase).toBe("lobby");
  expect(state.round).toBeNull();
});

test("answer submission locks the answer and marks the player ready", () => {
  const state = makeParty();
  const context = makeContext([0, 0, 1]);
  startRound(state, context);

  expect(caughtPartyError(() => apply(state, PLAYER_IDS[0], { type: "set_ready", ready: true }, context)).code).toBe("NOT_READY");
  expect(caughtPartyError(() => apply(state, PLAYER_IDS[0], { type: "submit_answer", answer: " \n " }, context)).code).toBe("VALIDATION_ERROR");
  expect(caughtPartyError(() => apply(state, PLAYER_IDS[0], { type: "submit_answer", answer: "one\ntwo" }, context)).code).toBe("VALIDATION_ERROR");
  expect(caughtPartyError(() => apply(state, PLAYER_IDS[0], { type: "submit_answer", answer: "one\u2028two" }, context)).code).toBe("VALIDATION_ERROR");
  expect(caughtPartyError(() => apply(state, PLAYER_IDS[0], { type: "submit_answer", answer: "one\u2029two" }, context)).code).toBe("VALIDATION_ERROR");
  expect(caughtPartyError(() => apply(state, PLAYER_IDS[0], { type: "submit_answer", answer: "x".repeat(81) }, context)).code).toBe("VALIDATION_ERROR");
  apply(state, PLAYER_IDS[0], { type: "submit_answer", answer: "x".repeat(80) }, context);
  expect(state.round!.answers[PLAYER_IDS[0]]).toHaveLength(80);
  expect(state.round!.readyPlayerIds).toEqual([PLAYER_IDS[0]]);
  expect(caughtPartyError(() => apply(state, PLAYER_IDS[0], { type: "submit_answer", answer: "edited" }, context)).code).toBe("NOT_READY");
  apply(state, PLAYER_IDS[0], { type: "set_ready", ready: false }, context);
  expect(state.round!.readyPlayerIds).toEqual([]);
  apply(state, PLAYER_IDS[0], { type: "submit_answer", answer: "edited answer" }, context);
  expect(state.round!.answers[PLAYER_IDS[0]]).toBe("edited answer");
  expect(state.round!.readyPlayerIds).toEqual([PLAYER_IDS[0]]);

  apply(state, PLAYER_IDS[1], { type: "submit_answer", answer: "  first answer  " }, context);
  expect(state.round!.answers[PLAYER_IDS[1]]).toBe("first answer");
  expect(state.round!.readyPlayerIds).toEqual([PLAYER_IDS[0], PLAYER_IDS[1]]);
  expect(state.phase).toBe("answering");
});

test("auto reveal observes the exact persisted deadline and still requires the voting gate", () => {
  const state = makeParty({
    settings: { visibility: "private", questionRevealMode: "auto", questionSource: "builtin" },
  });
  const context = makeContext([0, 0, 0, 0]);
  startRound(state, context);
  submitAnswers(state, context);

  expect(state.phase).toBe("answers");
  expect(state.round?.questionRevealAt).toBe(context.now + 8_000);
  expect(caughtPartyError(() => apply(state, HOST_ID, { type: "set_ready", ready: true }, context)).code).toBe("FORBIDDEN");
  expect(advanceGameDeadline(state, { ...context, now: context.now + 7_999 })).toBe(false);
  expect(state.phase).toBe("answers");
  expect(projectParty(state, HOST_ID, new Set(PLAYER_IDS)).round).not.toHaveProperty("normalQuestion");
  expect(advanceGameDeadline(state, { ...context, now: context.now + 8_000 })).toBe(true);
  expect(state.phase).toBe("voting");
  expect(state.round?.readyPlayerIds).toEqual([]);
  expect(state.round?.questionRevealAt).toBeNull();
  expect(projectParty(state, HOST_ID, new Set(PLAYER_IDS)).round).toHaveProperty("normalQuestion");
});

test("stale requests are rejected before phase authorization and duplicate votes never overwrite", () => {
  const state = makeParty();
  const context = makeContext([0, 0, 0, 0]);
  startRound(state, context);
  const staleError = caughtPartyError(() => applyGameAction(
    state,
    PLAYER_IDS[1]!,
    { expectedPhase: "lobby", roundId: null, action: { type: "return_to_lobby" } },
    context,
  ));
  expect(staleError.code).toBe("STALE_ACTION");

  apply(state, PLAYER_IDS[0], { type: "submit_answer", answer: "answer 1" }, context);
  apply(state, PLAYER_IDS[1], { type: "submit_answer", answer: "answer 2" }, context);
  const finalAnswerRequest = actionRequest(state, { type: "submit_answer", answer: "answer 3" });
  applyGameAction(state, PLAYER_IDS[2]!, finalAnswerRequest, context);
  expect(state.phase).toBe("answers");
  expect(caughtPartyError(() => applyGameAction(state, PLAYER_IDS[2]!, finalAnswerRequest, context)).code).toBe("STALE_ACTION");
  readyAll(state, context);
  const firstTarget = PLAYER_IDS[2]!;
  const replacementTarget = PLAYER_IDS[0]!;
  expect(caughtPartyError(() => apply(state, PLAYER_IDS[0], { type: "vote", targetPlayerId: firstTarget }, context)).code).toBe("FORBIDDEN");
  apply(state, PLAYER_IDS[1], { type: "vote", targetPlayerId: firstTarget }, context);
  expect(state.round!.votes[PLAYER_IDS[1]]).toBe(firstTarget);
  apply(state, PLAYER_IDS[1], { type: "vote", targetPlayerId: replacementTarget }, context);
  expect(state.round!.votes[PLAYER_IDS[1]]).toBe(replacementTarget);
  expect(caughtPartyError(() => apply(state, PLAYER_IDS[1], { type: "vote", targetPlayerId: PLAYER_IDS[1]! }, context)).code).toBe("INVALID_VOTE");
  expect(caughtPartyError(() => apply(state, PLAYER_IDS[1], { type: "vote", targetPlayerId: "00000000-0000-4000-8000-000000000099" }, context)).code).toBe("INVALID_VOTE");
  expect(caughtPartyError(() => apply(state, PLAYER_IDS[0], { type: "set_ready", ready: true }, context)).code).toBe("FORBIDDEN");
});

test("custom question pairs can be edited and deleted without stale bag entries", () => {
  const pair = {
    id: "00000000-0000-4000-8000-000000000020",
    normalQuestion: "Favourite fruit?",
    impostorQuestion: "Favourite vegetable?",
  };
  const state = makeParty({ customQuestions: [pair], usedQuestionIds: [pair.id] });
  const edit = {
    type: "edit_question" as const,
    questionId: pair.id,
    normalQuestion: "  What is your favourite season?  ",
    impostorQuestion: "  What is your favourite month?  ",
  };

  expect(caughtPartyError(() => apply(state, PLAYER_IDS[1]!, edit)).code).toBe("FORBIDDEN");
  expect(state.customQuestions[0]).toEqual(pair);

  apply(state, HOST_ID, edit);
  expect(state.customQuestions[0]).toMatchObject({
    normalQuestion: "What is your favourite season?",
    impostorQuestion: "What is your favourite month?",
  });
  expect(state.usedQuestionIds).toEqual([]);

  state.usedQuestionIds = [pair.id];
  apply(state, HOST_ID, { type: "delete_question", questionId: pair.id });
  expect(state.customQuestions).toEqual([]);
  expect(state.usedQuestionIds).toEqual([]);
  expect(caughtPartyError(() => apply(state, HOST_ID, { type: "delete_question", questionId: pair.id })).code).toBe("VALIDATION_ERROR");
});

test("answer timer deadline advances answering to answers and fills missing answers", () => {
  const state = makeParty({
    settings: { visibility: "private", questionRevealMode: "ready", questionSource: "builtin", answerTimeSeconds: 30 },
  });
  const context = makeContext([0, 0, 0, 0]);
  startRound(state, context);
  expect(state.round?.answerDeadlineAt).toBe(context.now + 30_000);

  apply(state, PLAYER_IDS[0], { type: "submit_answer", answer: "early answer" }, context);
  expect(advanceGameDeadline(state, { ...context, now: context.now + 31_999 })).toBe(false);
  expect(state.phase).toBe("answering");

  expect(advanceGameDeadline(state, { ...context, now: context.now + 32_000 })).toBe(true);
  expect(state.phase).toBe("answers");
  expect(state.round?.answerDeadlineAt).toBeNull();
  expect(state.round?.answers[PLAYER_IDS[0]]).toBe("early answer");
  expect(state.round?.answers[PLAYER_IDS[1]]).toBe("—");
  expect(state.round?.answers[PLAYER_IDS[2]]).toBe("—");
});

test("normal questions do not repeat across rounds while impostor questions can repeat", () => {
  const customQuestions = [
    { id: "00000000-0000-4000-8000-000000000031", normalQuestion: "Shared normal", impostorQuestion: "Shared impostor" },
    { id: "00000000-0000-4000-8000-000000000032", normalQuestion: "Shared normal", impostorQuestion: "Different impostor" },
    { id: "00000000-0000-4000-8000-000000000033", normalQuestion: "Fresh normal", impostorQuestion: "Shared impostor" },
  ];
  const state = makeParty({
    settings: { visibility: "private", questionRevealMode: "ready", questionSource: "custom" },
    customQuestions,
  });
  const context = makeContext([0, 0, 0, 0]);
  startRound(state, context);
  expect(state.round?.normalQuestion).toBe("Shared normal");

  apply(state, HOST_ID, { type: "vote_reroll" }, context);
  apply(state, PLAYER_IDS[1]!, { type: "vote_reroll" }, context);
  expect(state.round?.normalQuestion).toBe("Fresh normal");
  expect(state.round?.impostorQuestion).toBe("Shared impostor");
});

test("scoring awards +1 to crewmates who catch the impostor and +1 to the impostor per fooled crewmate", () => {
  const state = makeParty();
  const context = makeContext([0, 0, 0, 0]);
  startRound(state, context);
  submitAnswers(state, context);
  readyAll(state, context);

  // PLAYER_IDS[0] is the impostor (randomIndex = 0) and cannot vote.
  // PLAYER_IDS[1] votes for impostor (+1 to PLAYER_IDS[1]).
  // PLAYER_IDS[2] votes for PLAYER_IDS[1] (+1 to impostor PLAYER_IDS[0]).
  apply(state, PLAYER_IDS[1], { type: "vote", targetPlayerId: PLAYER_IDS[0] }, context);
  apply(state, PLAYER_IDS[2], { type: "vote", targetPlayerId: PLAYER_IDS[1] }, context);
  expect(state.round?.voteDeadlineAt).toBe(context.now + 5_000);
  expect(advanceGameDeadline(state, { ...context, now: context.now + 5_000 })).toBe(true);

  expect(state.phase).toBe("results");
  expect(state.round?.roundPoints).toEqual({
    [PLAYER_IDS[0]]: 1,
    [PLAYER_IDS[1]]: 1,
    [PLAYER_IDS[2]]: 0,
  });
  const snapshot = projectParty(state, PLAYER_IDS[0], new Set(PLAYER_IDS));
  expect(snapshot.players.map((p) => p.score)).toEqual([1, 1, 0]);
});

test("roundCount limits match rounds and starting from lobby resets matchRound and scores", () => {
  const state = makeParty({
    settings: { visibility: "private", questionRevealMode: "ready", questionSource: "builtin", roundCount: 2 },
  });
  const context = makeContext(Array(12).fill(0));
  startRound(state, context);
  expect(projectParty(state, PLAYER_IDS[0], new Set(PLAYER_IDS)).round?.matchRound).toBe(1);
  expect(projectParty(state, PLAYER_IDS[0], new Set(PLAYER_IDS)).round?.totalRounds).toBe(2);

  submitAnswers(state, context);
  readyAll(state, context);
  apply(state, PLAYER_IDS[1], { type: "vote", targetPlayerId: PLAYER_IDS[0] }, context);
  apply(state, PLAYER_IDS[2], { type: "vote", targetPlayerId: PLAYER_IDS[0] }, context);
  advanceGameDeadline(state, { ...context, now: context.now + 5_000 });

  for (const playerId of PLAYER_IDS.slice(0, 2)) apply(state, playerId, { type: "next_round" }, context);
  expect(state.round?.matchRound).toBe(2);
  submitAnswers(state, context);
  readyAll(state, context);
  apply(state, PLAYER_IDS[1], { type: "vote", targetPlayerId: PLAYER_IDS[0] }, context);
  apply(state, PLAYER_IDS[2], { type: "vote", targetPlayerId: PLAYER_IDS[0] }, context);
  advanceGameDeadline(state, { ...context, now: context.now + 5_000 });

  expect(caughtPartyError(() => apply(state, HOST_ID, { type: "next_round" }, context)).code).toBe("FORBIDDEN");
  apply(state, HOST_ID, { type: "return_to_lobby" }, context);
  startRound(state, context);
  expect(state.round?.matchRound).toBe(1);
  expect(state.players.every((player) => (player.score ?? 0) === 0)).toBe(true);
});

test("save_draft preserves typed answers when the answer timer expires without locking in", () => {
  const state = makeParty({
    settings: { visibility: "private", questionRevealMode: "ready", questionSource: "builtin", answerTimeSeconds: 30 },
  });
  const context = makeContext([0, 0, 0]);
  startRound(state, context);

  apply(state, PLAYER_IDS[0], { type: "save_draft", answer: "  draft text  " }, context);
  expect(state.round?.readyPlayerIds).toEqual([]);
  expect(state.round?.answers[PLAYER_IDS[0]]).toBe("draft text");

  expect(advanceGameDeadline(state, { ...context, now: context.now + 32_000 })).toBe(true);
  expect(state.phase).toBe("answers");
  expect(state.round?.answers[PLAYER_IDS[0]]).toBe("draft text");
  expect(state.round?.answers[PLAYER_IDS[1]]).toBe("—");
});

test("vote_reroll toggles and rerolls on a strict majority", () => {
  const state = makeParty();
  const context = makeContext([0, 0, 0, 1, 0, 0]);
  startRound(state, context);
  const firstQuestion = state.round!.normalQuestion;

  apply(state, PLAYER_IDS[0], { type: "vote_reroll" }, context);
  expect(state.round?.rerollVoterIds).toEqual([PLAYER_IDS[0]]);
  expect(state.round?.normalQuestion).toBe(firstQuestion);

  // Toggle off and back on
  apply(state, PLAYER_IDS[0], { type: "vote_reroll" }, context);
  expect(state.round?.rerollVoterIds).toEqual([]);
  apply(state, PLAYER_IDS[0], { type: "vote_reroll" }, context);

  // The strict majority (2 votes for 3 players) triggers reroll while keeping firstQuestion tracked.
  apply(state, PLAYER_IDS[1], { type: "vote_reroll" }, context);
  expect(state.round?.normalQuestion).not.toBe(firstQuestion);
  expect(state.usedNormalQuestions).toContain(firstQuestion);
  expect(state.round?.rerollVoterIds).toEqual([]);
});

test("a reroll majority can replace the prompt while a member reconnects", () => {
  const state = makeParty();
  const context = makeContext([0, 0, 0, 1, 0, 0]);
  startRound(state, context);
  const firstQuestion = state.round!.normalQuestion;

  const disconnectedPlayerId = PLAYER_IDS[2]!;
  const disconnectedPlayer = state.players.find((player) => player.id === disconnectedPlayerId)!;
  disconnectedPlayer.connected = false;
  disconnectedPlayer.disconnectedAt = context.now;
  const disconnectedContext = {
    ...context,
    connectedIds: new Set(PLAYER_IDS.filter((playerId) => playerId !== disconnectedPlayerId)),
  };

  apply(state, PLAYER_IDS[0], { type: "vote_reroll" }, disconnectedContext);
  apply(state, PLAYER_IDS[1], { type: "vote_reroll" }, disconnectedContext);

  expect(state.phase).toBe("answering");
  expect(state.round!.normalQuestion).not.toBe(firstQuestion);
  expect(state.round?.rerollVoterIds).toEqual([]);
  expect(state.players.find((player) => player.id === disconnectedPlayerId)?.connected).toBe(false);
});

test("same-room pauses after the last flip before sharing the question, then admits voters individually", () => {
  const state = makeParty({
    settings: { visibility: "private", questionRevealMode: "auto", questionSource: "custom", playMode: "same_room" },
    customQuestions: [{ id: "custom:one", normalQuestion: "Favourite season?", impostorQuestion: "Favourite month?" }],
  });
  const context = makeContext([0, 0]);
  startRound(state, context);
  expect(state.round?.impostorId).toBe(HOST_ID);

  submitAnswers(state, context);

  expect(state.phase).toBe("answers");
  expect(state.settings.questionRevealMode).toBe("auto");
  expect(state.round?.questionRevealAt).toBeNull();
  expect(advanceGameDeadline(state, { ...context, now: context.now + 60_000 })).toBe(false);
  for (const playerId of PLAYER_IDS) {
    const snapshot = projectParty(state, playerId, context.connectedIds);
    expect(snapshot.round).not.toHaveProperty("answers");
    expect(snapshot.round).not.toHaveProperty("normalQuestion");
    expect(snapshot.round?.canVote).toBe(false);
  }

  const [impostor, firstVoter, secondVoter] = PLAYER_IDS;
  const flip = { type: "set_ready", ready: true } as const;
  const undo = { type: "set_ready", ready: false } as const;
  const vote = { type: "vote", targetPlayerId: impostor } as const;
  const firstFlipRequest = actionRequest(state, flip);
  apply(state, firstVoter, flip, context);
  apply(state, firstVoter, flip, context);
  expect(caughtPartyError(() => apply(state, firstVoter, undo, context)).code).toBe("FORBIDDEN");
  apply(state, secondVoter, flip, context);
  expect(state.phase).toBe("answers");
  expect(state.round?.questionRevealAt).toBeNull();
  apply(state, impostor, flip, context);
  const revealAt = context.now + 2_000;
  expect(state.round?.questionRevealAt).toBe(revealAt);
  const beforeReveal = { ...context, now: revealAt - 1 };
  applyGameAction(state, firstVoter, firstFlipRequest, beforeReveal);
  expect(state.round?.questionRevealAt).toBe(revealAt);
  expect(advanceGameDeadline(state, beforeReveal)).toBe(false);
  expect(state.phase).toBe("answers");
  for (const [index, playerId] of PLAYER_IDS.entries()) {
    const snapshot = projectParty(state, playerId, context.connectedIds);
    expect(snapshot.players.every((player) => player.isReady)).toBe(true);
    expect(snapshot.round?.myAnswer).toBe(`answer ${index + 1}`);
    expect(snapshot.round).not.toHaveProperty("answers");
    expect(snapshot.round).not.toHaveProperty("normalQuestion");
    expect(snapshot.round?.canVote).toBe(false);
  }
  const prematureContinue = { ...firstFlipRequest, expectedPhase: "question" } as const;
  expect(caughtPartyError(() => applyGameAction(state, firstVoter, prematureContinue, beforeReveal)).code).toBe("STALE_ACTION");
  context.now = revealAt;
  expect(advanceGameDeadline(state, context)).toBe(true);
  expect(state.phase).toBe("question");
  expect(state.round?.questionRevealAt).toBeNull();

  for (const playerId of PLAYER_IDS) {
    const snapshot = projectParty(state, playerId, context.connectedIds);
    expect(snapshot.players.every((player) => !player.isReady)).toBe(true);
    expect(snapshot.round).not.toHaveProperty("answers");
    expect(snapshot.round?.normalQuestion).toBe("Favourite season?");
    expect(snapshot.round?.canVote).toBe(false);
  }
  expect(caughtPartyError(() => apply(state, firstVoter, undo, context)).code).toBe("FORBIDDEN");
  expect(caughtPartyError(() => apply(state, firstVoter, vote, context)).code).toBe("FORBIDDEN");
  expect(caughtPartyError(() => applyGameAction(state, firstVoter, firstFlipRequest, context)).code).toBe("STALE_ACTION");

  const secondTapRequest = actionRequest(state, flip);
  applyGameAction(state, firstVoter, secondTapRequest, context);
  applyGameAction(state, firstVoter, secondTapRequest, context);
  expect(state.phase).toBe("voting");
  expect(caughtPartyError(() => apply(state, firstVoter, undo, context)).code).toBe("FORBIDDEN");
  expect(caughtPartyError(() => apply(state, secondVoter, vote, context)).code).toBe("NOT_READY");
  expect(caughtPartyError(() => apply(state, firstVoter, { type: "vote", targetPlayerId: firstVoter }, context)).code).toBe("INVALID_VOTE");
  const firstBoard = projectParty(state, firstVoter, context.connectedIds).round;
  expect(firstBoard?.answers).toEqual({ [impostor]: "answer 1", [secondVoter]: "answer 3" });
  expect(firstBoard?.myAnswer).toBe("answer 2");
  expect(firstBoard?.canVote).toBe(true);
  const waiting = projectParty(state, secondVoter, context.connectedIds).round;
  expect(waiting).not.toHaveProperty("answers");
  expect(waiting?.normalQuestion).toBe("Favourite season?");
  expect(waiting?.canVote).toBe(false);
  apply(state, firstVoter, vote, context);
  expect(advanceGameDeadline(state, { ...context, now: context.now + 60_000 })).toBe(false);

  applyGameAction(state, secondVoter, secondTapRequest, context);
  apply(state, impostor, flip, context);
  const impostorRound = projectParty(state, impostor, context.connectedIds).round;
  expect(impostorRound?.answers).toEqual({ [firstVoter]: "answer 2", [secondVoter]: "answer 3" });
  expect(impostorRound?.canVote).toBe(false);
  expect(caughtPartyError(() => apply(state, impostor, { type: "vote", targetPlayerId: firstVoter }, context)).code).toBe("FORBIDDEN");
  apply(state, secondVoter, vote, context);
  expect(advanceGameDeadline(state, { ...context, now: context.now + 5_000 })).toBe(true);
  expect(state.phase).toBe("results");
  for (const playerId of PLAYER_IDS) {
    const snapshot = projectParty(state, playerId, context.connectedIds);
    expect(snapshot.round?.answers).toEqual({
      [PLAYER_IDS[0]]: "answer 1",
      [PLAYER_IDS[1]]: "answer 2",
      [PLAYER_IDS[2]]: "answer 3",
    });
    expect(snapshot.round?.canVote).toBe(playerId !== HOST_ID);
  }
});

test("same-room answer timeouts do not start an automatic reveal timer", () => {
  const state = makeParty({
    settings: { visibility: "private", questionRevealMode: "auto", questionSource: "custom", playMode: "same_room", answerTimeSeconds: 10 },
    customQuestions: [{ id: "custom:one", normalQuestion: "Favourite season?", impostorQuestion: "Favourite month?" }],
  });
  const context = makeContext([0, 0]);
  startRound(state, context);
  apply(state, PLAYER_IDS[1], { type: "submit_answer", answer: "Already answered" }, context);

  expect(advanceGameDeadline(state, { ...context, now: state.round!.answerDeadlineAt! + 1_999 })).toBe(false);
  expect(advanceGameDeadline(state, { ...context, now: state.round!.answerDeadlineAt! + 2_000 })).toBe(true);
  expect(state.phase).toBe("answers");
  expect(state.round?.questionRevealAt).toBeNull();
  expect(state.round?.answers[PLAYER_IDS[0]]).toBe("—");
  expect(advanceGameDeadline(state, { ...context, now: context.now + 300_000 })).toBe(false);
  expect(state.phase).toBe("answers");

  const flipContext = { ...context, now: context.now + 300_000 };
  readyAll(state, flipContext);
  expect(state.phase).toBe("answers");
  expect(state.round?.questionRevealAt).toBe(flipContext.now + 2_000);
});
test("reroll thresholds are strict majorities for 3 through 8 participants", () => {
  const cases = [[3, 2], [4, 3], [5, 3], [6, 4], [7, 4], [8, 5]] as const;
  for (const [participantCount, expectedThreshold] of cases) {
    const state = makeParty({ phase: "answering" });
    const participantIds = Array.from({ length: participantCount }, (_, index) =>
      PLAYER_IDS[index] ?? `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`);
    state.round = {
      id: "00000000-0000-4000-8000-000000000099",
      number: 1,
      participants: participantIds.map((id, index) => ({
        id,
        name: `Player ${index + 1}`,
        colorId: PLAYER_COLORS[index % PLAYER_COLORS.length]!,
      })),
      normalQuestion: "Normal question?",
      impostorQuestion: "Odd question?",
      impostorId: HOST_ID,
      answers: {},
      readyPlayerIds: [],
      votes: {},
      questionRevealAt: null,
    };

    expect(projectParty(state, HOST_ID, new Set(PLAYER_IDS)).round?.rerollThreshold).toBe(expectedThreshold);
  }
});

test("vote_reroll reaches its strict majority from three through six players", () => {
  const cases = [[3, 2], [4, 3], [5, 3], [6, 4]] as const;
  const colors: ColorId[] = ["coral", "amber", "mint", "cyan", "blue", "violet"];
  const customQuestions = [
    { id: "custom:one", normalQuestion: "Normal one?", impostorQuestion: "Odd one?" },
    { id: "custom:two", normalQuestion: "Normal two?", impostorQuestion: "Odd two?" },
  ];

  for (const [playerCount, threshold] of cases) {
    const state = makeParty({
      settings: { visibility: "private", questionRevealMode: "ready", questionSource: "custom" },
      customQuestions,
    });
    const playerIds = Array.from({ length: playerCount }, (_, index) =>
      PLAYER_IDS[index] ?? `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`);
    const template = state.players[0]!;
    state.players = playerIds.map((id, index) => ({
      ...template,
      id,
      sessionHash: String(index + 1).repeat(64),
      name: `Player ${index + 1}`,
      colorId: colors[index]!,
      joinedAt: index,
      connected: true,
      disconnectedAt: null,
    }));
    const context = makeContext([0, 0, 0, 0]);
    context.connectedIds = new Set(playerIds);
    startRound(state, context);
    const originalRoundId = state.round!.id;

    for (const playerId of playerIds.slice(0, threshold - 1)) {
      apply(state, playerId, { type: "vote_reroll" }, context);
      expect(state.round?.id).toBe(originalRoundId);
    }
    expect(state.round?.rerollVoterIds).toHaveLength(threshold - 1);
    apply(state, playerIds[threshold - 1]!, { type: "vote_reroll" }, context);
    expect(state.round?.id).not.toBe(originalRoundId);
    expect(state.round?.rerollVoterIds).toEqual([]);
  }
});

test("next-round thresholds start on a strict majority of current members", () => {
  for (let playerCount = MIN_PLAYERS; playerCount <= MAX_PLAYERS; playerCount += 1) {
    const state = makeResultsParty(playerCount);
    const playerIds = state.players.map((player) => player.id);
    const threshold = Math.floor(playerCount / 2) + 1;
    const context = { ...makeContext([0, 0]), connectedIds: new Set(playerIds) };

    expect(projectParty(state, playerIds[0]!, context.connectedIds).round?.nextRoundThreshold).toBe(threshold);
    for (let index = 0; index < threshold - 1; index += 1) {
      apply(state, playerIds[index]!, { type: "next_round" }, context);
      expect(state.phase).toBe("results");
    }
    apply(state, playerIds[threshold - 1]!, { type: "next_round" }, context);
    expect(state.phase).toBe("answering");
    expect(state.round?.matchRound).toBe(2);
    expect(state.round?.nextRoundVoterIds).toEqual([]);
  }
});

test("next-round majority tolerates a disconnected minority but rejects a disconnected voter", () => {
  const state = makeResultsParty(4);
  const playerIds = state.players.map((player) => player.id);
  const disconnected = state.players[3]!;
  disconnected.connected = false;
  disconnected.disconnectedAt = 1234;
  const connectedIds = new Set(playerIds.slice(0, 3));
  const context = { ...makeContext([0, 0]), connectedIds };

  expect(projectParty(state, playerIds[0]!, connectedIds).round?.nextRoundThreshold).toBe(3);
  apply(state, playerIds[0]!, { type: "next_round" }, context);
  apply(state, playerIds[1]!, { type: "next_round" }, context);
  expect(state.phase).toBe("results");
  apply(state, playerIds[2]!, { type: "next_round" }, context);
  expect(state.phase).toBe("answering");
  expect(state.round?.participants).toHaveLength(4);

  const disconnectedVoterState = makeResultsParty(3);
  const disconnectedVoterContext = {
    ...makeContext(),
    connectedIds: new Set(PLAYER_IDS.slice(0, 2)),
  };
  const error = caughtPartyError(() =>
    applyGameAction(
      disconnectedVoterState,
      PLAYER_IDS[2],
      actionRequest(disconnectedVoterState, { type: "next_round" }),
      disconnectedVoterContext,
    ),
  );
  expect(error.code).toBe("NOT_READY");
  expect(disconnectedVoterState.round?.nextRoundVoterIds).toEqual([]);
});

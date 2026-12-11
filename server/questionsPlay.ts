import {
  APP_VERSION,
  QUESTION_TOPIC_LIST,
  type QuestionPair,
  type QuestionTopicId,
} from "../shared/protocol";

interface PlayQuestionPair extends QuestionPair {
  topic: QuestionTopicId;
}

const PLAY_PAIRS: readonly PlayQuestionPair[] = [
  { id: "play:animals:mascot", topic: "animals", normalQuestion: "Which animal would make the best mascot for a hiking club?", impostorQuestion: "Which animal would make the best mascot for a swimming club?" },
  { id: "play:animals:neighbor", topic: "animals", normalQuestion: "Which animal would be the most surprising house guest?", impostorQuestion: "Which animal would be the most surprising neighbor?" },
  { id: "play:animals:treasure", topic: "animals", normalQuestion: "Which animal would be best at finding a hidden snack?", impostorQuestion: "Which animal would be best at finding a hidden toy?" },
  { id: "play:animals:travel", topic: "animals", normalQuestion: "Which animal would make the calmest travel companion?", impostorQuestion: "Which animal would make the funniest travel companion?" },

  { id: "play:movies_tv:movie-night", topic: "movies_tv", normalQuestion: "Which movie would you recommend for a family movie night?", impostorQuestion: "Which movie would you rewatch on a rainy day?" },
  { id: "play:movies_tv:scenes", topic: "movies_tv", normalQuestion: "Which movie has the most memorable opening scene?", impostorQuestion: "Which movie has the most memorable ending?" },
  { id: "play:movies_tv:character", topic: "movies_tv", normalQuestion: "Which fictional character would be fun to meet at a café?", impostorQuestion: "Which fictional character would be fun to travel with?" },
  { id: "play:movies_tv:setting", topic: "movies_tv", normalQuestion: "What movie has the most colorful setting?", impostorQuestion: "What movie has the most imaginative setting?" },

  { id: "play:games:teach", topic: "games", normalQuestion: "Which board game is easiest to teach a new group?", impostorQuestion: "Which card game is easiest to teach a new group?" },
  { id: "play:games:world", topic: "games", normalQuestion: "Which video game has the most interesting world?", impostorQuestion: "Which video game has the best music?" },
  { id: "play:games:watch", topic: "games", normalQuestion: "Which game would be fun to watch someone else play?", impostorQuestion: "Which game would be fun to play in a group?" },
  { id: "play:games:break", topic: "games", normalQuestion: "Which game is best for a short break?", impostorQuestion: "Which game is best for a long trip?" },

  { id: "play:music:theme", topic: "music", normalQuestion: "Which song would make a good walking theme?", impostorQuestion: "Which song would make a good road-trip opener?" },
  { id: "play:music:instrument", topic: "music", normalQuestion: "Which musical instrument has the warmest sound?", impostorQuestion: "Which musical instrument has the brightest sound?" },
  { id: "play:music:concert", topic: "music", normalQuestion: "Which musician would you pick for a small concert?", impostorQuestion: "Which musician would you pick for a festival?" },
  { id: "play:music:celebration", topic: "music", normalQuestion: "Which song would you play to start a celebration?", impostorQuestion: "Which song would you play to end a celebration?" },

  { id: "play:friends:plans", topic: "friends", normalQuestion: "Which activity makes a good first plan with new friends?", impostorQuestion: "Which activity makes a good weekend plan with friends?" },
  { id: "play:friends:snack", topic: "friends", normalQuestion: "Which snack is easiest to share with a group?", impostorQuestion: "Which dessert is easiest to share with a group?" },
  { id: "play:friends:outing", topic: "friends", normalQuestion: "Which place works well for meeting a group?", impostorQuestion: "Which place works well for a group outing?" },
  { id: "play:friends:game", topic: "friends", normalQuestion: "Which simple game is best for a short break with friends?", impostorQuestion: "Which simple game is best for a long trip with friends?" },

  { id: "play:superpowers:weather", topic: "superpowers", normalQuestion: "Which superpower would be most useful on a rainy day?", impostorQuestion: "Which superpower would be most useful on a windy day?" },
  { id: "play:superpowers:journey", topic: "superpowers", normalQuestion: "Which superpower would help most with a long commute?", impostorQuestion: "Which superpower would help most on a camping trip?" },
  { id: "play:superpowers:quiet", topic: "superpowers", normalQuestion: "Which superpower would be easiest to use quietly?", impostorQuestion: "Which superpower would be hardest to use quietly?" },
  { id: "play:superpowers:chores", topic: "superpowers", normalQuestion: "Which superpower would make household chores easier?", impostorQuestion: "Which superpower would make gardening easier?" },

  { id: "play:food_places:meal", topic: "food_places", normalQuestion: "Which meal is best on a cold day?", impostorQuestion: "Which meal is best after a long walk?" },
  { id: "play:food_places:fruit", topic: "food_places", normalQuestion: "Which fruit makes the best picnic snack?", impostorQuestion: "Which fruit makes the best road-trip snack?" },
  { id: "play:food_places:city", topic: "food_places", normalQuestion: "Which city would you visit for its architecture?", impostorQuestion: "Which city would you visit for its museums?" },
  { id: "play:food_places:drink", topic: "food_places", normalQuestion: "Which café drink would be a good afternoon treat?", impostorQuestion: "Which café drink would be a good morning treat?" },

  { id: "play:everyday:trip", topic: "everyday", normalQuestion: "Which object is most useful on a long trip?", impostorQuestion: "Which object is most useful on a rainy day?" },
  { id: "play:everyday:repurpose", topic: "everyday", normalQuestion: "Which household object is easiest to repurpose?", impostorQuestion: "Which kitchen tool is easiest to repurpose?" },
  { id: "play:everyday:misplace", topic: "everyday", normalQuestion: "What small item is easiest to misplace?", impostorQuestion: "What small item is easiest to find again?" },
  { id: "play:everyday:number", topic: "everyday", normalQuestion: "Which number feels like a lucky number?", impostorQuestion: "Which number feels like a fun number?" },

  { id: "play:pop_life:job", topic: "pop_life", normalQuestion: "Which job needs the best memory?", impostorQuestion: "Which job needs the best organization?" },
  { id: "play:pop_life:character", topic: "pop_life", normalQuestion: "Which fictional character would make a good tour guide?", impostorQuestion: "Which fictional character would make a good teacher?" },
  { id: "play:pop_life:app", topic: "pop_life", normalQuestion: "Which app is most useful for planning a trip?", impostorQuestion: "Which app is most useful for finding a place to eat?" },
  { id: "play:pop_life:world", topic: "pop_life", normalQuestion: "Which fictional world would you like to visit for a day?", impostorQuestion: "Which fictional world would be interesting to explore for a day?" },
];

const topicPools = new Map(QUESTION_TOPIC_LIST.map(({ id, pools }) => [id, pools[0]!]));
const playCatalogQuestions = PLAY_PAIRS.flatMap((pair) => [
  { id: `${pair.id}:normal`, pool: topicPools.get(pair.topic)!, language: "en", angle: "neutral", spicy: false, text: pair.normalQuestion },
  { id: `${pair.id}:impostor`, pool: topicPools.get(pair.topic)!, language: "en", angle: "neutral", spicy: false, text: pair.impostorQuestion },
]);

export function getPlayQuestionPairs(enabledTopics?: readonly QuestionTopicId[]): readonly QuestionPair[] {
  if (!enabledTopics?.length) return PLAY_PAIRS;
  const enabled = new Set(enabledTopics);
  return PLAY_PAIRS.filter((pair) => enabled.has(pair.topic));
}

export function getPlayQuestionCatalog() {
  return {
    version: APP_VERSION,
    totalQuestions: playCatalogQuestions.length,
    friendlyCombos: PLAY_PAIRS.length,
    spicyCombos: 0,
    questions: playCatalogQuestions,
  };
}

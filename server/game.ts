import { randomUUID } from "node:crypto";
import { MAX_PLAYERS, MIN_PLAYERS, type QuestionPair } from "../shared/protocol";
import { projectParty } from "./view";
import { matchesActionStage, PartyError, type DeferredActionRequest, type PartyActionContext } from "./party";
import type { PartyState, RoundState } from "./model";
import { questionPairSameAngle } from "./questionMatching";
import { getBuiltinQuestionPairs, questionPairPool } from "./questions";
const MAX_CUSTOM_QUESTIONS = 50;
const MAX_PROMPT_LENGTH = 200;

function validationError(message: string): PartyError {
  return new PartyError("VALIDATION_ERROR", 400, message);
}

function forbidden(message: string): PartyError {
  return new PartyError("FORBIDDEN", 403, message);
}

function requireLobbyHost(state: PartyState, actorId: string): void {
  if (actorId !== state.hostId) throw forbidden("Only the host can manage questions or start a round.");
  if (state.phase !== "lobby") throw forbidden("Questions and rounds can only be changed in the lobby.");
}

function normalizePair(normalQuestion: string, impostorQuestion: string): Omit<QuestionPair, "id"> {
  const normal = normalQuestion.trim();
  const impostor = impostorQuestion.trim();
  const normalLength = Array.from(normal).length;
  const impostorLength = Array.from(impostor).length;
  if (normalLength < 1 || normalLength > MAX_PROMPT_LENGTH || impostorLength < 1 || impostorLength > MAX_PROMPT_LENGTH) {
    throw validationError("Each question must contain between 1 and 200 characters.");
  }
  if (normal.toLowerCase() === impostor.toLowerCase()) {
    throw validationError("The normal and impostor questions must be different.");
  }
  return { normalQuestion: normal, impostorQuestion: impostor };
}

function eligibleQuestions(state: PartyState, context: PartyActionContext): readonly QuestionPair[] {
  const spicyMode = context.isPlayEdition ? false : Boolean(state.settings.spicyMode);
  const builtin = context.questionPairs
    ? context.questionPairs(spicyMode, state.settings.language ?? "en", state.settings.enabledTopics)
    : getBuiltinQuestionPairs(
      spicyMode,
      state.settings.language ?? "en",
      state.settings.enabledTopics,
    );
  if (context.isPlayEdition) return builtin;
  switch (state.settings.questionSource) {
    case "builtin":
      return builtin;
    case "custom":
      return state.customQuestions;
    case "mixed":
      return [...builtin, ...state.customQuestions];
  }
}

function randomIndex(context: PartyActionContext, maxExclusive: number): number {
  const selection = context.randomInt(maxExclusive);
  if (!Number.isInteger(selection) || selection < 0 || selection >= maxExclusive) {
    throw new Error("randomInt returned a value outside its requested range");
  }
  return selection;
}

function selectRotatedPair(
  group: readonly QuestionPair[],
  state: PartyState,
  context: PartyActionContext,
  sameAngle: boolean | undefined,
  groupSize: number,
): QuestionPair {
  let offset = (state.lastRoundNumber + (context.now >>> 0)) % groupSize;
  if (sameAngle === undefined) return group[offset]!;
  for (const pair of group) {
    if (questionPairSameAngle(pair) !== sameAngle) continue;
    if (offset === 0) return pair;
    offset -= 1;
  }
  throw new Error("No question pairs available for the selected angle class");
}

function choosePairForNormalGroup(
  group: readonly QuestionPair[],
  state: PartyState,
  context: PartyActionContext,
): QuestionPair {
  let sameAngleCount = 0;
  let differentAngleCount = 0;
  for (const pair of group) {
    const sameAngle = questionPairSameAngle(pair);
    if (sameAngle === undefined) {
      return selectRotatedPair(group, state, context, undefined, group.length);
    }
    if (sameAngle) sameAngleCount += 1;
    else differentAngleCount += 1;
  }

  if (sameAngleCount > 0 && differentAngleCount > 0) {
    const sameAngle = randomIndex(context, 4) === 0;
    const classSize = sameAngle ? sameAngleCount : differentAngleCount;
    return selectRotatedPair(group, state, context, sameAngle, classSize);
  }
  const sameAngle = sameAngleCount > 0;
  return selectRotatedPair(group, state, context, sameAngle, group.length);
}

function startRound(state: PartyState, context: PartyActionContext, mode: "start" | "next" | "reroll" = "start"): void {
  if (
    state.players.length < MIN_PLAYERS
    || state.players.length > MAX_PLAYERS
    || (mode === "start" && state.players.some((player) => !context.connectedIds.has(player.id)))
  ) {
    throw new PartyError("NOT_READY", 409, "A round requires 3 to 6 players; everyone must be connected to start from the lobby.");
  }

  const availableQuestions = eligibleQuestions(state, context);
  if (availableQuestions.length === 0) {
    throw new PartyError("NO_QUESTIONS", 409, "Add a custom question pair or choose a source with available questions.");
  }

  const spicyMode = context.isPlayEdition ? false : Boolean(state.settings.spicyMode);
  const friendlyPairIds = spicyMode
    ? new Set(
        getBuiltinQuestionPairs(
          false,
          state.settings.language ?? "en",
          state.settings.enabledTopics,
        ).map((pair) => pair.id),
      )
    : null;
  const customPairIds = spicyMode && state.settings.questionSource !== "builtin"
    ? new Set(state.customQuestions.map((pair) => pair.id))
    : null;
  const usedQuestionIds = new Set(state.usedQuestionIds);
  const usedNormalQuestions = new Set(state.usedNormalQuestions ?? []);
  const freshNormalQuestions = availableQuestions.filter((pair) => !usedNormalQuestions.has(pair.normalQuestion));
  const isResettingNormals = freshNormalQuestions.length === 0;
  const normalPool = isResettingNormals ? availableQuestions : freshNormalQuestions;
  const unusedPairsInPool = normalPool.filter((pair) => !usedQuestionIds.has(pair.id));
  const isResettingBag = isResettingNormals || unusedPairsInPool.length === 0;
  const selectionPool = unusedPairsInPool.length > 0 ? unusedPairsInPool : normalPool;
  let candidatePool = selectionPool;
  if (friendlyPairIds) {
    const friendlyPairs: QuestionPair[] = [];
    const spicyPairs: QuestionPair[] = [];
    for (const pair of selectionPool) {
      if (friendlyPairIds.has(pair.id) || customPairIds?.has(pair.id)) friendlyPairs.push(pair);
      else spicyPairs.push(pair);
    }
    if (friendlyPairs.length > 0 && spicyPairs.length > 0) {
      candidatePool = randomIndex(context, 2) === 0 ? friendlyPairs : spicyPairs;
    } else {
      candidatePool = friendlyPairs.length > 0 ? friendlyPairs : spicyPairs;
    }
  }
  const lastPairId = state.usedQuestionIds.at(-1);
  const lastPool = lastPairId ? questionPairPool(lastPairId) : undefined;
  const diversePool = lastPool
    ? candidatePool.filter((pair) => questionPairPool(pair.id) !== lastPool)
    : [];
  const poolCandidates = diversePool.length > 0 ? diversePool : candidatePool;
  const groupsByNormal = new Map<string, QuestionPair[]>();
  for (const pair of poolCandidates) {
    const existing = groupsByNormal.get(pair.normalQuestion);
    if (existing) existing.push(pair);
    else groupsByNormal.set(pair.normalQuestion, [pair]);
  }
  const normalGroups = Array.from(groupsByNormal.values());
  const chosenGroup = normalGroups[randomIndex(context, normalGroups.length)]!;
  const selectedPair = choosePairForNormalGroup(chosenGroup, state, context);
  const impostor = state.players[randomIndex(context, state.players.length)]!;
  const nextUsedQuestionIds = isResettingBag ? [] : [...state.usedQuestionIds];
  nextUsedQuestionIds.push(selectedPair.id);
  const nextUsedNormalQuestions = isResettingNormals ? [] : [...(state.usedNormalQuestions ?? [])];
  if (!nextUsedNormalQuestions.includes(selectedPair.normalQuestion)) {
    nextUsedNormalQuestions.push(selectedPair.normalQuestion);
  }

  const totalRounds = state.settings.roundCount ?? 5;
  const currentMatchRound = state.round?.matchRound ?? 1;
  const matchRound =
    mode === "start" ? 1 : mode === "next" ? currentMatchRound + 1 : currentMatchRound;
  if (mode === "next" && matchRound > totalRounds) {
    throw forbidden("All rounds in this match are complete. Return to the lobby to play again.");
  }
  if (mode === "start") {
    for (const player of state.players) player.score = 0;
  }

  const isSpicy =
    !context.isPlayEdition
    && friendlyPairIds !== null
    && state.settings.questionSource !== "custom"
    && !(customPairIds?.has(selectedPair.id) ?? false)
    && !friendlyPairIds.has(selectedPair.id);

  const answerTimeSeconds = state.settings.answerTimeSeconds ?? 60;
  const answerDeadlineAt = answerTimeSeconds > 0 ? context.now + answerTimeSeconds * 1000 : null;
  const number = state.lastRoundNumber + 1;
  state.lastRoundNumber = number;
  state.usedQuestionIds = nextUsedQuestionIds;
  state.usedNormalQuestions = nextUsedNormalQuestions;
  state.round = {
    id: randomUUID(),
    number,
    matchRound,
    isSpicy,
    participants: state.players.map(({ id, name, colorId }) => ({ id, name, colorId })),
    normalQuestion: selectedPair.normalQuestion,
    impostorQuestion: selectedPair.impostorQuestion,
    impostorId: impostor.id,
    answers: {},
    readyPlayerIds: [],
    rerollVoterIds: [],
    nextRoundVoterIds: [],
    votes: {},
    answerDeadlineAt,
    questionRevealAt: null,
    voteDeadlineAt: null,
  };
  state.phase = "answering";
  state.notice = null;
}

function staleAction(state: PartyState, actorId: string, connectedIds: ReadonlySet<string>): PartyError {
  const snapshot = state.players.some((player) => player.id === actorId)
    ? projectParty(state, actorId, connectedIds)
    : undefined;
  return new PartyError("STALE_ACTION", 409, "This action is out of date. Refresh the party and try again.", snapshot);
}

function currentRound(state: PartyState, actorId: string): RoundState {
  const round = state.round;
  if (!round || !round.participants.some((participant) => participant.id === actorId)) {
    throw forbidden("Only players in this round can take this action.");
  }
  return round;
}

const ANSWER_REVEAL_STEP_MS = 2_000;
const AUTO_QUESTION_REVEAL_DELAY_MS = 2_000;
const SAME_ROOM_QUESTION_REVEAL_DELAY_MS = 2_000;

function usesAutomaticQuestionReveal(state: PartyState): boolean {
  return state.settings.playMode !== "same_room" && state.settings.questionRevealMode === "auto";
}

function autoQuestionRevealAt(state: PartyState, round: RoundState, now: number): number | null {
  if (!usesAutomaticQuestionReveal(state)) return null;
  return now + round.participants.length * ANSWER_REVEAL_STEP_MS + AUTO_QUESTION_REVEAL_DELAY_MS;
}

function transitionAfterReady(state: PartyState, round: RoundState, context: PartyActionContext): void {
  const allReady = round.participants.every((participant) => round.readyPlayerIds.includes(participant.id));
  if (!allReady) return;
  if (state.phase === "answering" && !round.participants.every((participant) => Object.hasOwn(round.answers, participant.id))) {
    throw new PartyError("NOT_READY", 409, "Every player must submit an answer before revealing answers.");
  }
  if (state.phase === "answers" && state.settings.playMode === "same_room") {
    round.questionRevealAt ??= context.now + SAME_ROOM_QUESTION_REVEAL_DELAY_MS;
    return;
  }

  round.readyPlayerIds = [];
  if (state.phase === "answering") {
    state.phase = "answers";
    round.answerDeadlineAt = null;
    round.questionRevealAt = autoQuestionRevealAt(state, round, context.now);
    return;
  }
  if (state.phase === "answers") {
    state.phase = "voting";
    round.questionRevealAt = null;
    return;
  }
  if (state.phase === "question") {
    state.phase = "voting";
    round.questionRevealAt = null;
  }
}

function setReady(state: PartyState, actorId: string, ready: boolean, context: PartyActionContext): void {
  const round = currentRound(state, actorId);
  if (state.phase === "answering") {
    if (ready) {
      if (!Object.hasOwn(round.answers, actorId)) {
        throw new PartyError("NOT_READY", 409, "Submit an answer before locking in.");
      }
      if (!round.readyPlayerIds.includes(actorId)) round.readyPlayerIds.push(actorId);
      transitionAfterReady(state, round, context);
    } else {
      round.readyPlayerIds = round.readyPlayerIds.filter((playerId) => playerId !== actorId);
    }
    return;
  }
  if (state.settings.playMode === "same_room") {
    const enteringVoting = state.phase === "question" || state.phase === "voting";
    if (state.phase === "answers" || enteringVoting) {
      if (!ready) throw forbidden("You cannot undo sharing or entering voting in Same Room.");
      if (round.readyPlayerIds.includes(actorId)) return;
      round.readyPlayerIds.push(actorId);
      if (enteringVoting) state.phase = "voting";
      else transitionAfterReady(state, round, context);
      return;
    }
  }
  if (state.phase === "answers" && usesAutomaticQuestionReveal(state)) {
    throw forbidden("The question is revealed automatically in this phase.");
  }
  if (state.phase !== "answers" && state.phase !== "question") {
    throw forbidden("Readiness cannot be changed in this phase.");
  }
  if (ready) {
    if (!round.readyPlayerIds.includes(actorId)) round.readyPlayerIds.push(actorId);
    transitionAfterReady(state, round, context);
  } else {
    round.readyPlayerIds = round.readyPlayerIds.filter((playerId) => playerId !== actorId);
  }
}

function validateAnswerText(value: string): string {
  const answer = value.trim();
  const length = Array.from(answer).length;
  if (length < 1 || length > 80 || /[\u000A-\u000D\u0085\u2028\u2029]/.test(answer)) {
    throw validationError("Answer must be a single line containing 1 to 80 characters.");
  }
  return answer;
}

function saveDraft(state: PartyState, actorId: string, value: string): void {
  if (state.phase !== "answering") return;
  const round = currentRound(state, actorId);
  if (round.readyPlayerIds.includes(actorId)) return;
  const trimmed = value.trim();
  if (!trimmed) {
    delete round.answers[actorId];
    return;
  }
  round.answers[actorId] = validateAnswerText(trimmed);
}

function submitAnswer(state: PartyState, actorId: string, value: string, context: PartyActionContext): void {
  if (state.phase !== "answering") throw forbidden("Answers can only be submitted during the answer stage.");
  const round = currentRound(state, actorId);
  if (round.readyPlayerIds.includes(actorId)) {
    throw new PartyError("NOT_READY", 409, "Your answer has already been submitted.");
  }
  const answer = validateAnswerText(value);
  round.answers[actorId] = answer;
  round.readyPlayerIds.push(actorId);
  transitionAfterReady(state, round, context);
}

function finalizeVotes(state: PartyState, round: RoundState): void {
  const roundPoints: Record<string, number> = {};
  for (const participant of round.participants) roundPoints[participant.id] = 0;
  for (const participant of round.participants) {
    if (participant.id === round.impostorId) continue;
    if (round.votes[participant.id] === round.impostorId) {
      roundPoints[participant.id] = (roundPoints[participant.id] ?? 0) + 1;
    } else {
      roundPoints[round.impostorId] = (roundPoints[round.impostorId] ?? 0) + 1;
    }
  }
  for (const player of state.players) {
    const gained = roundPoints[player.id] ?? 0;
    if (gained > 0) player.score = (player.score ?? 0) + gained;
  }
  round.roundPoints = roundPoints;
  state.phase = "results";
  round.readyPlayerIds = [];
  round.questionRevealAt = null;
  round.voteDeadlineAt = null;
}

function submitVote(state: PartyState, actorId: string, targetPlayerId: string, context: PartyActionContext): void {
  if (state.phase !== "voting") throw forbidden("Votes can only be cast during the voting stage.");
  const round = currentRound(state, actorId);
  if (actorId === round.impostorId) {
    throw forbidden("The impostor does not vote this round.");
  }
  if (state.settings.playMode === "same_room" && !round.readyPlayerIds.includes(actorId)) {
    throw new PartyError("NOT_READY", 409, "Continue to voting before casting a vote.");
  }
  const targetIsCurrentParticipant = round.participants.some((participant) =>
    participant.id === targetPlayerId && state.players.some((player) => player.id === targetPlayerId),
  );
  if (targetPlayerId === actorId || !targetIsCurrentParticipant) {
    throw new PartyError("INVALID_VOTE", 409, "Choose another player who is still in this round.");
  }
  round.votes[actorId] = targetPlayerId;
  const allCrewVoted = round.participants
    .filter((participant) => participant.id !== round.impostorId)
    .every((participant) => Object.hasOwn(round.votes, participant.id));
  if (allCrewVoted && (round.voteDeadlineAt === null || round.voteDeadlineAt === undefined)) {
    round.voteDeadlineAt = context.now + 5_000;
  }
}

export function applyGameAction(
  state: PartyState,
  actorId: string,
  request: DeferredActionRequest,
  context: PartyActionContext,
): void {
  const action = request.action;
  if (!matchesActionStage(state, request)) {
    throw staleAction(state, actorId, context.connectedIds);
  }
  if (!state.players.some((player) => player.id === actorId)) throw forbidden("You are not a member of this party.");

  switch (action.type) {
    case "add_question": {
      requireLobbyHost(state, actorId);
      if (state.customQuestions.length >= MAX_CUSTOM_QUESTIONS) {
        throw validationError("A party can have at most 50 custom question pairs.");
      }
      const pair = normalizePair(action.normalQuestion, action.impostorQuestion);
      state.customQuestions.push({ id: randomUUID(), ...pair });
      state.usedQuestionIds = [];
      state.usedNormalQuestions = [];
      return;
    }
    case "edit_question": {
      requireLobbyHost(state, actorId);
      const question = state.customQuestions.find((candidate) => candidate.id === action.questionId);
      if (!question) throw validationError("That custom question pair does not exist.");
      const pair = normalizePair(action.normalQuestion, action.impostorQuestion);
      question.normalQuestion = pair.normalQuestion;
      question.impostorQuestion = pair.impostorQuestion;
      state.usedQuestionIds = [];
      state.usedNormalQuestions = [];
      return;
    }
    case "delete_question": {
      requireLobbyHost(state, actorId);
      const questionIndex = state.customQuestions.findIndex((candidate) => candidate.id === action.questionId);
      if (questionIndex < 0) throw validationError("That custom question pair does not exist.");
      state.customQuestions.splice(questionIndex, 1);
      state.usedQuestionIds = [];
      state.usedNormalQuestions = [];
      return;
    }
    case "start_round":
      requireLobbyHost(state, actorId);
      startRound(state, context, "start");
      return;
    case "next_round": {
      const round = state.round;
      if (state.phase !== "results" || !round) throw forbidden("A next round can only start after results.");
      if ((round.matchRound ?? 1) >= (state.settings.roundCount ?? 5)) {
        throw forbidden("All rounds in this match are complete. Return to the lobby to play again.");
      }
      if (!context.connectedIds.has(actorId)) {
        throw new PartyError("NOT_READY", 409, "Reconnect before voting to start the next round.");
      }

      const voterIds = round.nextRoundVoterIds ?? [];
      if (voterIds.includes(actorId)) {
        round.nextRoundVoterIds = voterIds.filter((playerId) => playerId !== actorId);
        return;
      }

      const nextVoterIds = [...voterIds, actorId];
      const threshold = Math.floor(state.players.length / 2) + 1;
      if (nextVoterIds.length >= threshold) {
        startRound(state, context, "next");
        return;
      }
      round.nextRoundVoterIds = nextVoterIds;
      return;
    }
    case "submit_answer":
      submitAnswer(state, actorId, action.answer, context);
      return;
    case "save_draft":
      saveDraft(state, actorId, action.answer);
      return;
    case "set_ready":
      setReady(state, actorId, action.ready, context);
      return;
    case "vote_reroll": {
      if (state.phase !== "answering") throw forbidden("Reroll votes can only be cast during the answer stage.");
      const round = currentRound(state, actorId);
      const voters = round.rerollVoterIds ?? [];
      if (voters.includes(actorId)) {
        round.rerollVoterIds = voters.filter((id) => id !== actorId);
        return;
      }

      const nextVoters = [...voters, actorId];
      const threshold = Math.floor(round.participants.length / 2) + 1;
      if (nextVoters.length >= threshold) {
        startRound(state, context, "reroll");
        return;
      }
      round.rerollVoterIds = nextVoters;
      return;
    }
    case "vote":
      submitVote(state, actorId, action.targetPlayerId, context);
      return;
    case "return_to_lobby":
      if (state.phase !== "results") throw forbidden("Only the host can return a completed round to the lobby.");
      if (actorId !== state.hostId) throw forbidden("Only the host can return the party to the lobby.");
      state.phase = "lobby";
      state.round = null;
      state.notice = null;
      return;
    default:
      throw forbidden("That action is not available in this phase.");
  }
}

export function advanceGameDeadline(state: PartyState, context: PartyActionContext): boolean {
  if (!state.round) return false;
  if (state.phase === "answering") {
    const deadlineAt = state.round.answerDeadlineAt ?? null;
    if (deadlineAt === null || context.now < deadlineAt + 2_000) return false;
    for (const participant of state.round.participants) {
      if (!Object.hasOwn(state.round.answers, participant.id)) {
        state.round.answers[participant.id] = "—";
      }
    }
    state.round.readyPlayerIds = [];
    state.round.answerDeadlineAt = null;
    state.phase = "answers";
    state.round.questionRevealAt = autoQuestionRevealAt(state, state.round, context.now);
    return true;
  }
  if (state.phase === "answers" && (state.settings.playMode === "same_room" || usesAutomaticQuestionReveal(state))) {
    const revealAt = state.round.questionRevealAt;
    if (revealAt === null || context.now < revealAt) return false;
    state.round.readyPlayerIds = [];
    state.round.questionRevealAt = null;
    state.phase = state.settings.playMode === "same_room" ? "question" : "voting";
    return true;
  }
  if (state.phase === "voting") {
    const voteDeadlineAt = state.round.voteDeadlineAt ?? null;
    if (voteDeadlineAt === null || context.now < voteDeadlineAt) return false;
    finalizeVotes(state, state.round);
    return true;
  }
  return false;
}

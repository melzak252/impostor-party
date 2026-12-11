import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { MAX_PLAYERS, MIN_PLAYERS } from "../shared/protocol";
import { useEdition } from "./AppEdition";
import { getStrings, useLanguage } from "./i18n";
import { InfoPage } from "./Legal";
import { PlayerFace } from "./PlayerFace";
import { usePlayStrings } from "./playStrings";

const question = "What would you bring on a rainy walk?";
const oddQuestion = "What would you drink after a cold walk?";
const choices = ["A raincoat", "A spare pair of socks", "A waterproof hat"];
const examplePlayers = [
  { name: "Ava", answer: "An umbrella", color: "mint" },
  { name: "Sam", answer: "Rain boots", color: "cyan" },
  { name: "Jules", answer: "Hot chocolate", color: "coral" },
] as const;
const impostor = examplePlayers[2];

export function PracticePage() {
  const labels = usePlayStrings();
  const [language] = useLanguage();
  const { round, common } = getStrings(language);
  const [stage, setStage] = useState<"answer" | "vote" | "results">("answer");
  const [answer, setAnswer] = useState("");
  const [vote, setVote] = useState<string>("");
  const replaying = useRef(false);
  const titleRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (stage !== "answer" || replaying.current) {
      titleRef.current?.focus();
      replaying.current = false;
    }
  }, [stage]);

  return (
    <InfoPage title={labels.practice}>
      <section className="card play-panel practice-panel">
        <p className="eyebrow" lang="en">Solo demo · Not a live room</p>
        <p lang="en">These example players are scripted. No guest session is created and nothing you choose here is sent to the game server.</p>
        {stage === "answer" && (
          <form onSubmit={(event) => { event.preventDefault(); if (answer) setStage("vote"); }}>
            <h2 ref={titleRef} tabIndex={-1} lang="en">1. Answer your question</h2>
            <fieldset className="practice-choices">
              <legend lang="en">{question}</legend>
              {choices.map((choice) => (
                <label key={choice} className="practice-choice">
                  <input type="radio" name="practice-answer" value={choice} checked={answer === choice} onChange={() => setAnswer(choice)} />
                  <span lang="en">{choice}</span>
                </label>
              ))}
            </fieldset>
            <button type="submit" className="primary" disabled={!answer}>{round.submitAnswer}</button>
          </form>
        )}
        {stage === "vote" && (
          <form onSubmit={(event) => { event.preventDefault(); if (vote) setStage("results"); }}>
            <h2 ref={titleRef} tabIndex={-1} lang="en">2. Find the impostor</h2>
            <p lang="en">Shared question: <strong>{question}</strong> Your answer: <strong>{answer}</strong>.</p>
            <fieldset className="practice-choices">
              <legend lang="en">Who answered a different question?</legend>
              {examplePlayers.map((player) => (
                <label key={player.name} className="practice-choice">
                  <input type="radio" name="practice-vote" value={player.name} checked={vote === player.name} onChange={() => setVote(player.name)} />
                  <PlayerFace colorId={player.color} size="sm" />
                  <span lang="en"><strong>{player.name}</strong> · {player.answer}</span>
                </label>
              ))}
            </fieldset>
            <button type="submit" className="primary" disabled={!vote}>{labels.lockVote}</button>
          </form>
        )}
        {stage === "results" && (
          <div>
            <h2 ref={titleRef} tabIndex={-1} lang="en">{vote === impostor.name ? "You caught the impostor!" : "The impostor got away!"}</h2>
            <p lang="en">You voted for <strong>{vote}</strong>. The impostor was <strong>{impostor.name}</strong>, who answered “{impostor.answer}” to “{oddQuestion}”</p>
            <p lang="en">Everyone else answered “{question}” Look for an answer that fits the conversation but not the exact shared question.</p>
            <div className="button-row">
              <button type="button" className="secondary" onClick={() => {
                replaying.current = true;
                setAnswer("");
                setVote("");
                setStage("answer");
              }}>{labels.practiceAgain}</button>
              <Link to="/">{common.home}</Link>
            </div>
          </div>
        )}
      </section>
      <Link to="/support">{labels.support}</Link>
    </InfoPage>
  );
}

export function SupportPage() {
  const labels = usePlayStrings();
  const { config } = useEdition();
  return (
    <InfoPage title={labels.support}>
      <section className="card play-panel policy-copy" lang="en">
        <h2>Play live with {MIN_PLAYERS}–{MAX_PLAYERS} people</h2>
        <ol>
          <li>Create a room on the home screen and copy the invite link or share the six-character room code. Each person opens the link on their own device and joins with a nickname.</li>
          <li>When everyone is in, the host starts a round. Read your private question and answer it without showing it to the other players.</li>
          <li>When the shared question is revealed, compare answers and vote for the person who got a different prompt. Results reveal the impostor.</li>
        </ol>
        <h2>Trying the game alone?</h2>
        <p>Solo practice demonstrates a complete round without inviting anyone, accepting the live room terms, or opening a real room.</p>
        <Link className="primary link-button" to="/practice">{labels.practice}</Link>
      </section>
      {config?.edition === "play" && (
        <section className="card play-panel policy-copy" lang="en">
          <h2>Safety tools and review</h2>
          <p>Open Room safety in a lobby or round to report the room, a player, or an answer that has been revealed to you. To avoid a guest, select them, then choose Block and leave. View, unblock or delete guest data from Privacy.</p>
          <div className="button-row">
            <Link to="/privacy">{labels.privacy}</Link>
            <Link to="/terms">{labels.terms}</Link>
            <Link to="/admin/reports">{labels.moderation}</Link>
          </div>
        </section>
      )}
    </InfoPage>
  );
}

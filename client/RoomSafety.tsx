import { useId, useState } from "react";
import { Link } from "react-router";
import type { PartySnapshot } from "../shared/protocol";
import { blockPlayer, describeApiError, reportContent, type ReportKind } from "./api";
import { usePlayStrings } from "./playStrings";

export function RoomSafety({ snapshot, disabled, canReportAnswer, onBlocked }: {
  snapshot: PartySnapshot;
  disabled: boolean;
  canReportAnswer?(playerId: string): boolean;
  onBlocked(): void;
}) {
  const labels = usePlayStrings();
  const targetId = useId();
  const [selectedId, setSelectedId] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ error: boolean; message: string } | null>(null);
  const others = snapshot.players.filter((player) => player.id !== snapshot.selfId);
  const selected = others.find((player) => player.id === selectedId);
  const answerIsReportable = selected && canReportAnswer?.(selected.id);
  const unavailable = disabled || busy;

  const report = async (kind: ReportKind) => {
    const playerId = kind === "room" ? snapshot.selfId : selected?.id;
    if (unavailable || !playerId || (kind === "answer" && !answerIsReportable)) return;
    setBusy(true);
    setFeedback(null);
    try {
      await reportContent(snapshot.code, kind, playerId);
      setFeedback({ error: false, message: labels.reported });
    } catch (error) {
      setFeedback({ error: true, message: describeApiError(error) });
    } finally {
      setBusy(false);
    }
  };

  const block = async () => {
    if (unavailable || !selected || !window.confirm(`${selected.name}\n\n${labels.blockConfirm}`)) return;
    setBusy(true);
    setFeedback(null);
    try {
      await blockPlayer(snapshot.code, selected.id);
      onBlocked();
    } catch (error) {
      setFeedback({ error: true, message: describeApiError(error) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <details className="card play-panel room-safety" id="room-safety">
      <summary>{labels.safety}</summary>
      <div className="play-panel-content">
        {others.length > 0 && (
          <div className="field-stack">
            <label className="field-label" htmlFor={targetId}>{labels.target}</label>
            <select id={targetId} value={selected?.id ?? ""} disabled={unavailable} onChange={(event) => setSelectedId(event.target.value)}>
              <option value="">—</option>
              {others.map((player) => <option key={player.id} value={player.id}>{player.name}</option>)}
            </select>
          </div>
        )}
        <div className="button-row">
          <button type="button" className="secondary" disabled={unavailable} onClick={() => void report("room")}>{labels.reportRoom}</button>
          {others.length > 0 && (
            <>
              <button type="button" className="secondary" disabled={unavailable || !selected} onClick={() => void report("player")}>{labels.reportPlayer}</button>
              {answerIsReportable && (
                <button type="button" className="secondary" disabled={unavailable} onClick={() => void report("answer")}>{labels.reportAnswer}</button>
              )}
              <button type="button" className="secondary" disabled={unavailable || !selected} onClick={() => void block()}>{labels.block}</button>
            </>
          )}
        </div>
        <Link to="/privacy">{labels.privacy}</Link>
        {feedback && <p className={feedback.error ? "error-copy" : "small-copy"} role={feedback.error ? "alert" : "status"}>{feedback.message}</p>}
      </div>
    </details>
  );
}

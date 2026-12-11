import { useState } from "react";
import { describeApiError, listReports, updateReport, type ModerationAction, type ModerationReport, type ReportStatus } from "./api";
import { getStrings, useLanguage } from "./i18n";
import { InfoPage } from "./Legal";
import { usePlayStrings } from "./playStrings";

export function ReportModeration() {
  const labels = usePlayStrings();
  const [language] = useLanguage();
  const { questions } = getStrings(language);
  const [token, setToken] = useState("");
  const [status, setStatus] = useState<ReportStatus | "all">("pending");
  const [reports, setReports] = useState<ModerationReport[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const labelForAction = {
    remove_player: labels.removePlayer, ban_player: labels.banPlayer, remove_room: labels.removeRoom,
  };

  const run = async (change?: { report: ModerationReport; status: "resolved" | "dismissed"; action?: ModerationAction }) => {
    const credential = token.trim();
    if (!credential || busy) return;
    if (change?.action && !window.confirm(`${labelForAction[change.action]}: ${change.report.playerName}?`)) return;
    setBusy(true);
    setError(null);
    try {
      if (change) await updateReport(credential, change.report.id, change.status, change.action);
      setReports(await listReports(credential, status));
    } catch (cause) {
      setReports(null);
      setError(describeApiError(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <InfoPage title={labels.moderation}>
      <section className="card play-panel">
        <form className="play-moderation-form" onSubmit={(event) => { event.preventDefault(); void run(); }}>
          <div className="field-stack">
            <label className="field-label" htmlFor="report-admin-token">{questions.adminTokenPlaceholder}</label>
            <input id="report-admin-token" type="password" autoComplete="off" value={token} disabled={busy}
              onChange={(event) => { setToken(event.target.value); setReports(null); setError(null); }} />
          </div>
          <div className="field-stack">
            <label className="field-label" htmlFor="report-admin-status">{labels.reportStatus}</label>
            <select id="report-admin-status" value={status} disabled={busy} onChange={(event) => {
              setStatus(event.target.value as ReportStatus | "all");
              setReports(null);
            }}>
              {(["pending", "resolved", "dismissed", "all"] as const).map((filter) => (
                <option key={filter} value={filter}>{labels[filter]}</option>
              ))}
            </select>
          </div>
          <button type="submit" className="primary" disabled={busy || !token.trim()}>{questions.adminLoad}</button>
        </form>
        {busy && <p role="status">{labels.loadingReports}</p>}
        {error && <p className="error-copy" role="alert">{error}</p>}
        {reports?.length === 0 && <p role="status">{labels.emptyReports}</p>}
        {!!reports?.length && (
          <ul className="admin-suggestions-list">
            {reports.map((report) => (
              <li key={report.id} className="admin-suggestion-row play-report-row">
                <strong>{labels[report.kind === "player" ? "target" : report.kind]}: {report.playerName}</strong>
                <p className="report-evidence">{report.text}</p>
                <p className="small-copy muted">
                  <time dateTime={new Date(report.createdAt).toISOString()}>{new Date(report.createdAt).toLocaleString(language)}</time> · {labels[report.status]}
                </p>
                {report.status === "pending" && (
                  <div className="button-row">
                    <button className="secondary" type="button" disabled={busy} onClick={() => void run({ report, status: "resolved" })}>{labels.resolve}</button>
                    <button className="secondary" type="button" disabled={busy} onClick={() => void run({ report, status: "dismissed" })}>{labels.dismiss}</button>
                    {(report.kind === "room" ? ["remove_room"] as const : ["remove_player", "ban_player"] as const).map((action) => (
                      <button key={action} className="secondary" type="button" disabled={busy} onClick={() => void run({ report, status: "resolved", action })}>{labelForAction[action]}</button>
                    ))}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </InfoPage>
  );
}

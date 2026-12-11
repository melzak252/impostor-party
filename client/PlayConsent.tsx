import { useState } from "react";
import { Link } from "react-router";
import { acceptTerms, describeApiError } from "./api";
import { usePlayStrings } from "./playStrings";

export function PlayConsent({ version, onAccepted }: { version: string; onAccepted(version: string): void }) {
  const labels = usePlayStrings();
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const accept = async () => {
    if (!checked || busy) return;
    setBusy(true);
    setError(null);
    try {
      await acceptTerms(version);
      onAccepted(version);
    } catch (cause) {
      setError(describeApiError(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="play-consent">
      <p className="small-copy">
        <Link to="/terms" target="_blank" rel="noopener noreferrer">{labels.terms} ({version}, English)</Link> ·{" "}
        <Link to="/privacy" target="_blank" rel="noopener noreferrer">{labels.privacy}</Link>
      </p>
      <label className="play-consent-label">
        <input type="checkbox" checked={checked} disabled={busy} onChange={(event) => setChecked(event.target.checked)} />
        <span>{labels.accept}</span>
      </label>
      <button className="secondary" type="button" disabled={!checked || busy} onClick={() => void accept()}>{labels.agree}</button>
      {error && <p className="error-copy" role="alert">{error}</p>}
    </div>
  );
}

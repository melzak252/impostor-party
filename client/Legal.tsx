import { useState, type ReactNode } from "react";
import { Link } from "react-router";
import { useEdition } from "./AppEdition";
import { ApiError, deleteSession, describeApiError, listBlocks, unblockGuest, type GuestBlock } from "./api";
import { getStrings, useLanguage } from "./i18n";
import { usePlayStrings } from "./playStrings";

export function InfoPage({ title, children }: { title: string; children: ReactNode }) {
  const [language] = useLanguage();
  const { common } = getStrings(language);
  return (
    <main className="app-shell narrow-shell info-page">
      <Link to="/" className="brand"><span className="brand-mark" aria-hidden="true" />{common.brand}</Link>
      <h1 className="page-title">{title}</h1>
      {children}
      <Link to="/">{common.backToHome}</Link>
    </main>
  );
}

function GuestDataControls({ isPlay }: { isPlay: boolean }) {
  const labels = usePlayStrings();
  const [busy, setBusy] = useState(false);
  const [blocks, setBlocks] = useState<GuestBlock[] | null>(null);
  const [deleted, setDeleted] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const manage = async (action: "delete" | "list" | GuestBlock) => {
    if (busy || (action === "delete" && !window.confirm(labels.deleteConfirm))) return;
    setBusy(true);
    setError(null);
    try {
      if (action === "delete") {
        await deleteSession();
        setDeleted(true);
        if (isPlay) setBlocks([]);
      } else if (action === "list") {
        try {
          setBlocks(await listBlocks());
        } catch (cause) {
          if (!(cause instanceof ApiError) || cause.code !== "SESSION_REQUIRED") throw cause;
          setBlocks([]);
        }
      } else {
        await unblockGuest(action.id);
        setBlocks((current) => current?.filter((block) => block.id !== action.id) ?? null);
      }
    } catch (cause) {
      setError(describeApiError(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card play-panel" id="delete-data">
      <h2>{labels.delete}</h2>
      <p lang="en">To delete the guest data tied to this browser or app installation, use the button below. You do not need to agree to the terms to request deletion.</p>
      <div className="button-row">
        <button type="button" className="primary" disabled={busy || deleted} onClick={() => void manage("delete")}>{labels.delete}</button>
      </div>
      {deleted && <p role="status">{labels.deleted}</p>}
      {isPlay && (
        <>
          <h3>{labels.blocks}</h3>
          <div className="button-row">
            <button type="button" className="secondary" disabled={busy} onClick={() => void manage("list")}>{labels.loadBlocks}</button>
          </div>
          {blocks?.length === 0 && <p>{labels.noBlocks}</p>}
          {blocks && blocks.length > 0 && (
            <ul className="guest-block-list">
              {blocks.map((block) => (
                <li key={block.id}>
                  <span>{block.playerName}</span>
                  <button type="button" className="secondary" aria-label={`${labels.unblock}: ${block.playerName}`} disabled={busy} onClick={() => void manage(block)}>{labels.unblock}</button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {error && <p className="error-copy" role="alert">{error}</p>}
    </section>
  );
}

export function PrivacyPage() {
  const { config, failed, retry } = useEdition();
  const labels = usePlayStrings();
  const [language] = useLanguage();
  const { common } = getStrings(language);
  const isPlay = config?.edition === "play";
  return (
    <InfoPage title={labels.privacy}>
      {language !== "en" && <p className="muted small-copy">{labels.english}</p>}
      <section className="card play-panel policy-copy" lang="en">
        <h2>Guest play and what is shared</h2>
        <p>You play as a guest, without a sign-in or email address. A cookie identifies your guest session. The game server stores a hashed session identifier, the nickname you choose, and room data such as room names, answers, and votes to run the game. Other room members can see your nickname and can see the game information when it is revealed. A public listing also shows the room name, join code, host nickname and occupancy.</p>
        <p>Use a nickname and do not enter personal information in room names or answers. Interface preferences such as language and audio settings are kept in your browser. This policy describes app data, not copies other players may make.</p>
        <p>The app loads its typefaces from Google Fonts in both editions. Those requests are separate from in-game speech and translation and do not contain room answers or question text.</p>
        <h2>Retention and deletion</h2>
        <p>Guest sessions expire after 30 days without renewal; inactive rooms are cleaned up after 24 hours. Deleting your guest data ends your session and removes your room membership. It does not reset browser preferences. A room shared by other people is not necessarily deleted.</p>
        {isPlay ? (
          <>
            <h2>Play edition, reports and blocking</h2>
            <p>Play is hosted separately from the ordinary web edition. Its English questions are not sent to an external translation service. Play does not use Google voice or browser speech synthesis to read player content; music and sound effects are separate.</p>
            <p>When you report a room, player or visible answer, the server records the report, its date and review status, plus relevant room or player information and content. Authorized moderators can review that evidence. Blocking stores a relationship between guest sessions to prevent them sharing a room and lets you remove the block from this page.</p>
            <p>Reports in any status are kept for 90 days from creation and removed sooner if the reporting guest or linked guest deletes their data. A room report is linked to the host. Play deletion also clears your terms acceptance and blocks involving your guest session.</p>
          </>
        ) : config?.edition === "web" ? (
          <>
            <h2>Ordinary web edition</h2>
            <p>Speech playback is on by default in supported browsers. You can turn it off in the game. With speech enabled, the game may send spoken questions and player answers to Google text-to-speech through the game server, with browser speech as a fallback. The server may separately send question prompts (not player answers) to Google Translate when localizing a round.</p>
            <p>A community question submission is saved for review if you choose to send one. Deleting your guest data removes submissions linked to your session, including previously approved submissions.</p>
          </>
        ) : null}
        {config?.privacyContactEmail && (
          <p>For privacy questions or to request deletion outside the app, email <a href={`mailto:${config.privacyContactEmail}`}>{config.privacyContactEmail}</a>. Do not send cookie values or other credentials.</p>
        )}
      </section>
      {!config && !failed && <p role="status">{labels.loading}</p>}
      {failed && <div role="alert">{labels.configError} <button type="button" className="quiet-button" onClick={retry}>{common.tryAgain}</button></div>}
      {config && <GuestDataControls isPlay={isPlay} />}
      <Link to="/terms">{labels.terms}</Link>
    </InfoPage>
  );
}

export function TermsPage() {
  const { config } = useEdition();
  const labels = usePlayStrings();
  const [language] = useLanguage();
  return (
    <InfoPage title={labels.terms}>
      {language !== "en" && <p className="muted small-copy">{labels.english}</p>}
      <section className="card play-panel policy-copy" lang="en">
        {config?.edition === "play" && <p className="eyebrow">Play edition · Version {config.termsVersion}</p>}
        <h2>Community rules</h2>
        <p>Impostor Party is a game for guessing who received the odd question. Treat others with respect, including in nicknames, room names and answers.</p>
        <ul>
          <li>Do not post harassment, threats, hate, or personal information about yourself or someone else.</li>
          {config?.edition === "play" && <li>Do not post sexual content.</li>}
          <li>Do not impersonate people, spam rooms, evade blocks, or disrupt the game for others.</li>
          <li>Only submit content you have permission to share. Do not copy or share another player’s information without permission.</li>
        </ul>
        {config?.edition === "play" && (
          <>
            <h2>Reporting and moderation</h2>
            <p>Use Room safety to report a room, another player, or an answer visible to you. You can also block another guest and leave the room. Report genuine concerns; do not use reporting to target other players. Moderators can remove or ban a guest from the room or close a reported room when appropriate.</p>
            <p>You must accept these terms to create or join a live room. Solo practice, these terms and the privacy page are available without accepting.</p>
          </>
        )}
      </section>
      <Link to="/privacy">{labels.privacy}</Link>
    </InfoPage>
  );
}

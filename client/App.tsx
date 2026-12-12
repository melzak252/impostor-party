import { useEffect } from "react";
import { BrowserRouter, Link, Outlet, Route, Routes } from "react-router";
import { APP_VERSION } from "../shared/protocol";
import { Home, JoinPage } from "./Home";
import { PartyPage } from "./Lobby";
import { QuestionsPage } from "./Questions";
import { SuggestPage } from "./Suggest";
import { AppEdition, EditionGate } from "./AppEdition";
import { PrivacyPage, TermsPage } from "./Legal";
import { PracticePage, SupportPage } from "./Practice";
import { ReportModeration } from "./ReportModeration";
import { AudioPlaybackLifecycle } from "./AudioControls";
import { useLanguage } from "./i18n";

function DocumentLanguage() {
  const [language] = useLanguage();
  useEffect(() => {
    document.documentElement.lang = language;
  }, [language]);
  return null;
}

function NotFound() {
  return (
    <main className="app-shell narrow-shell">
      <p className="eyebrow">Page not found</p>
      <h1 className="page-title">Wrong room?</h1>
      <p>That link does not lead to an Impostor Party.</p>
      <Link to="/" className="primary link-button">Back to home</Link>
    </main>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <DocumentLanguage />
      <AudioPlaybackLifecycle />
      <Routes>
        <Route path="/practice" element={<PracticePage />} />
        <Route element={<AppEdition><Outlet /></AppEdition>}>
          <Route path="/" element={<EditionGate><Home /></EditionGate>} />
          <Route path="/join/:code" element={<EditionGate><JoinPage /></EditionGate>} />
          <Route path="/party/:code" element={<EditionGate><PartyPage /></EditionGate>} />
          <Route path="/questions" element={<EditionGate only="web"><QuestionsPage /></EditionGate>} />
          <Route path="/suggest" element={<EditionGate only="web"><SuggestPage /></EditionGate>} />
          <Route path="/privacy" element={<PrivacyPage />} />
          <Route path="/terms" element={<TermsPage />} />
          <Route path="/support" element={<SupportPage />} />
          <Route path="/admin/reports" element={<EditionGate only="play"><ReportModeration /></EditionGate>} />
        </Route>
        <Route path="*" element={<NotFound />} />
      </Routes>
      <div className="app-version-tag" aria-label="Application version">
        v{APP_VERSION}
      </div>
    </BrowserRouter>
  );
}

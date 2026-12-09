import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router";
import {
  QUESTION_TOPIC_LIST,
  SUGGESTION_MAX_LENGTH,
  SUGGESTION_MIN_LENGTH,
  normalizeSuggestionText,
  type QuestionTopicId,
} from "../shared/protocol";
import { ApiError, submitQuestionSuggestion } from "./api";
import { getStrings, LANGUAGE_OPTIONS, useLanguage, type SupportedLanguage } from "./i18n";

type SubmitError = "length" | "invalid" | "duplicate" | "rateLimited" | "unavailable";
const DEFAULT_TOPIC: QuestionTopicId = "everyday";

function getSubmitError(error: unknown): SubmitError {
  if (error instanceof ApiError) {
    if (error.status === 429) return "rateLimited";
    if (error.code === "DUPLICATE_SUGGESTION") return "duplicate";
    if (error.code === "VALIDATION_ERROR") return "invalid";
  }
  return "unavailable";
}

export function SuggestPage() {
  const [uiLanguage] = useLanguage();
  const t = getStrings(uiLanguage);
  const [text, setText] = useState("");
  const [topic, setTopic] = useState(DEFAULT_TOPIC);
  const [language, setLanguage] = useState<SupportedLanguage>(uiLanguage);
  const [spicy, setSpicy] = useState(false);
  const [honeypot, setHoneypot] = useState("");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<SubmitError | null>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const questionRef = useRef<HTMLTextAreaElement>(null);
  const successRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    titleRef.current?.focus();
  }, []);

  useEffect(() => {
    if (sent) successRef.current?.focus();
  }, [sent]);
  const lengthHint = t.suggest.length(SUGGESTION_MIN_LENGTH, SUGGESTION_MAX_LENGTH);
  const invalidQuestion = error === "length" || error === "invalid";

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const normalizedText = normalizeSuggestionText(text);
    const length = Array.from(normalizedText).length;
    if (length < SUGGESTION_MIN_LENGTH || length > SUGGESTION_MAX_LENGTH) {
      setError("length");
      questionRef.current?.focus();
      return;
    }

    setError(null);
    setBusy(true);
    try {
      await submitQuestionSuggestion({ text: normalizedText, topic, language, spicy, honeypot });
      setSent(true);
    } catch (error) {
      setError(getSubmitError(error));
    } finally {
      setBusy(false);
    }
  }

  function startAnother() {
    setText("");
    setTopic(DEFAULT_TOPIC);
    setLanguage(uiLanguage);
    setSpicy(false);
    setHoneypot("");
    setSent(false);
    requestAnimationFrame(() => questionRef.current?.focus());
  }

  return (
    <main className="app-shell narrow-shell suggest-shell" lang={uiLanguage}>
      <header className="topbar">
        <Link to="/" className="brand" aria-label={`${t.common.brand} — ${t.common.backToHome}`}>
          <span className="brand-mark" aria-hidden="true" />
          <span>{t.common.brand}</span>
        </Link>
        <Link to="/questions" className="secondary link-button header-questions-btn">{t.home.questionsButton}</Link>
      </header>
      <section className="card form-card suggest-card" aria-labelledby="suggest-title">
        <h1 id="suggest-title" ref={titleRef} tabIndex={-1}>{t.suggest.title}</h1>
        {sent ? (
          <>
            <p className="notice success-notice" ref={successRef} role="status" tabIndex={-1}>{t.suggest.success}</p>
            <button type="button" className="primary" onClick={startAnother}>{t.suggest.another}</button>
          </>
        ) : (
          <>
            <p>{t.suggest.intro}</p>
            <form noValidate onSubmit={(event) => void handleSubmit(event)}>
              <div className="field-stack">
                <label className="field-label" htmlFor="suggest-question">{t.suggest.question}</label>
                <textarea
                  id="suggest-question"
                  ref={questionRef}
                  rows={3}
                  required
                  readOnly={busy}
                  aria-describedby={`suggest-example suggest-length${invalidQuestion ? " suggest-error" : ""}`}
                  aria-invalid={invalidQuestion || undefined}
                  value={text}
                  onChange={(event) => {
                    setText(event.target.value);
                    if (error) setError(null);
                  }}
                />
                <p id="suggest-example" className="muted small-copy">{t.suggest.example}</p>
                <p id="suggest-length" className="muted small-copy">{lengthHint}</p>
              </div>
              <div className="suggest-meta-row">
                <div className="field-stack">
                  <label className="field-label" htmlFor="suggest-category">{t.suggest.category}</label>
                  <select
                    id="suggest-category"
                    value={topic}
                    disabled={busy}
                    onChange={(event) => setTopic(event.target.value as QuestionTopicId)}
                  >
                    {QUESTION_TOPIC_LIST.map(({ id }) => <option key={id} value={id}>{t.lobby.topics[id]}</option>)}
                  </select>
                </div>
                <div className="field-stack">
                  <label className="field-label" htmlFor="suggest-language">{t.common.languageLabel}</label>
                  <select
                    id="suggest-language"
                    value={language}
                    disabled={busy}
                    onChange={(event) => setLanguage(event.target.value as SupportedLanguage)}
                  >
                    {LANGUAGE_OPTIONS.map(({ code, label }) => <option key={code} value={code} lang={code}>{label}</option>)}
                  </select>
                </div>
              </div>
              <label className="suggest-spicy-toggle">
                <input type="checkbox" checked={spicy} disabled={busy} onChange={(event) => setSpicy(event.target.checked)} />
                {t.suggest.spicy}
              </label>
              <input
                type="text"
                name="honeypot"
                className="sr-only-honeypot"
                tabIndex={-1}
                autoComplete="off"
                aria-hidden="true"
                value={honeypot}
                onChange={(event) => setHoneypot(event.target.value)}
              />
              {error && <p id="suggest-error" className="error-copy" role="alert">{error === "length" ? lengthHint : t.suggest[error]}</p>}
              <button type="submit" className="primary" disabled={busy}>{busy ? t.suggest.sending : t.suggest.submit}</button>
            </form>
          </>
        )}
      </section>
    </main>
  );
}

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { getAppConfig, type AppConfig } from "./api";
import { getStrings, useLanguage } from "./i18n";
import { usePlayStrings } from "./playStrings";

const EditionContext = createContext<{
  config: AppConfig | null;
  failed: boolean;
  retry(): void;
}>({ config: null, failed: false, retry: () => {} });

export function AppEdition({ children }: { children: ReactNode }) {
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void getAppConfig(controller.signal).then((value) => {
      if (!controller.signal.aborted) setConfig(value);
    }, () => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [attempt]);

  const retry = () => {
    setFailed(false);
    setAttempt((value) => value + 1);
  };
  return <EditionContext.Provider value={{ config, failed, retry }}>{children}</EditionContext.Provider>;
}

export function useEdition() {
  return useContext(EditionContext);
}

export function EditionGate({ only, children }: { only?: AppConfig["edition"]; children: ReactNode }) {
  const { config, failed, retry } = useEdition();
  const labels = usePlayStrings();
  const [language] = useLanguage();
  const { common } = getStrings(language);
  if (config && (!only || config.edition === only)) return children;
  return (
    <main className="app-shell narrow-shell">
      <section className="card edition-gate">
        {!config && !failed && <p role="status">{labels.loading}</p>}
        {failed && <p role="alert">{labels.configError}</p>}
        {config && <p>{labels.unavailable}</p>}
        <div className="button-row">
          {failed && <button className="secondary" type="button" onClick={retry}>{common.tryAgain}</button>}
          {only && <Link to="/">{common.backToHome}</Link>}
          <Link to="/practice">{labels.practice}</Link>
          <Link to="/privacy">{labels.privacy}</Link>
        </div>
      </section>
    </main>
  );
}

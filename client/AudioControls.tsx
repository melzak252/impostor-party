import { useEffect } from "react";
import { useLocation } from "react-router";
import { getStrings, useLanguage } from "./i18n";
import {
  getMusicEnabled,
  startLobbyMusic,
  startLobbyMusicFromGesture,
  stopLobbyMusic,
  useMusicEnabled,
  useMusicVolume,
  useSoundVolume,
} from "./sfx";
import "./audio-controls.css";

export function AudioPlaybackLifecycle() {
  const { pathname } = useLocation();
  const canStartMusic = pathname === "/" || pathname.startsWith("/party/");

  useEffect(() => {
    if (!canStartMusic) return;

    const handleGesture = (event: Event) => {
      if (!event.isTrusted || !getMusicEnabled()) return;
      if (typeof Element !== "undefined" && event.target instanceof Element && event.target.closest(".audio-music-toggle")) return;
      startLobbyMusicFromGesture();
    };
    document.addEventListener("pointerdown", handleGesture);
    document.addEventListener("touchstart", handleGesture);
    document.addEventListener("keydown", handleGesture);
    document.addEventListener("click", handleGesture);
    return () => {
      document.removeEventListener("pointerdown", handleGesture);
      document.removeEventListener("touchstart", handleGesture);
      document.removeEventListener("keydown", handleGesture);
      document.removeEventListener("click", handleGesture);
    };
  }, [canStartMusic]);

  return null;
}

export function AudioControls() {
  const [lang] = useLanguage();
  const t = getStrings(lang);
  const [musicEnabled, setEnabled] = useMusicEnabled();
  const [musicVolume, setMusicVolume] = useMusicVolume();
  const [soundVolume, setSoundVolume] = useSoundVolume();

  const toggleMusic = () => {
    const next = !musicEnabled;
    setEnabled(next);
    if (next) startLobbyMusic();
    else stopLobbyMusic();
  };

  return (
    <details className="audio-controls">
      <summary>{t.audio.settings}</summary>
      <div className="audio-panel">
        <label className="audio-volume-control">
          <span className="audio-volume-label">{t.lobby.music}</span>
          <input
            className="audio-volume-slider"
            type="range"
            min={0}
            max={100}
            step={1}
            value={Math.round(musicVolume * 100)}
            aria-label={t.audio.musicVolume}
            onChange={(event) => setMusicVolume(Number(event.target.value) / 100)}
          />
        </label>
        <label className="audio-volume-control">
          <span className="audio-volume-label">{t.audio.soundEffects}</span>
          <input
            className="audio-volume-slider"
            type="range"
            min={0}
            max={100}
            step={1}
            value={Math.round(soundVolume * 100)}
            aria-label={t.audio.soundEffectsVolume}
            onChange={(event) => setSoundVolume(Number(event.target.value) / 100)}
          />
        </label>
        <button
          className={`audio-music-toggle${musicEnabled ? " is-enabled" : " is-disabled"}`}
          type="button"
          title={t.lobby.musicDescription}
          aria-label={`${t.lobby.music}: ${musicEnabled ? t.lobby.musicOn : t.lobby.musicOff}`}
          aria-pressed={musicEnabled}
          onClick={toggleMusic}
        >
          {t.lobby.music}: {musicEnabled ? t.lobby.musicOn : t.lobby.musicOff}
        </button>
      </div>
    </details>
  );
}

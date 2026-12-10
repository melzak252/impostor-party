import { useCallback, useEffect, useState } from "react";

const VOLUME_STORAGE_KEY = "impostor_audio_volume";
const VOLUME_EVENT = "impostor-volume-change";
const MUSIC_STORAGE_KEY = "impostor_music_enabled";
const MUSIC_EVENT = "impostor-music-change";
const MUSIC_RELATIVE_VOLUME = 0.12;
const MUSIC_FADE_DURATION_MS = 220;
const SOUND_GAINS = {
  draw: 0.24,
  flip: 0.14,
  question: 0.18,
  vote: 0.12,
  results: 0.4,
} as const;

let sharedAudioCtx: AudioContext | null = null;
const activeEffects = new Map<HTMLAudioElement, number>();
let lobbyMusicAudio: HTMLAudioElement | null = null;
let lobbyMusicFadeTimer: number | null = null;
let lobbyMusicGain = 1;

export function getAudioVolume(): number {
  if (typeof window === "undefined") return 0.7;
  try {
    const raw = localStorage.getItem(VOLUME_STORAGE_KEY);
    if (raw === null) return 0.7;
    const parsed = Number.parseFloat(raw);
    if (!Number.isFinite(parsed)) return 0.7;
    return Math.max(0, Math.min(1, parsed));
  } catch {
    return 0.7;
  }
}

function applyPlaybackVolume(volume: number): void {
  for (const [audio, relativeVolume] of activeEffects) {
    audio.volume = volume * relativeVolume;
  }
  if (lobbyMusicAudio) {
    lobbyMusicAudio.volume = volume * MUSIC_RELATIVE_VOLUME * lobbyMusicGain;
  }
}

export function setAudioVolume(next: number): void {
  const clamped = Math.max(0, Math.min(1, next));
  try {
    localStorage.setItem(VOLUME_STORAGE_KEY, String(clamped));
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
  if (typeof window !== "undefined") {
    applyPlaybackVolume(clamped);
    window.dispatchEvent(new CustomEvent(VOLUME_EVENT, { detail: clamped }));
  }
}

export function subscribeToAudioVolumeChange(listener: (volume: number) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handleChange = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail;
    listener(typeof detail === "number" ? detail : getAudioVolume());
  };
  window.addEventListener(VOLUME_EVENT, handleChange);
  return () => window.removeEventListener(VOLUME_EVENT, handleChange);
}

export function useAudioVolume(): [number, (next: number) => void] {
  const [volume, setVolumeState] = useState<number>(() => getAudioVolume());
  useEffect(() => {
    const onChange = () => setVolumeState(getAudioVolume());
    window.addEventListener(VOLUME_EVENT, onChange);
    return () => window.removeEventListener(VOLUME_EVENT, onChange);
  }, []);
  const update = useCallback((next: number) => {
    const clamped = Math.max(0, Math.min(1, next));
    setVolumeState(clamped);
    setAudioVolume(clamped);
  }, []);
  return [volume, update];
}

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (sharedAudioCtx && sharedAudioCtx.state !== "closed") return sharedAudioCtx;
  const AudioCtx =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  try {
    sharedAudioCtx = new AudioCtx();
    return sharedAudioCtx;
  } catch {
    return null;
  }
}

function resumeCtx(ctx: AudioContext): void {
  if (ctx.state === "suspended") {
    void ctx.resume().catch(() => {});
  }
}

function playTone(ctx: AudioContext, frequency: number, duration: number, gainPeak: number): void {
  const volume = getAudioVolume();
  if (volume <= 0) return;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  const start = ctx.currentTime;
  osc.type = "sine";
  osc.frequency.setValueAtTime(frequency, start);
  gain.gain.setValueAtTime(0.001, start);
  gain.gain.linearRampToValueAtTime(gainPeak * volume, start + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.001, start + duration);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(start);
  osc.stop(start + duration + 0.01);
}

export function playCountdownTick(): void {
  if (getAudioVolume() <= 0) return;
  const ctx = getAudioContext();
  if (!ctx) return;
  try {
    resumeCtx(ctx);
    playTone(ctx, 960, 0.11, 0.14);
  } catch {
    // Ignore autoplay/WebAudio restrictions.
  }
}

function playCue(name: keyof typeof SOUND_GAINS): void {
  if (typeof window === "undefined" || typeof Audio === "undefined") return;
  const volume = getAudioVolume();
  if (volume <= 0) return;
  try {
    const cacheBust = name === "flip" || name === "question" ? "?v=2" : "";
    const audio = new Audio(`/audio/${name}.ogg${cacheBust}`);
    const relativeVolume = SOUND_GAINS[name];
    audio.preload = "none";
    audio.volume = volume * relativeVolume;
    activeEffects.set(audio, relativeVolume);
    const release = () => activeEffects.delete(audio);
    audio.addEventListener("ended", release, { once: true });
    audio.addEventListener("error", release, { once: true });
    void audio.play().catch(release);
  } catch {
    // Ignore unavailable audio assets and autoplay restrictions.
  }
}

export function playDrawSound(): void {
  playCue("draw");
}

export function playFlipSound(): void {
  playCue("flip");
}

export function playQuestionSound(): void {
  playCue("question");
}

export function playVoteSound(): void {
  playCue("vote");
}

export function playResultsSound(): void {
  playCue("results");
}

export function playCueOncePerKey(
  lastKeyRef: { current: string | null },
  key: string,
  play: () => void,
): void {
  if (lastKeyRef.current === key) return;
  lastKeyRef.current = key;
  play();
}
function clearLobbyMusicFade(): void {
  if (lobbyMusicFadeTimer !== null && typeof window !== "undefined") {
    window.clearInterval(lobbyMusicFadeTimer);
  }
  lobbyMusicFadeTimer = null;
}

function releaseLobbyMusic(audio: HTMLAudioElement): void {
  audio.pause();
  audio.removeAttribute("src");
  audio.load();
  if (lobbyMusicAudio === audio) lobbyMusicAudio = null;
}

export function startLobbyMusic(): void {
  if (typeof window === "undefined" || typeof Audio === "undefined") return;
  clearLobbyMusicFade();
  lobbyMusicGain = 1;
  if (lobbyMusicAudio) {
    applyPlaybackVolume(getAudioVolume());
    if (lobbyMusicAudio.paused) {
      const audio = lobbyMusicAudio;
      void audio.play().catch(() => releaseLobbyMusic(audio));
    }
    return;
  }

  const audio = new Audio("/audio/lobby.ogg");
  audio.preload = "none";
  audio.loop = true;
  lobbyMusicAudio = audio;
  applyPlaybackVolume(getAudioVolume());
  void audio.play().catch(() => releaseLobbyMusic(audio));
}
export function isLobbyMusicPlaying(): boolean {
  return lobbyMusicAudio !== null && !lobbyMusicAudio.paused;
}

export function stopLobbyMusic(): void {
  const audio = lobbyMusicAudio;
  if (!audio) return;
  if (typeof window === "undefined") {
    releaseLobbyMusic(audio);
    return;
  }
  clearLobbyMusicFade();
  const startGain = lobbyMusicGain;
  const startedAt = Date.now();
  lobbyMusicFadeTimer = window.setInterval(() => {
    const elapsed = Date.now() - startedAt;
    lobbyMusicGain = startGain * Math.max(0, 1 - elapsed / MUSIC_FADE_DURATION_MS);
    applyPlaybackVolume(getAudioVolume());
    if (elapsed >= MUSIC_FADE_DURATION_MS) {
      clearLobbyMusicFade();
      lobbyMusicGain = 1;
      releaseLobbyMusic(audio);
    }
  }, 25);
}

export function getMusicEnabled(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return localStorage.getItem(MUSIC_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export function setMusicEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(MUSIC_STORAGE_KEY, String(enabled));
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(MUSIC_EVENT, { detail: enabled }));
  }
}

export function useMusicEnabled(): [boolean, (enabled: boolean) => void] {
  const [enabled, setEnabled] = useState<boolean>(() => getMusicEnabled());
  useEffect(() => {
    const handleEvent = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      if (typeof detail === "boolean") setEnabled(detail);
    };
    const handleStorage = (event: StorageEvent) => {
      if (event.key === MUSIC_STORAGE_KEY) setEnabled(event.newValue === "true");
    };
    window.addEventListener(MUSIC_EVENT, handleEvent);
    window.addEventListener("storage", handleStorage);
    return () => {
      window.removeEventListener(MUSIC_EVENT, handleEvent);
      window.removeEventListener("storage", handleStorage);
    };
  }, []);
  const update = useCallback((next: boolean) => {
    setEnabled(next);
    setMusicEnabled(next);
  }, []);
  return [enabled, update];
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== VOLUME_STORAGE_KEY) return;
    const volume = getAudioVolume();
    applyPlaybackVolume(volume);
    window.dispatchEvent(new CustomEvent(VOLUME_EVENT, { detail: volume }));
  });
}

import { useCallback, useEffect, useState } from "react";

const SOUND_VOLUME_STORAGE_KEY = "impostor_audio_volume";
const SOUND_VOLUME_EVENT = "impostor-volume-change";
const MUSIC_VOLUME_STORAGE_KEY = "impostor_music_volume";
const MUSIC_VOLUME_EVENT = "impostor-music-volume-change";
const MUSIC_STORAGE_KEY = "impostor_music_enabled";
const MUSIC_EVENT = "impostor-music-change";
const DEFAULT_SOUND_VOLUME = 0.7;
const DEFAULT_MUSIC_VOLUME = 0.65;
const MUSIC_RELATIVE_VOLUME = 0.45;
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
let lobbyMusicPlayPending = false;
let lobbyMusicPlayFailed = false;
let lobbyMusicGestureRetryUsed = false;

function clampVolume(volume: number): number {
  return Math.max(0, Math.min(1, volume));
}

function getStoredVolume(key: string, fallback: number): number {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    const parsed = Number.parseFloat(raw);
    return Number.isFinite(parsed) ? clampVolume(parsed) : fallback;
  } catch {
    return fallback;
  }
}

export function getSoundVolume(): number {
  return getStoredVolume(SOUND_VOLUME_STORAGE_KEY, DEFAULT_SOUND_VOLUME);
}

export function getMusicVolume(): number {
  return getStoredVolume(MUSIC_VOLUME_STORAGE_KEY, DEFAULT_MUSIC_VOLUME);
}

function applySoundVolume(volume: number): void {
  for (const [audio, relativeVolume] of activeEffects) {
    audio.volume = volume * relativeVolume;
  }
}

function applyMusicVolume(volume: number): void {
  if (lobbyMusicAudio) {
    lobbyMusicAudio.volume = volume * MUSIC_RELATIVE_VOLUME * lobbyMusicGain;
  }
}

function storeVolume(
  key: string,
  eventName: string,
  next: number,
  apply: (volume: number) => void,
): void {
  const volume = clampVolume(next);
  try {
    localStorage.setItem(key, String(volume));
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
  if (typeof window !== "undefined") {
    apply(volume);
    window.dispatchEvent(new CustomEvent(eventName, { detail: volume }));
  }
}

export function setSoundVolume(next: number): void {
  storeVolume(SOUND_VOLUME_STORAGE_KEY, SOUND_VOLUME_EVENT, next, applySoundVolume);
}

export function setMusicVolume(next: number): void {
  storeVolume(MUSIC_VOLUME_STORAGE_KEY, MUSIC_VOLUME_EVENT, next, applyMusicVolume);
}

function subscribeToVolumeChange(
  eventName: string,
  getVolume: () => number,
  listener: (volume: number) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const handleChange = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail;
    listener(typeof detail === "number" ? detail : getVolume());
  };
  window.addEventListener(eventName, handleChange);
  return () => window.removeEventListener(eventName, handleChange);
}

export function subscribeToSoundVolumeChange(listener: (volume: number) => void): () => void {
  return subscribeToVolumeChange(SOUND_VOLUME_EVENT, getSoundVolume, listener);
}

function useStoredVolume(
  eventName: string,
  readVolume: () => number,
  writeVolume: (volume: number) => void,
): [number, (next: number) => void] {
  const [volume, setVolumeState] = useState<number>(() => readVolume());
  useEffect(() => {
    const onChange = () => setVolumeState(readVolume());
    window.addEventListener(eventName, onChange);
    return () => window.removeEventListener(eventName, onChange);
  }, [eventName, readVolume]);
  const update = useCallback((next: number) => {
    const clamped = clampVolume(next);
    setVolumeState(clamped);
    writeVolume(clamped);
  }, [writeVolume]);
  return [volume, update];
}

export function useSoundVolume(): [number, (next: number) => void] {
  return useStoredVolume(SOUND_VOLUME_EVENT, getSoundVolume, setSoundVolume);
}

export function useMusicVolume(): [number, (next: number) => void] {
  return useStoredVolume(MUSIC_VOLUME_EVENT, getMusicVolume, setMusicVolume);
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
  const volume = getSoundVolume();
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
  if (getSoundVolume() <= 0) return;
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
  const volume = getSoundVolume();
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
  if (lobbyMusicAudio === audio) {
    lobbyMusicAudio = null;
    lobbyMusicPlayPending = false;
    lobbyMusicPlayFailed = false;
    lobbyMusicGestureRetryUsed = false;
  }
}

function playLobbyMusic(audio: HTMLAudioElement): void {
  if (lobbyMusicAudio !== audio || !audio.paused || lobbyMusicPlayPending) return;
  lobbyMusicPlayPending = true;
  try {
    void audio.play().then(
      () => {
        if (lobbyMusicAudio !== audio) return;
        lobbyMusicPlayPending = false;
        lobbyMusicPlayFailed = false;
        lobbyMusicGestureRetryUsed = false;
      },
      () => {
        if (lobbyMusicAudio !== audio) return;
        lobbyMusicPlayPending = false;
        lobbyMusicPlayFailed = true;
      },
    );
  } catch {
    lobbyMusicPlayPending = false;
    lobbyMusicPlayFailed = true;
  }
}

export function startLobbyMusic(): void {
  if (typeof window === "undefined" || typeof Audio === "undefined" || !getMusicEnabled()) return;
  clearLobbyMusicFade();
  lobbyMusicGain = 1;
  if (lobbyMusicAudio) {
    applyMusicVolume(getMusicVolume());
    playLobbyMusic(lobbyMusicAudio);
    return;
  }

  try {
    const audio = new Audio("/audio/lobby.ogg?v=2");
    audio.preload = "none";
    audio.loop = true;
    lobbyMusicAudio = audio;
    lobbyMusicPlayFailed = false;
    lobbyMusicGestureRetryUsed = false;
    applyMusicVolume(getMusicVolume());
    playLobbyMusic(audio);
  } catch {
    // Ignore unavailable audio assets and browser playback restrictions.
  }
}

export function startLobbyMusicFromGesture(): void {
  if (!getMusicEnabled()) return;
  if (lobbyMusicPlayFailed) {
    if (lobbyMusicGestureRetryUsed) return;
    lobbyMusicGestureRetryUsed = true;
  }
  startLobbyMusic();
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
    applyMusicVolume(getMusicVolume());
    if (elapsed >= MUSIC_FADE_DURATION_MS) {
      clearLobbyMusicFade();
      lobbyMusicGain = 1;
      releaseLobbyMusic(audio);
    }
  }, 25);
}

export function getMusicEnabled(): boolean {
  if (typeof window === "undefined") return true;
  try {
    return localStorage.getItem(MUSIC_STORAGE_KEY) !== "false";
  } catch {
    return true;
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
      if (event.key === MUSIC_STORAGE_KEY) setEnabled(event.newValue !== "false");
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
    if (event.key === SOUND_VOLUME_STORAGE_KEY) {
      const volume = getSoundVolume();
      applySoundVolume(volume);
      window.dispatchEvent(new CustomEvent(SOUND_VOLUME_EVENT, { detail: volume }));
    }
    if (event.key === MUSIC_VOLUME_STORAGE_KEY) {
      const volume = getMusicVolume();
      applyMusicVolume(volume);
      window.dispatchEvent(new CustomEvent(MUSIC_VOLUME_EVENT, { detail: volume }));
    }
    if (event.key === MUSIC_STORAGE_KEY && event.newValue === "false") {
      stopLobbyMusic();
    }
  });
}

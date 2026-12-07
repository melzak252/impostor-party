import type { GameLanguage } from "../shared/protocol";
import { isNativeLocalizedQuestion } from "./questionsLocalized";
import { PL_POP_TRANSLATIONS } from "./questionsPlPop";
import { PL_PARTY_TRANSLATIONS } from "./questionsPlParty";
import { PL_TOPICS_TRANSLATIONS } from "./questionsPlTopics";

const translationCache = new Map<string, string>();
const TRANSLATE_TIMEOUT_MS = 2500;

const POLISH_OVERRIDES: Readonly<Record<string, string>> = {
  ...PL_POP_TRANSLATIONS,
  ...PL_PARTY_TRANSLATIONS,
  ...PL_TOPICS_TRANSLATIONS,
  "How many times do you poop on a normal day?": "Ile razy dziennie robisz kupę?",
  "How many days in a row is the longest you have worn the same underwear?": "Ile dni z rzędu najdłużej nosiłeś(-aś) tę samą bieliznę?",
};

export async function translateText(text: string, targetLang: GameLanguage): Promise<string> {
  if (targetLang === "en" || !text.trim()) return text;
  if (isNativeLocalizedQuestion(targetLang, text)) return text;
  if (targetLang === "pl") {
    const override = POLISH_OVERRIDES[text];
    if (override) return override;
  }
  const cacheKey = `${targetLang}\u0000${text}`;
  const cached = translationCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=${targetLang}&dt=t&q=${encodeURIComponent(text)}`;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(TRANSLATE_TIMEOUT_MS) });
    if (!response.ok) return text;
    const data: unknown = await response.json();
    if (!Array.isArray(data) || !Array.isArray(data[0])) return text;

    const parts: string[] = [];
    for (const part of data[0]) {
      if (!Array.isArray(part) || typeof part[0] !== "string") return text;
      parts.push(part[0]);
    }
    const translated = parts.join("");
    if (!translated) return text;

    translationCache.set(cacheKey, translated);
    return translated;
  } catch {
    return text;
  }
}

// No raw Issue text, investigation notes or internal links enter these templates.
const questions = {
  ja: {
    version: "Floorp のバージョンと OS の種類・バージョンを教えてください。",
    steps: "再現手順と、期待した動作・実際の動作を教えてください。",
  },
  en: {
    version:
      "Which version of Floorp and which operating system and version are you using?",
    steps:
      "How can we reproduce this? What did you expect, and what happened instead?",
  },
};

export type Locale = keyof typeof questions;
export type Topic = keyof typeof questions.ja;

export function questionText(reason: string) {
  const match = /^ask\/(ja|en)\/(steps|version)$/.exec(reason);
  if (!match) return null;
  return "Floorp Steward (Bot) — " +
    questions[match[1] as Locale][match[2] as Topic];
}

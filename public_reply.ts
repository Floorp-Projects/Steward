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

// Evidence is supplied by a trusted investigator, never inferred from report text.
export type Resolution =
  | { kind: "duplicate"; tracker: number; identical: boolean }
  | { kind: "resolved"; version: string; verified: boolean }
  | { kind: "design"; sourceIssue: number; approved: boolean }
  | { kind: "upstream"; bug: number; floorpAction: "none" | "required" };

const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
function notice(locale: Locale, ja: string, en: string) {
  if (locale !== "ja" && locale !== "en") return null;
  return "Floorp Steward (Bot) — " + (locale === "ja" ? ja : en);
}

export function mergedNotice(locale: Locale) {
  return notice(
    locale,
    "修正のマージと必要な検証が完了しました。リリースは未確認です。",
    "The fix has been merged and verified. Release of the fix has not been confirmed.",
  );
}

export function resolutionNotice(
  issue: number,
  value: Resolution,
  locale: Locale,
) {
  switch (value?.kind) {
    case "duplicate":
      if (
        !positive(value.tracker) || value.tracker === issue ||
        value.identical !== true
      ) return null;
      return notice(
        locale,
        `#${value.tracker} と同じ問題であることを確認しました。以後の対応はそちらで追跡します。`,
        `We confirmed this is a duplicate of #${value.tracker}. Please follow that issue for updates.`,
      );
    case "resolved":
      if (
        value.verified !== true || typeof value.version !== "string" ||
        !/^\d{1,6}(?:\.\d{1,6}){1,3}$/.test(value.version)
      ) return null;
      return notice(
        locale,
        `Floorp ${value.version} で解消を確認しました。`,
        `We confirmed this is resolved in Floorp ${value.version}.`,
      );
    case "design":
      if (
        value.approved !== true || !positive(value.sourceIssue) ||
        value.sourceIssue === issue
      ) return null;
      return notice(
        locale,
        `#${value.sourceIssue} で承認された仕様に沿った動作です。`,
        `This matches the approved behavior documented in #${value.sourceIssue}.`,
      );
    case "upstream": {
      if (value.floorpAction !== "none" || !positive(value.bug)) return null;
      const url = "https://bugzilla.mozilla.org/show_bug.cgi?id=" + value.bug;
      return notice(
        locale,
        "Firefox 側で追跡中です。Floorp 独自の対応は不要と確認しました。 " +
          url,
        "Tracked upstream in Firefox. No separate Floorp change is needed. " +
          url,
      );
    }
    default:
      return null;
  }
}

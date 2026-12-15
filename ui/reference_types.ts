export const referenceNames = {
  pull: "PR",
  commit: "コミット",
  qa: "QA 実行",
  jira: "Jira",
  confluence: "調査ページ",
};

export type PublicationNote = {
  event: "baseline" | "proposal" | "result";
  attempt: number;
  version: number;
  coverage: "record" | "formal" | "incomplete";
};

export type CaseLink = {
  kind: keyof typeof referenceNames;
  href: string;
  workflow?: "uncertain" | "rejected";
  notes?: PublicationNote[];
};

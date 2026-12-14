// This is also the server-side projection contract. It contains no case references.
export type OutcomeReport = {
  followUp: Pick<OutcomeReport, "reopenReasons" | "regression">;
  start: string;
  until: string;
  current: string;
  firstResponse: {
    count: number;
    eligible: number;
    meanSeconds: number | null;
    meanWorkingSeconds: number | null;
    meanWaitingSeconds: number | null;
    breakdownCount: number;
    noReceipt: number;
    unknownTime: number;
    unknownIntake: number;
  };
  reopenReasons: {
    total: number;
    recurrence: number;
    misclassification: number;
    other: number;
    unclassified: number;
  };
  regression: {
    fixed: number;
    confirmed: number;
    clear: number;
    unclassified: number;
    rate: number | null;
  };
};

// Include the source and option identifiers in the API's UTF-8 budget.
export function reasonProblem(command: string, reason: string) {
  if (/[\p{Cc}\p{Cs}\u2028\u2029\uFFFD]/u.test(reason)) {
    return "理由に使用できない文字があります。";
  }
  if (new TextEncoder().encode(command).length > 256) {
    return "理由を短くしてください。";
  }
}

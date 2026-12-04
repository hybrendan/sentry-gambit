export function hasInvalidBookGrade(analysis) {
  const evidence = analysis?.evidence;
  return analysis?.grade === "book" && evidence &&
    evidence.bestExpectedPoints - evidence.playedExpectedPoints > 0.05;
}

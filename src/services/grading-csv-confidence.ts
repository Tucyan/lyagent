// Match displayConfidencePercent while keeping the CSV value a numeric ratio.
// Remove floating point noise before truncation so 0.84999 never displays as 0.85.
export function csvConfidence(value: number): number {
  return Math.trunc(Number((value * 10_000).toPrecision(15))) / 10_000;
}

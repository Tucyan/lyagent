import { toUnits } from "./rubric-engine.js";

const scoreBands = [
  { label: "≥90%", minimumRate: 90 },
  { label: "80–89%", minimumRate: 80 },
  { label: "70–79%", minimumRate: 70 },
  { label: "60–69%", minimumRate: 60 },
  { label: "<60%", minimumRate: -Infinity },
] as const;

type GradingExportStatsRow = {
  studentNumber: string;
  reviewStatus: "confirmed" | "needs_review";
  earnedScore: number;
  possibleScore: number;
};

export interface GradingExportStats {
  totalCount: number;
  uniqueStudentCount: number;
  confirmedCount: number;
  needsReviewCount: number;
  averageScore: number | null;
  highestScore: number | null;
  lowestScore: number | null;
  hasUniformPossibleScore: boolean;
  commonPossibleScore: number | null;
  averageScoreRate: number | null;
  highestScoreRate: number | null;
  lowestScoreRate: number | null;
  passingCount: number;
  passingRate: number | null;
  scoreDistribution: Array<{ label: string; count: number; percentage: number }>;
}

export function summarizeGradingExportRows(rows: readonly GradingExportStatsRow[]): GradingExportStats {
  const totalCount = rows.length;
  const uniqueStudentCount = new Set(rows.map((row) => row.studentNumber)).size;
  let confirmedCount = 0;
  let needsReviewCount = 0;
  let scoreSum = 0;
  let highestScore = -Infinity;
  let lowestScore = Infinity;
  const possibleScores = new Set<number>();
  let rateSum = 0;
  let rateCount = 0;
  let highestScoreRate = -Infinity;
  let lowestScoreRate = Infinity;
  let passingCount = 0;
  const bands = scoreBands.map((band) => ({ ...band, count: 0 }));

  for (const row of rows) {
    if (row.reviewStatus === "confirmed") confirmedCount += 1;
    else needsReviewCount += 1;
    scoreSum += row.earnedScore;
    highestScore = Math.max(highestScore, row.earnedScore);
    lowestScore = Math.min(lowestScore, row.earnedScore);
    possibleScores.add(row.possibleScore);
    if (row.possibleScore > 0) {
      const rate = (row.earnedScore / row.possibleScore) * 100;
      rateSum += rate;
      rateCount += 1;
      highestScoreRate = Math.max(highestScoreRate, rate);
      lowestScoreRate = Math.min(lowestScoreRate, rate);

      const earned = toUnits(row.earnedScore) * 100;
      const possible = toUnits(row.possibleScore);
      if (earned >= possible * 60) passingCount += 1;
      const band = bands.find(({ minimumRate }) => earned >= possible * minimumRate);
      if (band) band.count += 1;
    }
  }

  return {
    totalCount,
    uniqueStudentCount,
    confirmedCount,
    needsReviewCount,
    averageScore: totalCount > 0 ? Number((scoreSum / totalCount).toFixed(2)) : null,
    highestScore: totalCount > 0 ? highestScore : null,
    lowestScore: totalCount > 0 ? lowestScore : null,
    hasUniformPossibleScore: possibleScores.size <= 1,
    commonPossibleScore: possibleScores.size === 1 ? rows[0]!.possibleScore : null,
    averageScoreRate: rateCount > 0 ? Number((rateSum / rateCount).toFixed(1)) : null,
    highestScoreRate: rateCount > 0 ? Number(highestScoreRate.toFixed(1)) : null,
    lowestScoreRate: rateCount > 0 ? Number(lowestScoreRate.toFixed(1)) : null,
    passingCount,
    passingRate: rateCount > 0 ? Number(((passingCount / rateCount) * 100).toFixed(1)) : null,
    scoreDistribution: bands.map(({ label, count }) => ({
      label,
      count,
      percentage: rateCount > 0 ? Number(((count / rateCount) * 100).toFixed(1)) : 0,
    })),
  };
}

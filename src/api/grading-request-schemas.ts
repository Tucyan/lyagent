import { z } from "zod";

export const confirmSchema = z.object({
  expectedVersion: z.number().int().positive(),
  reviewNote: z.string().max(4_000).default(""),
  acknowledgedReasons: z.array(z.string()).default([]),
});
export const courseFilterSchema = z.object({ courseId: z.string().uuid().optional() });

import { z } from "zod";

const points = z.number().int().min(0).max(100_000);

/** The admin's referral rules. levelPoints[0] is level 1 (whoever owns the code). */
export const referralRulesSchema = z
  .object({
    joinerPoints: points,
    levelPoints: z.array(points).min(1, "Give at least the points for level 1.").max(50),
    deeperPoints: points,
    milestoneBasis: z.enum(["network", "direct"]),
    // the main account at the top of the tree (an admin), and what it earns for every new person
    rootUserId: z.string().uuid().nullable().optional(),
    rootPoints: points.optional(),
  })
  .strict();

/** A code a person chooses for themselves. */
export const changeCodeSchema = z.object({ code: z.string().trim().min(1, "Enter a code.").max(20) }).strict();

export const adjustPointsSchema = z
  .object({
    points: z.number().int().min(-100_000).max(100_000).refine((n) => n !== 0, "Give a number of points other than 0."),
    reason: z.string().trim().min(5, "Give a reason (it is shown to the person).").max(500),
  })
  .strict();

export const reverseEntrySchema = z.object({ reason: z.string().trim().min(5, "Give a reason.").max(500) }).strict();

export const milestonesSchema = z
  .object({
    milestones: z
      .array(
        z
          .object({
            id: z.string().uuid().optional(),
            level: z.number().int().min(1).max(1000),
            name: z.string().trim().min(1, "Name every milestone.").max(80),
            target: z.number().int().min(1).max(10_000_000),
            points,
            benefits: z.string().trim().max(1000).nullable().optional(),
            isActive: z.boolean(),
          })
          .strict(),
      )
      .max(100),
  })
  .strict()
  .superRefine((v, ctx) => {
    const seen = new Set();
    v.milestones.forEach((m, i) => {
      if (seen.has(m.level)) ctx.addIssue({ code: "custom", path: ["milestones", i, "level"], message: `Level ${m.level} is used twice.` });
      seen.add(m.level);
    });
  });

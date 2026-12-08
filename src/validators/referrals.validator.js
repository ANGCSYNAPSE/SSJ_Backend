import { z } from "zod";

const points = z.number().int().min(0).max(100_000);

/**
 * The admin's referral rules. levelPoints[0] is level 1 (whoever owns the code); the levels above earn uplinePercents of it. masterPercent: the main account's share of every registration, as a percentage of the level-1 reward.
 */
export const referralRulesSchema = z
  .object({
    welcomePoints: points,
    referralBonusPoints: points,
    levelPoints: z.array(points).min(1, "Give at least the points for level 1.").max(50),
    // the levels above the referrer, as a percentage of the direct reward: [level 2, level 3, ...], then every level after
    uplinePercents: z.array(z.number().min(0).max(100)).max(49).optional(),
    deeperPercent: z.number().min(0).max(100).optional(),
    // older admin panels send points per level instead (turned into percentages on save)
    deeperPoints: points.optional(),
    milestoneBasis: z.enum(["network", "direct"]),
    rootUserId: z.string().uuid().nullable().optional(),
    masterPercent: z.number().min(0).max(100),
    // offer numbers members may end their code with (ROHIT300 gives 300 points to whoever joins); older panels leave it out
    codeOffers: z
      .array(z.number().int().min(1, "An offer is at least 1 point.").max(100_000))
      .max(3, "At most 3 offers.")
      .refine((l) => new Set(l).size === l.length, "Each offer must be a different number.")
      .optional(),
    // older admin panels still send these; they are worked out from the others now
    joinerPoints: points.optional(),
    rootPoints: points.optional(),
  })
  .strict()
  .transform(({ joinerPoints: _joiner, rootPoints: _root, ...rules }) => rules);

/** A code a person chooses for themselves. */
export const changeCodeSchema = z.object({ code: z.string().trim().min(1, "Enter a code.").max(30), slot: z.union([z.literal(1), z.literal(2)]).optional() }).strict();

export const adjustPointsSchema = z
  .object({
    points: z.number().int().min(-100_000).max(100_000).refine((n) => n !== 0, "Give a number of points other than 0."),
    reason: z.string().trim().min(5, "Give a reason (it is shown to the person).").max(500),
    // a promotion is a gift from a campaign or special activity (always added); an adjustment corrects a balance
    kind: z.enum(["adjustment", "promotion"]).default("adjustment"),
  })
  .strict()
  .refine((v) => v.kind !== "promotion" || v.points > 0, { message: "Promotional points can only be added.", path: ["points"] });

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
            // a rank's metal and step (3 is the first step in a metal, 1 the last); none for a plain milestone
            tier: z.enum(["bronze", "silver", "gold", "platinum", "diamond", "crown", "arc"]).nullable().optional(),
            division: z.number().int().min(1).max(3).nullable().optional(),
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

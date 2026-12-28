import { z } from "zod";
import { LEGACY_RANK_TIERS, RANK_TIERS } from "../config/ranks.js";

const points = z.number().int().min(0).max(100_000);

/**
 * The admin's referral rules, all whole points. levelPoints[0] is what whoever owns the code earns; levelPoints[1], [2] ... what
 * the people above them earn from the same join, nearest first; deeperPoints what everyone further up, to the top, earns. Each
 * level earns the same or less than the one below it, so the nearest person always gets the most.
 */
export const referralRulesSchema = z
  .object({
    welcomePoints: points,
    referralBonusPoints: points,
    levelPoints: z.array(points).min(1, "Give the points for the owner of the code.").max(50),
    deeperPoints: points.optional(),
    milestoneBasis: z.enum(["network", "direct"]),
    rootUserId: z.string().uuid().nullable().optional(),
    // offer numbers members may end their code with (ROHIT300 gives 300 points to whoever joins); older panels leave it out
    codeOffers: z
      .array(z.number().int().min(1, "An offer is at least 1 point.").max(100_000))
      .max(3, "At most 3 offers.")
      .refine((l) => new Set(l).size === l.length, "Each offer must be a different number.")
      .optional(),
    // older admin panels still send these; they are worked out from the others (or turned into points) now
    joinerPoints: points.optional(),
    rootPoints: points.optional(),
    masterPercent: z.number().min(0).max(100).optional(),
    uplinePercents: z.array(z.number().min(0).max(100)).max(49).optional(),
    deeperPercent: z.number().min(0).max(100).optional(),
  })
  .strict()
  .refine(
    (r) => {
      if (r.uplinePercents) return true; // an older panel's percentages: nothing to compare yet
      const list = [...r.levelPoints, r.deeperPoints ?? 0];
      return list.every((p, i) => i === 0 || p <= list[i - 1]);
    },
    { message: "Each level should earn the same or less than the one below it: the nearest person gets the most.", path: ["levelPoints"] },
  )
  .transform(({ joinerPoints: _joiner, rootPoints: _root, masterPercent: _master, ...rules }) => rules);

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
            // the rank (Star … Crown Ambassador; the earlier ladder's metals still read); none for a plain milestone
            tier: z.enum([...new Set([...RANK_TIERS, ...LEGACY_RANK_TIERS])]).nullable().optional(),
            // a step within the earlier ladder's metal (3, 2, 1); the new ranks have none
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

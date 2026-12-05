import { sql } from "../config/database.js";
import { env } from "../config/env.js";
import { rowToEntity } from "../db/sqlRepository.js";
import { ApiError } from "../utils/ApiError.js";
import { inr } from "./pdf.service.js";

/**
 * Sevas (donations) as the three places that show them need them: the public feed, a person's own account, and the
 * receipt. Everything that reads the columns added by migration 056 also works before that migration has run.
 */

/** Postgres "column does not exist": migration 056 has not been run yet. */
export const missingColumn = (error) => error?.code === "42703";

export const sevaReceiptNo = (id) => `SJ-DON-${String(id).replace(/-/g, "").slice(0, 8).toUpperCase()}`;

/** How a seva was paid, in words, for receipts and emails. */
export function paymentWords(d) {
  if (d.source !== "manual") return d.razorpayPaymentId ? `Online via Razorpay (${d.razorpayPaymentId})` : "Online via Razorpay";
  const how = { cash: "Cash", upi: "UPI", bank: "Bank transfer", cheque: "Cheque" }[d.payMethod] ?? "Received by the team";
  return d.reference ? `${how} (${d.reference})` : how;
}

/**
 * What a donor wrote for a "Seva of Own Wish" (the dialog saves it as the first line of the message, after "Seva wish:").
 */
const wishOf = (d) => {
  if (d.sevaType !== "your-choice") return null;
  const found = /^Seva wish:\s*(.+)/.exec(d.message ?? "");
  return found ? found[1].trim().slice(0, 200) : null;
};

/** One offering as the public sees it. The team's wording wins; a private giver's name and words are never shown. */
export const publicSeva = (d) => ({
  name: d.anonymous ? "Anonymous" : d.publicName || d.donorName,
  amount: d.amountInRupees,
  cause: d.publicTitle || d.cause,
  title: d.publicTitle || null,
  sevaType: d.sevaType ?? null,
  wish: d.anonymous ? null : d.publicWish || wishOf(d),
  time: d.createdAt,
});

/**
 * A person's own sevas, newest first: those linked to their account, and those given with their email address that are
 * linked to no account.
 */
export async function donationsOfUser(user, statuses = ["paid"]) {
  let rows;
  try {
    rows = await sql(
      `SELECT * FROM donations
        WHERE status::text = ANY($3::text[]) AND (user_id = $1 OR (user_id IS NULL AND lower(email) = lower($2)))
        ORDER BY created_at DESC`,
      [user.id, user.email, statuses],
    );
  } catch (error) {
    if (!missingColumn(error)) throw error;
    rows = await sql(`SELECT * FROM donations WHERE status::text = ANY($2::text[]) AND lower(email) = lower($1) ORDER BY created_at DESC`, [user.email, statuses]);
  }
  return rows.map(rowToEntity);
}

const day = (value) => new Date(value ?? Date.now()).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" });

/** The PDF's fonts have Latin letters only. */
const printable = (value) => Boolean(value) && !/[^\x20-\x7E\xA0-\xFF]/.test(value);

/**
 * The receipt for one paid seva. `owner` (a person asking for their own) makes anyone else's look like it does not exist.
 */
export function sevaDocument(donation, owner) {
  const mine = !owner || (donation && (donation.userId ? donation.userId === owner.id : donation.email?.toLowerCase() === owner.email?.toLowerCase()));
  if (!donation || !mine) throw ApiError.notFound("Seva not found.");
  if (donation.status !== "paid") throw ApiError.badRequest("Only a seva that was received has a receipt.");

  const siteUrl = env.siteUrl.replace(/^https?:\/\//, "");
  const amount = Number(donation.amountInRupees);
  const discount = Number(donation.pointsDiscount ?? 0); // part of the seva paid with points
  const name = !printable(donation.donorName) && printable(owner?.fullName) ? owner.fullName : donation.donorName;
  const number = sevaReceiptNo(donation.id);

  return {
    kind: "receipt",
    fileName: `Shyam-Jagat-Receipt-${number}`,
    data: {
      title: "RECEIPT",
      numberLabel: "Receipt no",
      number,
      date: day(donation.paidAt ?? donation.updatedAt),
      status: "PAID",
      statusTone: "good",
      billedTo: { name, email: donation.email ?? "", mobile: donation.phone ?? "" },
      lines: [
        {
          description: printable(donation.cause) ? `${donation.cause} - seva offering` : "Seva offering",
          reference: paymentWords(donation),
          amount: discount > 0 ? Number(donation.originalAmount) : amount,
        },
        ...(discount > 0 ? [{ description: `Paid with ${Number(donation.pointsRedeemed)} reward points`, reference: "Points wallet", amount: -discount }] : []),
      ],
      summary: [
        ...(discount > 0
          ? [
              { label: "Seva amount", value: inr(Number(donation.originalAmount)) },
              { label: "Points discount", value: `- ${inr(discount)}` },
            ]
          : []),
        { label: "Amount received", value: inr(amount), strong: true, tone: "good" },
      ],
      notes: [
        ...(printable(donation.dedicatedTo) ? [`Offered in the name of ${donation.dedicatedTo}.`] : []),
        `Thank you for your seva. Refunds, if any, are handled as described in our Refund Policy on ${siteUrl}/refund-policy.`,
      ],
      supportEmail: env.supportEmail,
      siteUrl,
    },
  };
}

import { z } from "zod/v4";
import { eq } from "drizzle-orm";
import { schema, type Db } from "./db/client";

export const settingsSchema = z.object({
  pricing: z
    .object({
      listPriceCents: z.number().int().min(100).default(3999),
      targetMarginPct: z.number().min(0).max(90).default(30),
      minProfitCents: z.number().int().min(0).default(700),
      /** Etsy fee assumptions — verify in Shop Manager → Finances. Used only when actual fees are unavailable. */
      etsyListingFeeCents: z.number().int().min(0).default(20),
      etsyTransactionFeePct: z.number().min(0).max(30).default(6.5),
      etsyPaymentFeePct: z.number().min(0).max(30).default(3),
      etsyPaymentFixedCents: z.number().int().min(0).default(25),
      offsiteAdsFeePct: z.number().min(0).max(30).default(0),
      discountPct: z.number().min(0).max(90).default(0),
      buyerShippingChargeCents: z.number().int().min(0).default(0),
    })
    .prefault({}),
  production: z
    .object({
      minEffectiveDpi: z.number().int().min(72).max(1200).default(300),
      allowUpscaledArt: z.boolean().default(false),
      maxUpscaleFactor: z.number().min(1).max(8).default(2),
      shippingMethod: z.number().int().min(1).max(4).default(1),
      maxPdfBytes: z.number().int().min(1_000_000).default(300_000_000),
    })
    .prefault({}),
  listing: z
    .object({
      whoMade: z.enum(["i_did", "someone_else", "collective"]).default("i_did"),
      personalizationMaxChars: z.number().int().min(50).max(1024).default(256),
      productionDaysMin: z.number().int().min(1).default(3),
      productionDaysMax: z.number().int().min(1).default(7),
      aiDisclosure: z
        .string()
        .default(
          "How this book is made: I write and design each story using AI-assisted tools that I prompt, review and edit by hand, and the illustrations are AI-generated from my original character designs. Every book is checked by me before printing.",
        ),
      productionPartnerDisclosure: z
        .string()
        .default("Printed and shipped by my production partner (a print-on-demand printer) — not printed by hand by me."),
      returnsPolicySummary: z
        .string()
        .default("Because each book is personalized, I can't accept returns for change of mind. If your book arrives damaged or misprinted, message me within 14 days for a free reprint."),
    })
    .prefault({}),
  notifications: z
    .object({
      budgetWarnPct: z.number().min(1).max(100).default(80),
      tokenExpiryWarnDays: z.number().int().min(1).default(7),
      orderDeadlineWarnHours: z.number().int().min(1).default(48),
    })
    .prefault({}),
  automation: z
    .object({
      receiptPollMinutes: z.number().int().min(5).max(1440).default(30),
    })
    .prefault({}),
});

export type Settings = z.infer<typeof settingsSchema>;

export function parseSettings(raw: unknown): Settings {
  const r = settingsSchema.safeParse(raw ?? {});
  return r.success ? r.data : settingsSchema.parse({});
}

export async function getPreferences(db: Db, workspaceId: string) {
  const [p] = await db.select().from(schema.preferences).where(eq(schema.preferences.workspaceId, workspaceId));
  if (!p) throw new Error("Workspace preferences missing");
  return { ...p, parsed: parseSettings(p.settings) };
}

export const DEFAULT_RETENTION: { dataClass: (typeof schema.retentionPolicies.$inferInsert)["dataClass"]; retainDays: number }[] = [
  { dataClass: "child_personalization", retainDays: 30 },
  { dataClass: "child_photo", retainDays: 7 },
  { dataClass: "generated_intermediates", retainDays: 30 },
  { dataClass: "order_pii", retainDays: 90 },
  { dataClass: "job_logs", retainDays: 180 },
  { dataClass: "clarification_drafts", retainDays: 60 },
];

export const DEFAULT_BUDGETS: { scope: "all" | "ai" | "production" | "shipping"; period: "daily" | "weekly" | "monthly" | "per_job" | "per_order"; limitCents: number }[] = [
  { scope: "ai", period: "daily", limitCents: 2000 },
  { scope: "ai", period: "monthly", limitCents: 20000 },
  { scope: "ai", period: "per_job", limitCents: 500 },
  { scope: "production", period: "daily", limitCents: 0 },
  { scope: "production", period: "weekly", limitCents: 0 },
  { scope: "production", period: "monthly", limitCents: 0 },
  { scope: "production", period: "per_order", limitCents: 3000 },
  { scope: "all", period: "monthly", limitCents: 25000 },
];

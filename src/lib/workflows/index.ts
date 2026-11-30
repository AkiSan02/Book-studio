import "../server-guard";
import { eq } from "drizzle-orm";
import { schema } from "../db/client";
import { registerHandler, hasHandler, type JobContext, type JobOutcome } from "../jobs/queue";
import { generateBook, isOutcome } from "./book";
import { handleIngest, handlePrepare, handleSubmitProduction, handleSendToProduction, handleSyncTracking } from "./orders";
import { handleSyncDraft, handlePublish } from "./listings";
import { handleResearchSearch } from "./research";
import { handleRetention, handleMaintain } from "./maintenance";
import { PermanentError } from "../errors";
import type { Manuscript } from "../book/manuscript";

async function handleBookGenerate(ctx: JobContext): Promise<JobOutcome> {
  const p = ctx.job.payload as { bookId: string; approvalId?: string; manuscript?: Manuscript };
  const r = await generateBook(ctx, { bookId: p.bookId, approvalId: p.approvalId ?? null, workflowId: "book.generate", manuscriptOverride: p.manuscript ?? null });
  if (isOutcome(r)) return r;
  const [book] = await ctx.db.select().from(schema.books).where(eq(schema.books.id, p.bookId));
  if (!book) throw new PermanentError("Book vanished");
  return { status: "succeeded", result: { bookId: r.bookId, version: r.version, qaPassed: r.qa.passed, preflightPassed: r.preflight?.passed ?? false } };
}

export function registerAllHandlers() {
  if (hasHandler("book.generate")) return;
  registerHandler("book.generate", handleBookGenerate);
  registerHandler("research.etsy_search", handleResearchSearch);
  registerHandler("listing.sync_draft", handleSyncDraft);
  registerHandler("listing.publish", handlePublish);
  registerHandler("order.ingest", handleIngest);
  registerHandler("order.prepare", handlePrepare);
  registerHandler("order.submit_production", handleSubmitProduction);
  registerHandler("order.send_to_production", handleSendToProduction);
  registerHandler("order.sync_tracking", handleSyncTracking);
  registerHandler("retention.sweep", handleRetention);
  registerHandler("integrations.maintain", handleMaintain);
}

import Link from "next/link";
import { desc, eq } from "drizzle-orm";
import { schema } from "@/lib/db/client";
import { pageCtx } from "@/lib/queries";
import { hasRole } from "@/lib/auth";
import { THEMES, THEME_IDS } from "@/lib/book/themes";
import { configuredProviders } from "@/lib/config/env";
import { Card, EmptyState, Field, PageHeader, SampleBadge, StatusBadge, fmtDate } from "@/components/ui";
import { ActionForm, ConfirmAction, SubmitButton } from "@/components/client";
import { approveTemplateAction, createTemplateAction, generateSampleAction } from "@/app/actions/content";
import { createListingAction } from "@/app/actions/content";

export default async function BooksPage() {
  const { db, ws, tz, u } = await pageCtx();
  const templates = await db.select().from(schema.bookTemplates).where(eq(schema.bookTemplates.workspaceId, ws)).orderBy(desc(schema.bookTemplates.createdAt));
  const books = await db.select().from(schema.books).where(eq(schema.books.workspaceId, ws)).orderBy(desc(schema.books.updatedAt)).limit(50);
  const products = await db.select().from(schema.printerProducts).where(eq(schema.printerProducts.workspaceId, ws));
  const cp = configuredProviders();
  const op = hasRole(u, "operator");
  return (
    <>
      <PageHeader title="Books" subtitle="A template is a product concept (theme, page count, printer product, story and illustration providers). Generate a sample with a placeholder name, proof it, then approve it for listing." />
      {op ? (
        <Card title="New book template">
          <ActionForm action={createTemplateAction} className="grid gap-x-4 sm:grid-cols-2">
            <Field label="Name" htmlFor="t-name"><input id="t-name" className="input" name="name" placeholder="e.g. Kingdom in the Clouds" maxLength={80} /></Field>
            <Field label="Theme" htmlFor="t-theme" hint="Original stories written for this app; no franchise characters.">
              <select id="t-theme" className="input" name="theme">{THEME_IDS.map((t) => <option key={t} value={t}>{THEMES[t].label}</option>)}</select>
            </Field>
            <Field label="Printer product" htmlFor="t-prod" hint="Page count follows the product's print areas. Manage products in Integrations.">
              <select id="t-prod" className="input" name="printerProductId">
                {products.map((p) => <option key={p.id} value={p.id}>{p.title}</option>)}
                <option value="">SAMPLE spec (testing only)</option>
              </select>
            </Field>
            <Field label="Story pages (when no printer product)" htmlFor="t-pages"><input id="t-pages" className="input" name="pageCount" type="number" min={2} max={14} defaultValue={9} /></Field>
            <Field label="Story writer" htmlFor="t-story">
              <select id="t-story" className="input" name="storyProvider">
                <option value="template">Built-in template writer (offline, free)</option>
                <option value="anthropic" disabled={!cp.anthropic}>Claude (Anthropic API){cp.anthropic ? "" : " — key not configured"}</option>
              </select>
            </Field>
            <Field label="Illustrations" htmlFor="t-ill">
              <select id="t-ill" className="input" name="illustrationProvider">
                <option value="sample">SAMPLE illustrator (offline placeholder art)</option>
                <option value="openai" disabled={!cp.openai}>OpenAI Images{cp.openai ? "" : " — key not configured"}</option>
                <option value="gemini" disabled={!cp.gemini}>Google Gemini{cp.gemini ? "" : " — key not configured"}</option>
                <option value="manual">Manual upload (Midjourney, Canva, artist…)</option>
              </select>
            </Field>
            <Field label="Layout" htmlFor="t-layout">
              <select id="t-layout" className="input" name="layoutStyle"><option value="text_panel">Text panel over illustration</option><option value="facing_text">Text page with soft art background</option></select>
            </Field>
            <Field label="Style notes (no artist names)" htmlFor="t-style"><input id="t-style" className="input" name="styleNotes" maxLength={300} placeholder="e.g. soft pastel watercolor, rounded shapes" /></Field>
            <div className="sm:col-span-2"><SubmitButton>Create template</SubmitButton></div>
          </ActionForm>
        </Card>
      ) : null}
      <Card title="Templates">
        {templates.length === 0 ? <EmptyState title="No templates yet" body="Create one above." /> : (
          <div className="overflow-x-auto">
            <table className="data">
              <thead><tr><th>Template</th><th>Theme</th><th>Story pages</th><th>Providers</th><th>Status</th><th>Actions</th></tr></thead>
              <tbody>
                {templates.map((t) => (
                  <tr key={t.id}>
                    <td>{t.name}<SampleBadge show={t.isSample} /></td>
                    <td>{THEMES[t.theme as keyof typeof THEMES]?.label ?? t.theme}</td>
                    <td>{t.pageCount}</td>
                    <td className="text-xs">{t.storyProvider} / {t.illustrationProvider}</td>
                    <td><StatusBadge status={t.status} /></td>
                    <td>
                      <div className="flex flex-wrap gap-2">
                        {op ? <ActionForm action={generateSampleAction}><input type="hidden" name="templateId" value={t.id} /><SubmitButton className="btn" pendingText="Generating (≈20 s)…">Generate sample</SubmitButton></ActionForm> : null}
                        {t.sampleBookId ? <Link className="btn" href={`/workspace/books/${t.sampleBookId}`}>Proof</Link> : null}
                        {hasRole(u, "admin") && t.status !== "approved" && t.sampleBookId ? <ConfirmAction action={approveTemplateAction} fields={{ templateId: t.id }} label="Approve" title="Approve this template?" confirmLabel="Approve" body="Confirms you reviewed the sample proof (story, art, layout, disclosures). Material changes later need re-approval." /> : null}
                        {t.status === "approved" && op ? <ActionForm action={createListingAction}><input type="hidden" name="templateId" value={t.id} /><SubmitButton className="btn">Create listing</SubmitButton></ActionForm> : null}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <Card title="Books (samples, proofs and orders)">
        {books.length === 0 ? <p className="muted text-sm">No books yet.</p> : (
          <table className="data">
            <thead><tr><th>Title</th><th>Kind</th><th>Version</th><th>Status</th><th>Updated</th></tr></thead>
            <tbody>
              {books.map((b) => (
                <tr key={b.id}>
                  <td><Link href={`/workspace/books/${b.id}`}>{b.title || "Untitled"}</Link><SampleBadge show={b.isSample} /></td>
                  <td>{b.kind}</td><td>v{b.currentVersion}</td><td><StatusBadge status={b.status} /></td><td className="muted text-xs">{fmtDate(b.updatedAt, tz)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </>
  );
}

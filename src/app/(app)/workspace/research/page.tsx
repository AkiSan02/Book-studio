import { desc, eq } from "drizzle-orm";
import { schema } from "@/lib/db/client";
import { pageCtx } from "@/lib/queries";
import { hasRole } from "@/lib/auth";
import { CRITERIA_LABELS, suggestAngles, type CriteriaKey } from "@/lib/workflows/research";
import { Badge, Card, EmptyState, Field, Notice, PageHeader, SampleBadge, fmtDate } from "@/components/ui";
import { ActionForm, SubmitButton } from "@/components/client";
import { createOpportunityAction, importResearchAction, researchSearchAction } from "@/app/actions/content";
import type { Signal } from "@/lib/db/schema";

const PROV: Record<Signal["provenance"], { tone: "ok" | "info" | "warn"; label: string }> = {
  measured: { tone: "ok", label: "measured" },
  public: { tone: "info", label: "public" },
  estimate: { tone: "warn", label: "ESTIMATE" },
};

export default async function ResearchPage() {
  const { db, ws, tz, u, prefs } = await pageCtx();
  const items = await db.select().from(schema.researchItems).where(eq(schema.researchItems.workspaceId, ws)).orderBy(desc(schema.researchItems.retrievedAt)).limit(100);
  const opps = await db.select().from(schema.opportunities).where(eq(schema.opportunities.workspaceId, ws)).orderBy(desc(schema.opportunities.totalScore));
  const angles = suggestAngles(items.map((i) => i.title));
  const op = hasRole(u, "operator");
  return (
    <>
      <PageHeader title="Market research" subtitle="Uses Etsy's official public search endpoint only. Etsy's API does not expose competitors' sales, revenue, views or conversion; numbers from third-party tools can be imported but are always labeled as estimates." />
      {prefs.testMode ? <Notice tone="info">Test mode: searches return SANDBOX example rows, not real Etsy listings.</Notice> : null}
      <Notice tone="warn">Never copy competitor artwork, photos, descriptions, story text, brand names or distinctive design. Competitor text you store is used only to check our books for accidental overlap.</Notice>
      {op ? (
        <div className="grid gap-5 lg:grid-cols-2">
          <Card title="Search active Etsy listings">
            <ActionForm action={researchSearchAction} className="flex gap-2">
              <input className="input" name="keywords" placeholder="personalized princess book" minLength={3} required />
              <SubmitButton>Search</SubmitButton>
            </ActionForm>
          </Card>
          <Card title="Import CSV (manual / third-party export)">
            <ActionForm action={importResearchAction}>
              <input className="input" type="file" name="file" accept=".csv,text/csv" required />
              <p className="muted my-2 text-xs">Columns: title,url,price,favorites,reviews,listing_age_days,personalized,type,est_monthly_sales,est_monthly_revenue,tool. Only import data whose source terms allow it.</p>
              <SubmitButton className="btn">Import</SubmitButton>
            </ActionForm>
          </Card>
        </div>
      ) : null}
      <Card title="Opportunities">
        {opps.length === 0 ? <p className="muted text-sm">No scored ideas yet.</p> : (
          <table className="data">
            <thead><tr><th>Idea</th><th>Score</th><th>Angle</th></tr></thead>
            <tbody>{opps.map((o) => <tr key={o.id}><td>{o.title}<SampleBadge show={o.isSample} /><div className="muted text-xs">{o.concept}</div></td><td className="font-semibold">{o.totalScore}/100</td><td className="text-sm">{o.differentiatedAngle}</td></tr>)}</tbody>
          </table>
        )}
        {op ? (
          <details className="mt-3">
            <summary className="cursor-pointer font-semibold">Score a new idea</summary>
            <ActionForm action={createOpportunityAction} className="mt-2 grid gap-x-4 sm:grid-cols-2">
              <Field label="Title"><input className="input" name="title" required /></Field>
              <Field label="Concept"><input className="input" name="concept" /></Field>
              <Field label="Differentiated angle" hint={`Suggestions: ${angles.join(" · ")}`}><input className="input" name="angle" /></Field>
              {(Object.keys(CRITERIA_LABELS) as CriteriaKey[]).map((k) => <Field key={k} label={`${CRITERIA_LABELS[k]} (0–10)`}><input className="input" type="number" min={0} max={10} name={k} defaultValue={5} /></Field>)}
              <div className="sm:col-span-2"><SubmitButton>Score</SubmitButton></div>
            </ActionForm>
          </details>
        ) : null}
      </Card>
      <Card title="Collected listings & signals">
        {items.length === 0 ? <EmptyState title="No research yet" body="Run a search or import a CSV." /> : (
          <div className="overflow-x-auto">
            <table className="data">
              <thead><tr><th>Listing</th><th>Signals (with provenance)</th><th>Source · retrieved</th></tr></thead>
              <tbody>{items.map((i) => (
                <tr key={i.id}>
                  <td>{i.url ? <a href={i.url} target="_blank" rel="noreferrer nofollow">{i.title}</a> : i.title}<SampleBadge show={i.isSample} /></td>
                  <td className="text-xs">{Object.entries(i.signals).map(([k, s]) => <div key={k}>{k}: <strong>{String(s.value)}</strong> <Badge tone={PROV[s.provenance].tone} title={s.source}>{PROV[s.provenance].label}</Badge></div>)}</td>
                  <td className="muted text-xs">{i.source} · {fmtDate(i.retrievedAt, tz)}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}

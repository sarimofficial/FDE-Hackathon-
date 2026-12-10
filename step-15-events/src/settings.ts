// Per-company settings (step 07, prompt 5): stored in the company's sales database
// (db/migrations/0008, under row-level security) and cached in Workers KV.
//
// The cache key is tenantKey(ctx, "settings") = org:<orgId>:settings, built from the
// verified context, so one company's cached settings can never answer for another.
// An update writes Neon first, then deletes the key; the next read refills it.
// KV is eventually consistent: another location may serve the old value until its
// copy expires, so the TTL is kept short (CACHE_SECONDS).
import type { Client } from "pg";
import { z } from "zod";
import type { TenantContext } from "./tenancy/context";
import { tenantKey } from "./tenancy/names";

export const CACHE_SECONDS = 300;

export const DEFAULT_SETTINGS = { currency: "PKR", fiscal_year_start_month: 7, large_order_threshold: 100000 } as const;

export const Settings = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/),
  fiscal_year_start_month: z.number().int().min(1).max(12),
  large_order_threshold: z.number().positive(),
  // null while the company still uses the defaults (no row saved yet).
  updated_at: z.string().nullable(),
});
export type Settings = z.infer<typeof Settings>;

export interface SettingsChange {
  currency?: string;
  fiscal_year_start_month?: number;
  large_order_threshold?: number;
}

export const GET_SETTINGS_SQL = `
  SELECT currency, fiscal_year_start_month::int AS fiscal_year_start_month,
         large_order_threshold::float8 AS large_order_threshold, updated_at
  FROM public.company_settings WHERE org_id = $1`;

// Insert the row with defaults for anything not given, or change only the given fields.
export const UPSERT_SETTINGS_SQL = `
  INSERT INTO public.company_settings AS s (org_id, currency, fiscal_year_start_month, large_order_threshold, updated_by)
  VALUES ($1, coalesce($2::text, 'PKR'), coalesce($3::smallint, 7), coalesce($4::numeric, 100000), $5)
  ON CONFLICT (org_id) DO UPDATE SET
    currency = coalesce($2::text, s.currency),
    fiscal_year_start_month = coalesce($3::smallint, s.fiscal_year_start_month),
    large_order_threshold = coalesce($4::numeric, s.large_order_threshold),
    updated_at = now(),
    updated_by = $5
  RETURNING currency, fiscal_year_start_month::int AS fiscal_year_start_month,
            large_order_threshold::float8 AS large_order_threshold, updated_at`;

type Row = { currency: string; fiscal_year_start_month: number; large_order_threshold: number; updated_at: Date | null };

function fromRow(row: Row | undefined): Settings {
  if (!row) return { ...DEFAULT_SETTINGS, updated_at: null };
  return {
    currency: row.currency,
    fiscal_year_start_month: row.fiscal_year_start_month,
    large_order_threshold: row.large_order_threshold,
    updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

export async function readSettings(pg: Client, orgId: string): Promise<Settings> {
  return fromRow((await pg.query<Row>(GET_SETTINGS_SQL, [orgId])).rows[0]);
}

export async function writeSettings(pg: Client, ctx: Pick<TenantContext, "orgId" | "userId">, change: SettingsChange): Promise<Settings> {
  const { rows } = await pg.query<Row>(UPSERT_SETTINGS_SQL, [
    ctx.orgId,
    change.currency ?? null,
    change.fiscal_year_start_month ?? null,
    change.large_order_threshold ?? null,
    ctx.userId,
  ]);
  return fromRow(rows[0]);
}

export const settingsKey = (ctx: Pick<TenantContext, "orgId">) => tenantKey(ctx, "settings");

// The cached copy, or null on a miss. A value that does not parse (an older shape,
// say) counts as a miss rather than reaching the model.
export async function cachedSettings(cache: KVNamespace, ctx: Pick<TenantContext, "orgId">): Promise<Settings | null> {
  const parsed = Settings.safeParse(await cache.get(settingsKey(ctx), "json"));
  return parsed.success ? parsed.data : null;
}

export async function cacheSettings(cache: KVNamespace, ctx: Pick<TenantContext, "orgId">, settings: Settings): Promise<void> {
  await cache.put(settingsKey(ctx), JSON.stringify(settings), { expirationTtl: CACHE_SECONDS });
}

export async function forgetSettings(cache: KVNamespace, ctx: Pick<TenantContext, "orgId">): Promise<void> {
  await cache.delete(settingsKey(ctx));
}

import { z } from "zod/v4";

const bool = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === "" ? def : ["1", "true", "yes", "on"].includes(v.toLowerCase())));

const optional = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() !== "" ? v.trim() : undefined));

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  APP_URL: z.string().default("http://localhost:3000"),
  APP_NAME: z.string().default("Book Studio"),
  APP_ENCRYPTION_KEY: optional,
  SETUP_TOKEN: optional,
  CRON_SECRET: optional,
  TEST_MODE: bool(true),
  DATABASE_URL: optional,
  PGLITE_DIR: z.string().default(".data/pglite"),
  STORAGE_DRIVER: z.enum(["local", "s3"]).default("local"),
  STORAGE_DIR: z.string().default("storage"),
  S3_BUCKET: optional,
  S3_REGION: optional,
  S3_ENDPOINT: optional,
  S3_ACCESS_KEY_ID: optional,
  S3_SECRET_ACCESS_KEY: optional,
  ETSY_KEYSTRING: optional,
  ETSY_SHARED_SECRET: optional,
  ETSY_REDIRECT_URI: optional,
  ETSY_WEBHOOK_SECRET: optional,
  PRINTIFY_API_TOKEN: optional,
  PRINTIFY_WEBHOOK_SECRET: optional,
  ANTHROPIC_API_KEY: optional,
  ANTHROPIC_MODEL: z.string().default("claude-opus-5-5"),
  OPENAI_API_KEY: optional,
  OPENAI_IMAGE_MODEL: z.string().default("gpt-image-2"),
  GEMINI_API_KEY: optional,
  GEMINI_IMAGE_MODEL: z.string().default("gemini-2.5-flash-image"),
  COOKIE_SECURE: optional,
  SEED_OWNER_EMAIL: optional,
  SEED_OWNER_PASSWORD: optional,
});

export type Env = z.infer<typeof schema>;

let cached: Env | undefined;
let warned = false;

/** Reads and validates environment variables. Server-side only. */
export function env(): Env {
  if (!cached || process.env.NODE_ENV === "test") {
    const parsed = schema.safeParse(process.env);
    if (!parsed.success) {
      throw new Error(`Invalid environment configuration: ${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}`);
    }
    cached = parsed.data;
    // Hosting fallbacks: Render exposes RENDER_EXTERNAL_URL; the Etsy callback defaults to APP_URL + fixed path.
    if (!process.env.APP_URL && process.env.RENDER_EXTERNAL_URL) cached.APP_URL = process.env.RENDER_EXTERNAL_URL;
    if (!cached.ETSY_REDIRECT_URI && cached.APP_URL.startsWith("https://")) cached.ETSY_REDIRECT_URI = `${cached.APP_URL.replace(/\/$/, "")}/api/oauth/etsy/callback`;
    if (cached.NODE_ENV === "production") {
      if (!cached.APP_ENCRYPTION_KEY) throw new Error("APP_ENCRYPTION_KEY is required in production");
      if (!cached.DATABASE_URL && !warned) {
        warned = true;
        // PGlite is single-process; real deployments must use PostgreSQL.
        console.warn("[env] DATABASE_URL is not set; using embedded PGlite. Do not use this for real customer data.");
      }
    }
  }
  return cached;
}

/** Names of provider credentials that are present (never the values). */
export function configuredProviders() {
  const e = env();
  return {
    etsy: Boolean(e.ETSY_KEYSTRING && e.ETSY_SHARED_SECRET && e.ETSY_REDIRECT_URI),
    etsyWebhook: Boolean(e.ETSY_WEBHOOK_SECRET),
    printify: Boolean(e.PRINTIFY_API_TOKEN),
    printifyWebhook: Boolean(e.PRINTIFY_WEBHOOK_SECRET),
    anthropic: Boolean(e.ANTHROPIC_API_KEY),
    openai: Boolean(e.OPENAI_API_KEY),
    gemini: Boolean(e.GEMINI_API_KEY),
    s3: e.STORAGE_DRIVER === "s3" && Boolean(e.S3_BUCKET),
  };
}

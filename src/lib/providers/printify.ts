import "../server-guard";
import { env } from "../config/env";
import { PermanentError, ProviderHttpError } from "../errors";
import { limiter, requestJson } from "./http";

export const PRINTIFY_API = "https://api.printify.com/v1";
export const PRINTIFY_SCOPES = ["shops.read", "catalog.read", "uploads.read", "uploads.write", "orders.read", "orders.write", "webhooks.read", "webhooks.write"];
const USER_AGENT = "BookStudio/0.1 (+server)";

export interface PrintifyShop {
  id: number;
  title: string;
  sales_channel: string;
}
export interface PrintifyBlueprint {
  id: number;
  title: string;
  brand?: string;
  model?: string;
  description?: string;
}
export interface PrintifyVariant {
  id: number;
  title: string;
  options: Record<string, string>;
  placeholders: { position: string; height: number; width: number; decoration_method?: string }[];
}
export interface PrintifyShipping {
  handling_time?: { value: number; unit: string };
  profiles: { variant_ids: number[]; first_item: { cost: number; currency: string }; additional_items: { cost: number; currency: string }; countries: string[] }[];
}
export interface PrintifyOrderInput {
  external_id: string;
  label: string;
  line_items: {
    blueprint_id: number;
    print_provider_id: number;
    variant_id: number;
    print_areas: Record<string, string>;
    quantity: number;
    external_id?: string;
  }[];
  shipping_method: number;
  send_shipping_notification: boolean;
  address_to: { first_name: string; last_name: string; email?: string; phone?: string; country: string; region: string; address1: string; address2?: string; city: string; zip: string };
}
export interface PrintifyOrder {
  id: string;
  status: string;
  external_id?: string;
  line_items: { cost?: number; shipping_cost?: number; status?: string }[];
  total_price?: number;
  total_shipping?: number;
  total_tax?: number;
  shipments?: { carrier: string; number: string; url?: string; delivered_at?: string | null }[];
}

export interface PrintifyClient {
  mode: "live" | "sandbox";
  getShops(): Promise<PrintifyShop[]>;
  listBlueprints(): Promise<PrintifyBlueprint[]>;
  getBlueprintProviders(blueprintId: number): Promise<{ id: number; title: string }[]>;
  getVariants(blueprintId: number, providerId: number): Promise<{ id: number; title: string; variants: PrintifyVariant[] }>;
  getShipping(blueprintId: number, providerId: number): Promise<PrintifyShipping>;
  uploadImage(input: { file_name: string; contents?: string; url?: string }): Promise<{ id: string; preview_url?: string; width?: number; height?: number }>;
  /** Returns {duplicate:true} when Printify reports the external_id already exists (HTTP 409). */
  createOrder(shopId: string, body: PrintifyOrderInput): Promise<{ id: string; duplicate: boolean }>;
  getOrder(shopId: string, orderId: string): Promise<PrintifyOrder>;
  calculateShipping(shopId: string, body: { line_items: { blueprint_id: number; print_provider_id: number; variant_id: number; quantity: number }[]; address_to: { country: string; region?: string; zip?: string } }): Promise<Record<string, number>>;
  sendToProduction(shopId: string, orderId: string): Promise<unknown>;
  cancelOrder(shopId: string, orderId: string): Promise<unknown>;
  createWebhook(shopId: string, topic: string, url: string, secret: string): Promise<{ id: string }>;
}

export class LivePrintifyClient implements PrintifyClient {
  mode = "live" as const;
  constructor(private token = env().PRINTIFY_API_TOKEN, private fetchImpl?: typeof fetch) {
    if (!token) throw new PermanentError("PRINTIFY_API_TOKEN is not configured");
  }
  private async call<T>(operation: string, method: string, path: string, body?: unknown, catalog = false) {
    await limiter("printify", 9, 9).take(); // 600/min global
    if (catalog) await limiter("printify-catalog", 1.5, 3).take(); // 100/min catalog
    const r = await requestJson<T>({
      provider: "printify",
      operation,
      method,
      url: `${PRINTIFY_API}${path}`,
      headers: { authorization: `Bearer ${this.token}`, "user-agent": USER_AGENT, "content-type": "application/json;charset=utf-8", accept: "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      fetchImpl: this.fetchImpl,
      timeoutMs: 90_000,
    });
    return r.data;
  }
  getShops() {
    return this.call<PrintifyShop[]>("shops", "GET", "/shops.json");
  }
  async listBlueprints() {
    return this.call<PrintifyBlueprint[]>("blueprints", "GET", "/catalog/blueprints.json", undefined, true);
  }
  getBlueprintProviders(id: number) {
    return this.call<{ id: number; title: string }[]>("blueprint_providers", "GET", `/catalog/blueprints/${id}/print_providers.json`, undefined, true);
  }
  getVariants(bp: number, pp: number) {
    return this.call<{ id: number; title: string; variants: PrintifyVariant[] }>("variants", "GET", `/catalog/blueprints/${bp}/print_providers/${pp}/variants.json`, undefined, true);
  }
  getShipping(bp: number, pp: number) {
    return this.call<PrintifyShipping>("shipping", "GET", `/catalog/blueprints/${bp}/print_providers/${pp}/shipping.json`, undefined, true);
  }
  uploadImage(input: { file_name: string; contents?: string; url?: string }) {
    return this.call<{ id: string; preview_url?: string; width?: number; height?: number }>("upload", "POST", "/uploads/images.json", input);
  }
  async createOrder(shopId: string, body: PrintifyOrderInput) {
    try {
      const r = await this.call<{ id: string }>("create_order", "POST", `/shops/${shopId}/orders.json`, body);
      return { id: r.id, duplicate: false };
    } catch (err) {
      // Documented: 409 "Order already exists for the given external_id" includes the existing order id.
      if (err instanceof ProviderHttpError && err.status === 409) {
        const existing = (err.body as { order?: { id?: string } } | undefined)?.order?.id;
        if (existing) return { id: existing, duplicate: true };
      }
      throw err;
    }
  }
  getOrder(shopId: string, orderId: string) {
    return this.call<PrintifyOrder>("get_order", "GET", `/shops/${shopId}/orders/${orderId}.json`);
  }
  calculateShipping(shopId: string, body: Parameters<PrintifyClient["calculateShipping"]>[1]) {
    return this.call<Record<string, number>>("calculate_shipping", "POST", `/shops/${shopId}/orders/shipping.json`, body);
  }
  sendToProduction(shopId: string, orderId: string) {
    return this.call("send_to_production", "POST", `/shops/${shopId}/orders/${orderId}/send_to_production.json`);
  }
  cancelOrder(shopId: string, orderId: string) {
    return this.call("cancel_order", "POST", `/shops/${shopId}/orders/${orderId}/cancel.json`);
  }
  createWebhook(shopId: string, topic: string, url: string, secret: string) {
    return this.call<{ id: string }>("create_webhook", "POST", `/shops/${shopId}/webhooks.json`, { topic, url, secret });
  }
}

/** True for catalog items that look like books; the user still confirms the exact product. */
export function looksLikeBook(bp: PrintifyBlueprint) {
  return /(book|journal|storybook|photo book|hardcover)/i.test(`${bp.title} ${bp.description ?? ""}`);
}

import { APIRequestContext } from "@playwright/test";
import { loginUserApi } from "./partnerAuth";

/**
 * Đọc kho vé đặc biệt qua API quản trị (traveleasy-cms `special-flight-inventory.controller.ts`, doc
 * `src/modules/flight/docs/special-flight-inventory.md` §7, §8) bằng tài khoản Super Admin:
 *   - `/special-flight-inventory/list`  → các dòng của bảng `special_flight_inventory` (đọc DB, không qua cache)
 *   - `/apps/settings/get` (clientId system, appType specialFlightInventory) → config source bật/tắt, clientIds, activeHours
 *   - `/special-flight-inventory/check` → chạy thử (SkyJoy: gọi API thật để biết chuyến nào còn chỗ)
 * Chỉ đọc — không gọi create/update/delete.
 */

export type SpecialSource = "SKYJOY" | "SERIES" | "CHARTER";
export const SPECIAL_SOURCES: SpecialSource[] = ["SKYJOY", "SERIES", "CHARTER"];
export const FARE_TYPE_BY_SOURCE: Record<SpecialSource, "ISSK" | "ISSV" | "ISCH"> = { SKYJOY: "ISSK", SERIES: "ISSV", CHARTER: "ISCH" };

/** Một dòng `special_flight_inventory` như API trả (ngày 'YYYY-MM-DD', giờ 'HH:mm:ss', tiền VND). */
export type SpecialRule = {
  id: string;
  sourceId: SpecialSource;
  flightType: "DOMESTIC" | "INTERNATIONAL";
  airlineCode: string;
  flightNumber: string | null;
  origin: string;
  destination: string;
  routeGroup: string | null;
  departureStartDate: string | null;
  departureEndDate: string | null;
  departureTime: string | null;
  cabinClass: string | null;
  fareClass: string | null;
  totalSlots: number | null;
  availableSlots: number | null;
  baseFare: number | null;
  totalTax: number | null;
  totalFee: number | null;
  totalPrice: number | null;
  discountAmount: number | null;
  status: "ACTIVE" | "SOLD_OUT" | "EXPIRED" | "INACTIVE";
  saleStartDate: string | null;
  saleEndDate: string | null;
  saleStartTime: string | null;
  saleEndTime: string | null;
  expiresAt: string | null;
  metaData: unknown;
  updatedAt?: string;
};

export type SourceConfig = { enabled?: boolean; clientIds?: string[]; activeHours?: { start: string; end: string } };
export type SpecialConfig = Partial<Record<SpecialSource, SourceConfig>>;

/** Offer của `/check` (§8.3). */
export type CheckOffer = {
  airlineCode: string;
  flightNumber: string;
  departureDate: string;
  departureTime: string | null;
  availability: number | null;
  sourceTotalAmount: number | null;
  ruleId: string;
  minVendorTotalAmount: number | null;
};

export class SpecialInventoryAdmin {
  private token = "";

  constructor(
    private request: APIRequestContext,
    private apiUrl: string,
    private authUrl: string,
    private credentials: { clientId: string; email: string; password: string },
    private presetToken?: string
  ) {}

  async login(): Promise<void> {
    this.token = this.presetToken?.trim() || (await loginUserApi(this.request, this.authUrl, this.credentials));
  }

  private async post<T>(path: string, data: unknown): Promise<T> {
    if (!this.token) await this.login();
    const res = await this.request.post(`${this.apiUrl}${path}`, {
      data,
      headers: { Authorization: `Bearer ${this.token}`, accept: "application/json" },
      timeout: 120_000,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok() || typeof json?.errorCode === "number") {
      throw new Error(`${path} (HTTP ${res.status()}): ${json?.message ?? JSON.stringify(json).slice(0, 200)} — kiểm tra quyền special_flight_inventory:view của SUPER_ADMIN`);
    }
    return json as T;
  }

  /** Mọi dòng của bảng (phân trang 100/lần). */
  async listAll(filter: Record<string, unknown> = {}): Promise<SpecialRule[]> {
    const rows: SpecialRule[] = [];
    for (let page = 1; page < 1000; page++) {
      const json = await this.post<{ specialFlightInventories: SpecialRule[]; pagination: { hasNext: boolean } }>("/special-flight-inventory/list", { ...filter, page, limit: 100 });
      rows.push(...(json.specialFlightInventories ?? []));
      if (!json.pagination?.hasNext) break;
    }
    return rows;
  }

  /** `app_settings.settings.specialFlightInventory` của dòng settings `system` (§7). */
  async getConfig(): Promise<SpecialConfig> {
    const json = await this.post<{ settings?: SpecialConfig }>("/apps/settings/get", { clientId: "system", appType: "specialFlightInventory" });
    return json.settings ?? {};
  }

  async check(input: { sourceId: SpecialSource; origin: string; destination: string; departureDate: string; adt: number; chd: number; airlineCode?: string }): Promise<{ candidates: SpecialRule[]; offers: CheckOffer[] }> {
    const json = await this.post<{ candidates?: SpecialRule[]; offers?: CheckOffer[] }>("/special-flight-inventory/check", input);
    return { candidates: json.candidates ?? [], offers: json.offers ?? [] };
  }
}

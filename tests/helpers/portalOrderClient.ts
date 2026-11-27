import { APIRequestContext } from "@playwright/test";
import { loginUserApi } from "./partnerAuth";

/**
 * Đọc đơn trên portal qua API flatten của CMS (traveleasy-cms, src/modules/orders/docs/flatten-api.md):
 *   - POST /orders/search/flatten/detail { orderCode } → 1 đơn FLIGHT đã "làm phẳng": legs[] (giá chặng / khách,
 *     ghế / hành lý / dịch vụ từng khách), ticket[], transaction[], service[], contact, các khoản tiền của đơn.
 * Đăng nhập bằng tài khoản SUPER_ADMIN_* trong .env (đọc được mọi partner). Chỉ ĐỌC, không sửa đơn.
 */

export type FlatPaxItem = { leg?: number; route?: string; airline?: string; price?: number; detail?: string };
export type FlatPassenger = {
  paxIndex: number;
  paxName: string;
  paxType: string;
  gender: boolean | null;
  nationality: string | null;
  birthday: string | null;
  documentInfo: { documentCode?: string; documentType?: string; documentExpiry?: string; nationality?: string; issueCountry?: string }[];
  ticketNumber: string | null;
  ticketStatus: string | null;
  totalFare: number | null;
  totalTax: number | null;
  totalSeat: number;
  totalBaggage: number;
  totalService: number;
  totalCheckin: number;
  seats: FlatPaxItem[];
  baggage: FlatPaxItem[];
  services: FlatPaxItem[];
};
export type FlatLeg = {
  leg: number;
  system: string | null;
  flightNumber: string | null;
  startPoint: string | null;
  endPoint: string | null;
  startTime: string | null;
  flightDate: string | null;
  cabinClass: string | null;
  pnrNumber: string | null;
  totalFare: number;
  totalTax: number;
  totalAmount: number;
  passengers: FlatPassenger[];
};
export type FlatOrder = {
  orderCode: string;
  paymentStatus: string;
  orderStatus: string;
  bookingStatus: string;
  voucherCode: string | null;
  discountAmount: number;
  feeAmount: number;
  serviceAmount: number;
  transactionFeeAmount: number;
  totalAmount: number;
  totalSeat: number;
  totalBaggage: number;
  totalService: number;
  totalCheckin: number;
  isCheckin: boolean;
  pnrNumber: string | null;
  contact: { gender: boolean | null; firstName: string; lastName: string; phone: string; area: string; email: string } | null;
  legs: FlatLeg[];
  ticket?: { ticketCode: string; bookingStatus: string | null; ticketStatus: string | null; pnrNumber: string | null; issued: boolean | null; error: unknown }[];
  transaction?: { txnId: string; txnStatus: string | null; paymentGateway: string | null; paymentMethod: string | null; issueBy: string | null }[];
  service?: { serviceType: string | null; serviceCode: string | null; value: string | null; paxName: string | null; route: string | null; serviceAmount: number; serviceFee: number; status: string | null }[];
};

export class PortalOrderClient {
  private token: string | null = null;
  readonly apiUrl: string;

  constructor(private request: APIRequestContext, env: NodeJS.ProcessEnv = process.env) {
    const trim = (u?: string) => (u ?? "").replace(/\/+$/, "");
    this.apiUrl = trim(env.SUPER_ADMIN_API_URL || env.WEB_API_URL);
    this.authUrl = trim(env.SUPER_ADMIN_AUTH_URL || this.apiUrl).replace(/\/auth\/login$/i, "");
    this.credentials = { clientId: env.SUPER_ADMIN_CLIENT_ID ?? "", email: env.SUPER_ADMIN_EMAIL ?? "", password: env.SUPER_ADMIN_PASSWORD ?? "" };
  }
  private authUrl: string;
  private credentials: { clientId: string; email: string; password: string };

  async login() {
    if (!this.credentials.email || !this.credentials.password) throw new Error("Thiếu SUPER_ADMIN_EMAIL / SUPER_ADMIN_PASSWORD trong .env");
    this.token = await loginUserApi(this.request, this.authUrl, this.credentials);
  }

  /** Chi tiết flatten của 1 đơn; null khi portal chưa có đơn (NOT_FOUND). */
  async detail(orderCode: string): Promise<FlatOrder | null> {
    if (!this.token) await this.login();
    const res = await this.request.post(`${this.apiUrl}/orders/search/flatten/detail`, {
      data: { orderCode },
      headers: { Authorization: `Bearer ${this.token}`, accept: "application/json" },
      timeout: 60_000,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok()) throw new Error(`flatten/detail ${orderCode}: HTTP ${res.status()} ${json?.message ?? ""}`);
    if (!json?.success || !json?.data?.orderCode) return null;
    return json.data as FlatOrder;
  }

  /**
   * Đợi tới khi portal có đơn và thoả `ready` (VD đã PAID — IPN cổng thanh toán về trễ vài giây), tối đa `timeoutMs`.
   * Trả bản cuối cùng đọc được (kể cả chưa thoả) để report ghi đúng trạng thái thật.
   */
  async waitFor(orderCode: string, ready: (o: FlatOrder) => boolean = () => true, timeoutMs = 90_000, stepMs = 5_000): Promise<{ order: FlatOrder | null; waitedMs: number }> {
    const t0 = Date.now();
    let last: FlatOrder | null = null;
    for (;;) {
      last = await this.detail(orderCode).catch(() => last);
      if (last && ready(last)) break;
      if (Date.now() - t0 > timeoutMs) break;
      await new Promise((r) => setTimeout(r, stepMs));
    }
    return { order: last, waitedMs: Date.now() - t0 };
  }
}

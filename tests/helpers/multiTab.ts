import fs from "fs";
import path from "path";
import { Page } from "@playwright/test";
import type { PriceBreakdown } from "../pages/flight/PriceDetailPanel";
import type { FlatOrder } from "./portalOrderClient";

/**
 * Nhiều tab / 1 trình duyệt (tests/booking/flight-multitab.spec.ts). Các tab dùng CHUNG localStorage — FE uat lưu:
 *   - `flights`            : chuyến + hạng + giá đã chọn (DrawerReviewFlights ghi khi chọn vé; trang đặt chỗ ĐỌC LẠI khi
 *                            tải trang mà redux trống — reload / vào mới);
 *   - `booking_flight`     : hành khách + dịch vụ (ghi khi bấm tạo đơn);
 *   - `current_order_code` / `current_order_input` / `orders`: đơn hiện tại, vân tay dữ liệu đơn, đơn chờ —
 *                            FE dựa vào đây để quyết định TẠO ĐƠN MỚI hay dùng lại đơn cũ (ButtonSubmitPassenger.shouldCreateNewOrder).
 * Request tạo đơn gửi kèm totalAmount / serviceAmount / feeAmount do CLIENT tính → test so với portal để xem BE có tin giá client.
 */

export type LsLeg = { leg: number; airline: string; flightNumber: string; date: string; cabin: string; system: string; flightValue: string; fareAdt: number; totalAdt: number; totalChd: number; totalInf: number };
export type LsSnapshot = {
  flights: LsLeg[];
  /** Giá vé cả đoàn theo `flights` trong localStorage: Σ (totalAdt·adt + totalChd·chd + totalInf·inf) + phí markup NL/TE. */
  price: number | null;
  currentOrderCode: string | null;
  pendingOrders: number;
  raw: { flights: unknown };
};

const num = (v: unknown) => Number(v) || 0;

/** Đọc các key localStorage liên quan giá / đơn của trang hiện tại (chung mọi tab cùng origin). */
export async function readLocalStorage(page: Page): Promise<LsSnapshot> {
  const raw = await page.evaluate(() => ({
    flights: localStorage.getItem("flights"),
    currentOrderCode: localStorage.getItem("current_order_code"),
    orders: localStorage.getItem("orders"),
  }));
  let flightsObj: any = null;
  try {
    flightsObj = raw.flights ? JSON.parse(raw.flights) : null;
  } catch {
    flightsObj = null;
  }
  const entries: [string, any][] = flightsObj ? Object.entries(flightsObj) : [];
  const legs: LsLeg[] = [];
  let price = 0;
  for (const [key, e] of entries) {
    const f = e?.flight ?? e;
    const inv = f?.inventory;
    if (!inv) continue;
    const segs = f.segments ?? [];
    legs.push({
      leg: num(key),
      airline: String(segs[0]?.airline ?? ""),
      flightNumber: segs.map((s: any) => s.flightNumber).join("+"),
      date: String(segs[0]?.startTime ?? f.flightDate ?? "").slice(0, 10),
      cabin: String(inv.cabinClass ?? ""),
      system: String(f.fareData?.system ?? ""),
      flightValue: String(inv.flightValue ?? ""),
      fareAdt: num(inv.fareAdt),
      totalAdt: num(inv.totalAdt),
      totalChd: num(inv.totalChd),
      totalInf: num(inv.totalInf),
    });
    const adt = num(inv.adt), chd = num(inv.chd), inf = num(inv.inf);
    const fees = inv.excludeFees ? [] : f.fareData?.fees ?? [];
    const markup = fees.reduce((t: number, fee: any) => t + num(fee.amount) * (fee.paxType === "ADULT" ? adt : fee.paxType === "CHILD" ? chd : 0), 0);
    price += num(inv.totalAdt) * adt + num(inv.totalChd) * chd + num(inv.totalInf) * inf + markup;
  }
  let pendingOrders = 0;
  try {
    pendingOrders = raw.orders ? (JSON.parse(raw.orders) as unknown[]).length : 0;
  } catch {
    /* ignore */
  }
  return { flights: legs.sort((a, b) => a.leg - b.leg), price: legs.length ? price : null, currentOrderCode: raw.currentOrderCode, pendingOrders, raw: { flights: flightsObj } };
}

/** Khoá nhận diện 1 lựa chọn: số hiệu + ngày + hạng từng chặng. */
export const choiceKey = (legs: LsLeg[]) => legs.map((l) => `${l.flightNumber}|${l.date}|${l.cabin}`).join(" + ");

/**
 * Bản `flights` đã SỬA GIÁ (mô phỏng khách cố ý sửa localStorage): giảm `delta` / người lớn ở mọi chặng
 * (fareAdt, totalAdt, totalAmount), không xuống dưới 1.000.
 */
export function tamperFlights(flights: any, delta: number): any {
  const copy = JSON.parse(JSON.stringify(flights));
  for (const e of Object.values<any>(copy)) {
    const inv = (e?.flight ?? e)?.inventory;
    if (!inv) continue;
    const cut = Math.min(delta, Math.max(0, num(inv.fareAdt) - 1000));
    inv.fareAdt = num(inv.fareAdt) - cut;
    inv.totalAdt = num(inv.totalAdt) - cut;
    inv.totalAmount = num(inv.totalAmount) - cut;
  }
  return copy;
}

export async function writeFlightsToLocalStorage(page: Page, flights: any) {
  await page.evaluate((v) => localStorage.setItem("flights", JSON.stringify(v)), flights);
}

// ---------------- Report ----------------

export type Severity = "PASS" | "INFO" | "WARN" | "FAIL";
export type Milestone = {
  step: "① chọn vé + dịch vụ" | "①' sau khi sửa localStorage" | "② tạo order (checkout)" | "③ màn thanh toán (refresh)" | "④ sau thanh toán";
  at: string;
  screen: PriceBreakdown | null;
  /** Số tiền tổng trên màn hình (đã gồm phí cổng nếu có). */
  screenTotal: number | null;
  ls: { owner: string; price: number | null; flights: string; currentOrderCode: string | null } | null;
  portal: { label: string; totalAmount: number; airline: number; fee: number; service: number; txnFee: number; discount: number; status: string; flights: string } | null;
  extra?: string;
  shot?: string;
};
export type Finding = { severity: Severity; text: string };
export type TabResult = {
  tab: number;
  kind: string;
  condition: string;
  choice: string;
  choicePrice: number | null;
  services: string;
  tampered: boolean;
  tamperDelta?: number;
  orderCode?: string;
  submitOutcome?: string;
  paid?: boolean;
  onePayAmount?: number | null;
  milestones: Milestone[];
  findings: Finding[];
};

export const portalSummary = (o: FlatOrder, label: string): NonNullable<Milestone["portal"]> => ({
  label,
  totalAmount: o.totalAmount,
  airline: o.legs.reduce((t, l) => t + (l.totalAmount || 0), 0),
  fee: o.feeAmount,
  service: o.serviceAmount,
  txnFee: o.transactionFeeAmount,
  discount: o.discountAmount,
  status: `${o.paymentStatus} / ${o.orderStatus} / ${o.bookingStatus}`,
  flights: o.legs.map((l) => `${l.flightNumber} ${l.flightDate} ${l.cabinClass ?? ""}`).join(" + "),
});

const esc = (v: unknown) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const money = (v: number | null | undefined) => (v == null ? "—" : Math.round(v).toLocaleString("vi-VN"));
const RANK: Record<Severity, number> = { FAIL: 3, WARN: 2, INFO: 1, PASS: 0 };
export const worst = (fs: Finding[]): Severity => fs.reduce<Severity>((w, f) => (RANK[f.severity] > RANK[w] ? f.severity : w), "PASS");

export function writeMultiTabReport(dir: string, tabs: TabResult[], meta: { timeline: string[]; config: string }): string {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify({ meta, tabs }, null, 1));
  const rel = (f?: string) => (f ? path.relative(dir, f).split(path.sep).join("/") : "");
  const sections = tabs
    .map((t) => {
      const st = worst(t.findings);
      const rows = t.milestones
        .map(
          (m) => `<tr><td><b>${esc(m.step)}</b><br><span class="muted">${esc(m.at)}</span></td>
<td class="n">${money(m.screenTotal)}${m.screen ? `<br><span class="muted">vé ${money((m.screen.adultTicket ?? 0) + (m.screen.childTicket ?? 0) + (m.screen.infantTicket ?? 0))} · thuế+phí ${money(m.screen.taxAndFee)} · DV ${money((m.screen.baggageFee ?? 0) + (m.screen.seatFee ?? 0) + (m.screen.checkinFee ?? 0) + (m.screen.addonFee ?? 0))} · giảm ${money(m.screen.discount)}${m.screen.paymentGatewayFee ? ` · cổng ${money(m.screen.paymentGatewayFee)}` : ""}</span>` : ""}</td>
<td>${m.ls ? `<b>${esc(m.ls.owner)}</b><br>giá vé ${money(m.ls.price)}<br><span class="muted">${esc(m.ls.flights)}<br>current_order_code: ${esc(m.ls.currentOrderCode ?? "—")}</span>` : "—"}</td>
<td>${m.portal ? `<b>${esc(m.portal.label)}</b> ${money(m.portal.totalAmount)}<br><span class="muted">hãng ${money(m.portal.airline)} + DV ${money(m.portal.service)} + phí ${money(m.portal.fee)} + cổng ${money(m.portal.txnFee)} − giảm ${money(m.portal.discount)}<br>${esc(m.portal.flights)}<br>${esc(m.portal.status)}</span>` : "—"}</td>
<td>${esc(m.extra ?? "")}${m.shot ? `<a href="${esc(rel(m.shot))}"><img src="${esc(rel(m.shot))}" alt="${esc(m.step)}" loading="lazy"></a>` : ""}</td></tr>`
        )
        .join("");
      const findings = t.findings.map((f) => `<li class="${f.severity}"><b>${f.severity}</b> ${esc(f.text)}</li>`).join("");
      return `<details ${st === "FAIL" || st === "WARN" ? "open" : ""}><summary><span class="b ${st}">${st}</span> Tab ${t.tab} · ${esc(t.kind)}${t.tampered ? ' · <span class="FAIL">SỬA localStorage</span>' : ""} · ${esc(t.orderCode ?? t.submitOutcome ?? "chưa tạo đơn")}${t.paid ? " · đã thanh toán" : ""} <span class="muted">· ${esc(t.condition)} · chọn ${esc(t.choice)} (${money(t.choicePrice)})</span></summary>
<p class="muted">Dịch vụ: ${esc(t.services)}${t.tampered ? ` · sửa giá vé −${money(t.tamperDelta)}/NL trong localStorage trước khi tạo đơn` : ""}${t.onePayAmount != null ? ` · OnePay trừ ${money(t.onePayAmount)}` : ""}</p>
<ul>${findings || '<li class="PASS">Không thấy bất thường</li>'}</ul>
<div class="wrap"><table><tr><th>Mốc</th><th class="n">Màn hình</th><th>localStorage (chung mọi tab)</th><th>Portal (flatten)</th><th>Ghi chú · ảnh</th></tr>${rows}</table></div></details>`;
    })
    .join("");
  const count = (s: Severity) => tabs.filter((t) => worst(t.findings) === s).length;
  const html = `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Nhiều tab — giá & localStorage</title><style>
:root{--bg:#f6f7f9;--card:#fff;--fg:#1d2433;--muted:#667085;--line:#e4e7ec;--pass:#067647;--fail:#b42318;--warn:#b54708;--info:#475467}
@media (prefers-color-scheme:dark){:root{--bg:#111418;--card:#1a1f26;--fg:#e6e8ee;--muted:#98a2b3;--line:#2c333d;--pass:#47cd89;--fail:#f97066;--warn:#fdb022;--info:#98a2b3}}
*{box-sizing:border-box}body{background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;padding:16px}h1{font-size:20px;margin:0 0 4px}.muted{color:var(--muted);font-weight:normal}
details{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:8px 12px;margin:10px 0}summary{cursor:pointer;font-weight:600}
.wrap{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:13px}th,td{border-bottom:1px solid var(--line);padding:5px 8px;text-align:left;vertical-align:top}th{color:var(--muted);font-size:12px}.n{text-align:right;white-space:nowrap}
.b{display:inline-block;font-size:11px;font-weight:700;border-radius:4px;padding:0 6px;border:1px solid currentColor}.PASS{color:var(--pass)}.FAIL{color:var(--fail)}.WARN{color:var(--warn)}.INFO{color:var(--info)}
img{display:block;width:260px;max-width:100%;border:1px solid var(--line);border-radius:6px;margin-top:4px}ol{font-size:12px;color:var(--muted)}
</style></head><body><h1>Nhiều tab trên 1 trình duyệt — giá màn hình ↔ localStorage ↔ portal</h1>
<p class="muted">${new Date().toLocaleString("vi-VN")} · ${tabs.length} tab · <span class="FAIL">${count("FAIL")} tab bất thường</span> · <span class="WARN">${count("WARN")} cảnh báo</span> · ${esc(meta.config)}</p>
<p class="muted">Mốc: ① chọn vé + dịch vụ (giá gốc) → ② tạo order, portal lần 1 → ③ màn thanh toán sau refresh, portal lần 2 → ④ sau thanh toán, portal lần 3. localStorage dùng chung mọi tab: cột "localStorage" ghi tab nào đang "sở hữu" key flights lúc đó.</p>
${sections}
<details><summary>Dòng thời gian thao tác (${meta.timeline.length} bước)</summary><ol>${meta.timeline.map((x) => `<li>${esc(x)}</li>`).join("")}</ol></details>
</body></html>`;
  const file = path.join(dir, "report.html");
  fs.writeFileSync(file, html);
  return file;
}

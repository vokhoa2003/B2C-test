import type { CheckStatus, FlightRow } from "./expectations";
import { worst } from "./expectations";
import { specialTypeOf, toSpecialFareFlight } from "./rules";

/**
 * Meta (metasearch đối tác, cùng điều kiện search) ↔ API TE, theo số hiệu chuyến.
 * Meta trả MỖI HẠNG 1 item / chuyến (offer rẻ nhất của hạng); giá item = inventory + markup − voucher ước tính.
 *   - TE có offer đặc biệt → meta phải có item cùng `flightValue`, giá = giá TE cả đoàn, không voucher.
 *   - Meta không có mà có item cùng hạng rẻ hơn (vendor sau voucher) → INFO (chiến lược chọn offer rẻ nhất).
 *   - Meta có offer đặc biệt mà TE không có → WARN (2 lượt search khác thời điểm / khác client).
 */

export type MetaItem = { cabin: string; fareType: string | null; flightValue: string; total: number; serviceFee: number; voucher: number };
export type MetaRow = {
  key: string;
  flightNumber: string;
  fareType: string;
  teTotal: number | null;
  teFlightValue: string | null;
  meta: MetaItem | null;
  others: MetaItem[];
  status: CheckStatus;
  note: string;
};

const money = (v: number | null | undefined) => (v === null || v === undefined ? "—" : Math.round(v).toLocaleString("vi-VN"));
const sys = (s: unknown) => String(s ?? "").replace(/^_+/, "").toUpperCase();

/** `fareTypes`: loại vé đang kiểm (theo --source) — offer meta loại khác bỏ qua, không báo "chỉ meta có". */
export function compareMeta(rows: FlightRow[], metaFareData: any[], system: string, metaInactive: Partial<Record<string, string | null>>, fareTypes?: string[]): MetaRow[] {
  const items = new Map<string, MetaItem[]>();
  for (const item of metaFareData) {
    if (sys(item.system) !== sys(system)) continue;
    const flight = item.flights?.[0];
    const t = flight && item.flights.length === 1 ? toSpecialFareFlight(flight) : null;
    const inv = flight?.inventories?.[0];
    if (!t || !inv) continue;
    const key = `${t.flightNumber}|${t.departureDate}`;
    items.set(key, [
      ...(items.get(key) ?? []),
      { cabin: String(inv.cabinClass ?? ""), fareType: specialTypeOf(inv), flightValue: String(inv.flightValue ?? ""), total: Number(item.totalAmount) || 0, serviceFee: Number(item.serviceFeeAmount) || 0, voucher: Number(item.estimatedVoucherDiscount) || 0 },
    ]);
  }

  const out: MetaRow[] = [];
  const seen = new Set<string>();
  for (const r of rows.filter((r) => r.offer)) {
    const o = r.offer!;
    const list = items.get(r.key) ?? [];
    const hit = list.find((m) => m.flightValue === o.inventory.flightValue);
    const off = metaInactive[r.source];
    const checks: { status: CheckStatus; text: string }[] = [];
    if (hit) {
      seen.add(hit.flightValue);
      checks.push(Math.abs(hit.total - o.displayTotal) <= 1 ? { status: "PASS", text: `meta = TE ${money(o.displayTotal)}` } : { status: "WARN", text: `giá meta ${money(hit.total)} ≠ TE ${money(o.displayTotal)}` });
      if (hit.voucher) checks.push({ status: "FAIL", text: `meta áp voucher ${money(hit.voucher)} cho vé đặc biệt (excludeAutoApplyVoucher)` });
      if (o.inventory.excludeFees && hit.serviceFee) checks.push({ status: "FAIL", text: `meta cộng phí ${money(hit.serviceFee)} cho hạng excludeFees` });
    } else if (off) {
      checks.push({ status: "PASS", text: `source không chạy cho client meta → không có (đúng): ${off}` });
    } else {
      const special = list.find((m) => m.fareType === o.fareType);
      // Meta giữ 1 item rẻ nhất / hạng: offer khác (vendor sau voucher, hoặc vé đặc biệt khác) rẻ hơn cùng hạng Economy thì thắng.
      const cheaper = list.find((m) => m.total < o.displayTotal && /^eco/i.test(m.cabin) && /^eco/i.test(String(o.inventory.cabinClass)));
      if (special) checks.push({ status: "FAIL", text: `meta có ${o.fareType} nhưng flightValue khác (dòng/khách khác)` });
      else if (cheaper) checks.push({ status: "PASS", text: `meta giữ offer rẻ hơn cùng hạng: ${cheaper.fareType ?? "vendor"} ${cheaper.cabin} ${money(cheaper.total)}${cheaper.fareType ? "" : " (sau voucher)"} — chiến lược 1 item rẻ nhất / hạng` });
      else checks.push({ status: "FAIL", text: `meta thiếu offer ${o.fareType}` });
    }
    const status = worst(checks);
    out.push({ key: r.key, flightNumber: r.flightNumber, fareType: o.fareType, teTotal: o.displayTotal, teFlightValue: o.inventory.flightValue, meta: hit ?? null, others: list.filter((m) => m !== hit), status, note: checks.map((c) => c.text).join(" · ") });
  }
  // Offer đặc biệt chỉ có ở meta.
  for (const [key, list] of items) {
    for (const m of list.filter((m) => m.fareType && !seen.has(m.flightValue) && (!fareTypes || fareTypes.includes(m.fareType)))) {
      out.push({ key, flightNumber: key.split("|")[0], fareType: m.fareType!, teTotal: null, teFlightValue: null, meta: m, others: list.filter((x) => x !== m), status: "WARN", note: `meta có ${m.fareType} ${money(m.total)} mà TE không có (search khác thời điểm / client)` });
    }
  }
  return out.sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }));
}

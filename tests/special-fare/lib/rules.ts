import { SpecialConfig, SpecialRule, SpecialSource } from "../../helpers/specialInventoryAdmin";

/**
 * Port 1-1 các quy tắc của BE (traveleasy-cms `special-inventory/special-flight-inventory.utils.ts`,
 * `special-fare-offer.utils.ts`, `fare-offer.utils.ts`) để test TỰ TÍNH kỳ vọng từ dòng DB rồi so với API.
 * Giữ nguyên tên hàm BE cho dễ đối chiếu. Doc: `src/modules/flight/docs/special-flight-inventory.md`.
 */

export const SALE_TIMEZONE = "Asia/Ho_Chi_Minh";
export const SKYJOY_AIRLINE = "VJ";
export const SKYJOY_MAX_PASSENGERS = 2;

export type Pax = { adt: number; chd: number; inf: number };
export type SpecialFareFlight = { airlineCode: string; flightNumber: string; departureDate: string; departureTime: string };

/** Ngày 'YYYY-MM-DD' + giờ 'HH:mm' của `now` theo giờ Việt Nam (`toSaleClock`). */
export function toSaleClock(now: Date): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: SALE_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
  return { date: `${part("year")}-${part("month")}-${part("day")}`, time: `${part("hour")}:${part("minute")}` };
}

/** Khung giờ hằng ngày: tính đầu, không tính cuối; start > end = qua nửa đêm; start = end không bao giờ khớp. */
export function isWithinDailyWindow(time: string, start: string | null, end: string | null): boolean {
  if (start && end) return start < end ? time >= start && time < end : start > end && (time >= start || time < end);
  if (start) return time >= start;
  if (end) return time < end;
  return true;
}

export function isWithinSalePeriod(rule: SpecialRule, now: Date): boolean {
  const clock = toSaleClock(now);
  if (rule.saleStartDate && clock.date < rule.saleStartDate) return false;
  if (rule.saleEndDate && clock.date > rule.saleEndDate) return false;
  return isWithinDailyWindow(clock.time, rule.saleStartTime?.slice(0, 5) ?? null, rule.saleEndTime?.slice(0, 5) ?? null);
}

/** Lý do dòng KHÔNG bán được lúc `now` cho `seats` khách (null = bán được) — `isRuleOnSale` kèm lý do để report. */
export function ruleOffSaleReason(rule: SpecialRule, seats: number, now: Date): string | null {
  if (rule.status !== "ACTIVE") return `status ${rule.status}`;
  if (rule.totalPrice === null) return "không có total_price";
  if (rule.expiresAt && new Date(rule.expiresAt).getTime() <= now.getTime()) return `hết hạn ${rule.expiresAt}`;
  if (rule.availableSlots !== null && rule.availableSlots < seats) return `còn ${rule.availableSlots} suất < ${seats} khách`;
  if (!isWithinSalePeriod(rule, now)) return `ngoài khoảng/khung giờ bán (${rule.saleStartDate ?? "…"}~${rule.saleEndDate ?? "…"} ${rule.saleStartTime ?? ""}-${rule.saleEndTime ?? ""})`;
  return null;
}

export const isRuleOnSale = (rule: SpecialRule, seats: number, now: Date) => ruleOffSaleReason(rule, seats, now) === null;

export function isWithinDepartureRange(rule: Pick<SpecialRule, "departureStartDate" | "departureEndDate">, date: string): boolean {
  if (rule.departureStartDate && date < rule.departureStartDate) return false;
  if (rule.departureEndDate && date > rule.departureEndDate) return false;
  return true;
}

export function matchesFlight(rule: SpecialRule, flight: SpecialFareFlight): boolean {
  if (rule.airlineCode.toUpperCase() !== flight.airlineCode.toUpperCase()) return false;
  if (rule.flightNumber && rule.flightNumber !== flight.flightNumber) return false;
  if (!isWithinDepartureRange(rule, flight.departureDate)) return false;
  if (rule.departureTime && rule.departureTime.slice(0, 5) !== flight.departureTime.slice(0, 5)) return false;
  return true;
}

/** Ưu tiên: có khoảng ngày bán → có số hiệu → có khoảng ngày bay → có giờ bay → discount lớn hơn → id. */
export function compareRulePriority(a: SpecialRule, b: SpecialRule): number {
  const rank = (r: SpecialRule) => [r.saleStartDate || r.saleEndDate ? 1 : 0, r.flightNumber ? 1 : 0, r.departureStartDate || r.departureEndDate ? 1 : 0, r.departureTime ? 1 : 0];
  const [ra, rb] = [rank(a), rank(b)];
  for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return rb[i] - ra[i];
  const d = (b.discountAmount ?? 0) - (a.discountAmount ?? 0);
  if (d !== 0) return d;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function selectRule(rules: SpecialRule[], flight: SpecialFareFlight, seats: number, now: Date): SpecialRule | null {
  return rules.filter((r) => isRuleOnSale(r, seats, now) && matchesFlight(r, flight)).sort(compareRulePriority)[0] ?? null;
}

/** Chuyến đã bay: ngày trước hôm nay (giờ VN), hoặc hôm nay và giờ bay ≤ bây giờ. Không có giờ = chưa bay. */
export function hasDeparted(departureDate: string, departureTime: string | null | undefined, now: Date): boolean {
  const clock = toSaleClock(now);
  if (departureDate !== clock.date) return departureDate < clock.date;
  return !!departureTime && departureTime.slice(0, 5) <= clock.time;
}

type ChildPrice = { baseFare?: number | null; totalTax?: number | null; totalFee?: number | null; totalPrice: number };

/** `readChildPrice`: meta_data.childPrice khi totalPrice nguyên dương, không thì null (trẻ em tính như người lớn). */
export function readChildPrice(metaData: unknown): ChildPrice | null {
  const cp = (metaData as any)?.childPrice;
  return cp && Number.isInteger(cp.totalPrice) && cp.totalPrice > 0 ? cp : null;
}

/** `getRulePartyTotal`: total_price × NL + giá TE × TE (giá TE = childPrice.totalPrice hoặc total_price). */
export function getRulePartyTotal(rule: Pick<SpecialRule, "totalPrice" | "metaData">, pax: { adt: number; chd: number }): number | null {
  if (rule.totalPrice === null) return null;
  const child = readChildPrice(rule.metaData)?.totalPrice ?? rule.totalPrice;
  return rule.totalPrice * pax.adt + child * pax.chd;
}

/** `getRuleReferenceTotal`: giá dòng cả đoàn + discount_amount — vendor (gồm markup, trước voucher) phải LỚN HƠN số này. */
export function getRuleReferenceTotal(rule: Pick<SpecialRule, "totalPrice" | "discountAmount" | "metaData">, pax: { adt: number; chd: number }): number | null {
  const party = getRulePartyTotal(rule, pax);
  return party === null ? null : party + (rule.discountAmount ?? 0);
}

/** Tách giá đơn vị: base/tax/fee chỉ phần nào nhập; không cộng đúng total (hoặc fare âm) thì toàn bộ là fare. */
function splitUnit(base: number | null | undefined, tax: number | null | undefined, fee: number | null | undefined, total: number) {
  const t = tax ?? 0;
  const f = fee ?? 0;
  const fare = base ?? total - t - f;
  if (fare < 0 || fare + t + f !== total) return { fare: total, tax: 0, fee: 0, total };
  return { fare, tax: t, fee: f, total };
}

/** `getRulePaxUnitPrices`: giá đơn vị 1 NL (cột dòng) / 1 TE (meta_data.childPrice, không có thì như NL). */
export function getRuleUnitPrices(rule: SpecialRule, paxType: "adt" | "chd" = "adt"): { fare: number; tax: number; fee: number; total: number } | null {
  if (rule.totalPrice === null) return null;
  const cp = paxType === "chd" ? readChildPrice(rule.metaData) : null;
  if (cp) return splitUnit(cp.baseFare, cp.totalTax, cp.totalFee, cp.totalPrice);
  return splitUnit(rule.baseFare, rule.totalTax, rule.totalFee, rule.totalPrice);
}

/** Source chạy cho client lúc `now`: enabled, clientId trong clientIds, trong activeHours (giờ VN). */
export function sourceInactiveReason(config: SpecialConfig, source: SpecialSource, clientId: string, now: Date): string | null {
  const c = config[source];
  if (c?.enabled !== true) return "source tắt (enabled ≠ true)";
  if (!(c.clientIds ?? []).includes(clientId)) return `client ${clientId} không có trong clientIds [${(c.clientIds ?? []).join(", ")}]`;
  if (c.activeHours && !isWithinDailyWindow(toSaleClock(now).time, c.activeHours.start, c.activeHours.end)) return `ngoài activeHours ${c.activeHours.start}-${c.activeHours.end} (giờ VN ${toSaleClock(now).time})`;
  return null;
}

/** Search mang được special fare (`toSpecialFareSearchContext`): 1 chiều, VND, không em bé, có NL/TE, cabin Economy/không chọn. */
export function searchNotEligibleReason(pax: Pax, opts: { itinerary: number; currency: string; cabins?: string | null }): string | null {
  if (opts.itinerary !== 0) return "không phải 1 chiều";
  if (opts.currency.toUpperCase() !== "VND") return `tiền tệ ${opts.currency}`;
  if (opts.cabins && opts.cabins.toUpperCase() !== "ECONOMY") return `yêu cầu cabin ${opts.cabins}`;
  if (pax.inf > 0) return "có em bé";
  if (pax.adt + pax.chd < 1) return "không có NL/TE";
  return null;
}

export const isSkyJoySearchablePax = (pax: Pax) => pax.inf === 0 && pax.adt + pax.chd >= 1 && pax.adt + pax.chd <= SKYJOY_MAX_PASSENGERS;

// --- Inventory / fare (ARS) ---

export const SPECIAL_FARE_TYPES = ["ISSK", "ISSV", "ISCH"] as const;

/** fareType của inventory (string hoặc { [số hiệu]: giá trị }) — mọi giá trị. */
export function fareTypeValues(inv: any): string[] {
  const ft = inv?.fareType;
  if (ft && typeof ft === "object") return Object.values(ft).map((v) => String(v ?? "").toUpperCase());
  return ft ? [String(ft).toUpperCase()] : [];
}

export function specialTypeOf(inv: any): string | null {
  return fareTypeValues(inv).find((v) => (SPECIAL_FARE_TYPES as readonly string[]).includes(v)) ?? null;
}

/** `toCabinClass` không có config nhóm: tiền tố 'eco' = Economy (BE `findCheapestEconomyInventory` không truyền config). */
export const isEconomyCabin = (raw: unknown) => String(raw ?? "").trim().toLowerCase().startsWith("eco");

/** `formatFlightNumber`: '150', '0150', 'vj150' → 'VJ150'. */
export function formatFlightNumber(airline: string, flightNumber: string): string {
  const prefix = airline.trim().toUpperCase();
  let number = String(flightNumber ?? "").trim().toUpperCase();
  if (prefix && number.startsWith(prefix)) number = number.slice(prefix.length);
  number = number.trim().replace(/^0+(?=.)/, "");
  return number ? `${prefix}${number}` : "";
}

/** Chuyến để khớp dòng (`toSpecialFareFlight`): chỉ bay thẳng; giờ = 'HH:mm:ss' trong startTime. */
export function toSpecialFareFlight(flight: any): SpecialFareFlight | null {
  const seg = flight?.segments?.length === 1 ? flight.segments[0] : null;
  if (!seg?.airline || !seg.flightNumber || !flight.flightDate) return null;
  return {
    airlineCode: String(seg.airline).toUpperCase(),
    flightNumber: formatFlightNumber(seg.airline, seg.flightNumber),
    departureDate: String(flight.flightDate).slice(0, 10),
    departureTime: String(seg.startTime ?? "").slice(11, 19),
  };
}

/** `calculateInventoryTotalAmount`: totalAdt·adt + totalChd·chd + totalInf·inf (AK: totalAmount). */
export function vendorTotal(inv: any, system: string): number {
  if (String(system).replace(/^_+/, "") === "AK") return Number(inv.totalAmount || 0);
  return (Number(inv.totalAdt) || 0) * (inv.adt || 0) + (Number(inv.totalChd) || 0) * (inv.chd || 0) + (Number(inv.totalInf) || 0) * (inv.inf || 0);
}

const PAX_FIELDS = [
  { paxType: "ADULT", count: "adt", total: "totalAdt", fare: "fareAdt" },
  { paxType: "CHILD", count: "chd", total: "totalChd", fare: "fareChd" },
] as const;

/** `calculateServiceFeeAmount`: phí markup `fees` (FIXED/PERCENT, min/max) × số khách; em bé không tính. */
export function markupAmount(fees: any[] | undefined, inv: any): number {
  return (fees ?? []).reduce((sum, fee) => {
    const pax = PAX_FIELDS.find((p) => p.paxType === fee?.paxType);
    if (!pax) return sum;
    let per = Number(fee.amount) || 0;
    if (fee.unitType === "PERCENT") per = ((Number(inv[fee.percentBase === "FARE" ? pax.fare : pax.total]) || 0) * per) / 100;
    if (fee.minFee !== undefined && fee.minFee !== null) per = Math.max(per, Number(fee.minFee));
    if (fee.maxFee !== undefined && fee.maxFee !== null) per = Math.min(per, Number(fee.maxFee));
    return sum + per * (inv[pax.count] || 0);
  }, 0);
}

/** Có phí PERCENT → markup tính lại trên inventory đã trừ discount chỉ là gần đúng (doc §11 "Rủi ro"). */
export const hasPercentFee = (fees: any[] | undefined) => (fees ?? []).some((f) => f?.unitType === "PERCENT");

export const vendorTotalWithMarkup = (inv: any, fare: any) => vendorTotal(inv, fare.system) + (inv.excludeFees ? 0 : markupAmount(fare.fees, inv));

/** Index inventory Economy rẻ nhất chưa phải special fare (`findCheapestEconomyInventory`). */
export function findCheapestEconomyInventory(flight: any, price: (inv: any) => number): number {
  let best = -1;
  let bestPrice = Infinity;
  (flight.inventories ?? []).forEach((inv: any, i: number) => {
    if (specialTypeOf(inv) || !isEconomyCabin(inv.cabinClass)) return;
    const p = price(inv);
    if (p < bestPrice) {
      best = i;
      bestPrice = p;
    }
  });
  return best;
}

export type ParsedFlightValue = {
  fareType: string;
  inventoryId: string;
  seats: number;
  leg: number;
  flightNumber: string;
  origin: string;
  destination: string;
  departureDate: string | null;
  departureTime: string | null;
  legacy: boolean;
};

const FLIGHT_VALUE_PATTERN = new RegExp(String.raw`^(\d)([A-Z0-9]+?)(${SPECIAL_FARE_TYPES.join("|")})([A-Z]{3})([A-Z]{3})(\d{8})(\d{2})(\d{2})(\d{2})([0-9a-f]{32})$`);

/**
 * `parseSpecialFareFlightValue` (§3.1): `{leg}{số hiệu}{fareType}{đi}{đến}{yyyyMMdd}{HHmm}{số khách 2 số}{inventoryId bỏ gạch}`.
 * Vẫn đọc format cũ `{fareType}|{inventoryId}|{số khách}|{reference}` (legacy = true).
 */
export function parseSpecialFlightValue(value: unknown): ParsedFlightValue | null {
  if (typeof value !== "string") return null;
  if (value.includes("|")) {
    const [fareType, inventoryId, seats, ...rest] = value.split("|");
    if (!(SPECIAL_FARE_TYPES as readonly string[]).includes(fareType) || !inventoryId || !rest.length) return null;
    const ref = rest.join("|");
    return { fareType, inventoryId, seats: Number(seats), leg: 0, flightNumber: "", origin: "", destination: "", departureDate: fareType === "ISCH" && /^\d{4}-\d{2}-\d{2}$/.test(ref) ? ref : null, departureTime: null, legacy: true };
  }
  const m = FLIGHT_VALUE_PATTERN.exec(value);
  if (!m) return null;
  const [, leg, flightNumber, fareType, origin, destination, d, hh, mm, seats, id] = m;
  return {
    fareType,
    inventoryId: `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`,
    seats: Number(seats),
    leg: Number(leg),
    flightNumber,
    origin,
    destination,
    departureDate: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`,
    departureTime: `${hh}:${mm}`,
    legacy: false,
  };
}

/** Chỗ phí + thuế chứa được discount (`allocateDiscountIntoInventories` trả null khi không đủ). */
export function discountCapacity(inv: any): number {
  return ["Adt", "Chd", "Inf"].reduce((sum, sfx) => {
    const count = Number(inv[sfx.toLowerCase()]) || 0;
    const per = Math.max(0, Math.min(Number(inv[`fee${sfx}`]) || 0, Number(inv[`total${sfx}`]) || 0)) + Math.max(0, Math.min(Number(inv[`tax${sfx}`]) || 0, Number(inv[`total${sfx}`]) || 0));
    return sum + per * count;
  }, 0);
}

/** Inventory rẻ nhất (không phải vé đặc biệt) của chuyến theo `price`, mọi hạng hoặc chỉ Economy — `findCheapestInventory`. */
export function findCheapestVendorInventory(flight: any, price: (inv: any) => number, economyOnly: boolean): any | null {
  let best: any = null;
  let bestPrice = Infinity;
  for (const inv of flight?.inventories ?? []) {
    if (specialTypeOf(inv) || (economyOnly && !isEconomyCabin(inv.cabinClass))) continue;
    const p = price(inv);
    if (p < bestPrice) {
      best = inv;
      bestPrice = p;
    }
  }
  return best;
}

/** Ngày bay trong flightValue ARS: 8 chữ số ngay sau mã chặng (`readVendorFlightValueDate`). */
export function readVendorFlightValueDate(fv: string, origin: string, destination: string): string | null {
  const route = `${origin}${destination}`.toUpperCase();
  const i = fv.toUpperCase().indexOf(route);
  const d = i < 0 ? "" : fv.slice(i + route.length, i + route.length + 8);
  return /^\d{8}$/.test(d) ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : null;
}

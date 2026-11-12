import { FARE_TYPE_BY_SOURCE, SpecialConfig, SpecialRule, SpecialSource } from "../../helpers/specialInventoryAdmin";
import {
  Pax,
  getRuleUnitPrices,
  hasDeparted,
  isSkyJoySearchablePax,
  isWithinDepartureRange,
  matchesFlight,
  parseSpecialFlightValue,
  ruleOffSaleReason,
  searchNotEligibleReason,
  sourceInactiveReason,
  specialTypeOf,
  toSpecialFareFlight,
} from "./rules";

/**
 * Kiểm tra BE search đã MERGE dòng DB (`special_flight_inventory`) vào kết quả chưa, và giá trị offer có khớp dòng
 * không. Không đối chiếu điều kiện giá với vendor / SkyJoy (ngoài phạm vi):
 *   - dòng đang bán (ứng viên) mà search không có offer → "CHƯA MERGE" (WARN, kèm gợi ý lý do có thể);
 *   - offer có trong search → mọi giá trị lấy từ dòng phải khớp DB (FAIL nếu lệch);
 *   - offer trỏ tới dòng không tồn tại / không còn bán / source tắt → FAIL.
 */

export type CheckStatus = "PASS" | "FAIL" | "WARN" | "INFO";
export type Check = { status: CheckStatus; source: SpecialSource; flight?: string; ruleId?: string; item: string; expected?: unknown; actual?: unknown; note?: string };

/** Offer đặc biệt có trong response — dùng để đối chiếu FE. */
export type FoundOffer = {
  source: SpecialSource;
  fareType: "ISSK" | "ISSV" | "ISCH";
  flightKey: string;
  rule: SpecialRule | null;
  fare: any;
  flight: any;
  inventory: any;
  /** Giá cả đoàn BE trả cho inventory (totalAmount) — FE phải hiển thị số này, ISSK cộng thêm markup fees. */
  apiTotal: number;
};

export type RuleStatus = { rule: SpecialRule; merged: boolean; reason: string };

export type EvaluateInput = {
  fareData: any[];
  rules: SpecialRule[];
  config: SpecialConfig;
  clientId: string;
  now: Date;
  pax: Pax;
  system: string;
  origin: string;
  destination: string;
  departureDate: string;
  /** 0 = một chiều (mặc định), 1 = khứ hồi. */
  itinerary?: 0 | 1;
};

export type EvaluateResult = { checks: Check[]; offers: FoundOffer[]; ruleStatuses: RuleStatus[] };

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export function evaluateSearch(input: EvaluateInput): EvaluateResult {
  const { fareData, rules, config, clientId, now, pax, system, origin, destination, departureDate } = input;
  const seats = pax.adt + pax.chd;
  const checks: Check[] = [];
  const offers: FoundOffer[] = [];
  const ruleStatuses: RuleStatus[] = [];
  const add = (c: Check) => checks.push(c);
  const byId = new Map(rules.map((r) => [r.id, r]));

  // 1. Mọi inventory đặc biệt trong response → kiểm khớp với dòng DB mà flightValue trỏ tới.
  for (const fare of fareData) {
    for (const flight of fare.flights ?? []) {
      const t = toSpecialFareFlight(flight);
      const key = t ? `${t.flightNumber}|${t.departureDate}` : `${(flight.segments ?? []).map((s: any) => s.flightNumber).join("+")}|${flight.flightDate}`;
      for (const inv of flight.inventories ?? []) {
        const type = specialTypeOf(inv) as FoundOffer["fareType"] | null;
        if (!type) continue;
        const source = (Object.keys(FARE_TYPE_BY_SOURCE) as SpecialSource[]).find((s) => FARE_TYPE_BY_SOURCE[s] === type)!;
        const fv = parseSpecialFlightValue(inv.flightValue);
        const rule = fv ? byId.get(fv.inventoryId) ?? null : null;
        checkOffer(source, type, key, fare, flight, inv, fv, rule, t);
        offers.push({ source, fareType: type, flightKey: key, rule, fare, flight, inventory: inv, apiTotal: Number(inv.totalAmount) || 0 });
      }
    }
  }

  // 2. Search không đủ điều kiện (khứ hồi / có em bé…) → không được có offer đặc biệt nào, kể cả chiều về.
  const searchReason = searchNotEligibleReason(pax, { itinerary: input.itinerary ?? 0, currency: "VND" });
  if (searchReason) {
    for (const o of offers) add({ status: "FAIL", source: o.source, flight: o.flightKey, ruleId: o.rule?.id, item: `search ${searchReason} nhưng vẫn có offer ${o.fareType}`, expected: "không có", actual: o.inventory.flightValue });
    if (!offers.length) add({ status: "PASS", source: "SERIES", item: `search ${searchReason} → không có offer ISSK/ISSV/ISCH (đúng)` });
  }

  // 3. Mọi dòng DB của chặng + ngày bay → đã merge chưa.
  for (const rule of rules) {
    if (rule.origin !== origin || rule.destination !== destination || rule.airlineCode.toUpperCase() !== system.toUpperCase()) continue;
    if (!isWithinDepartureRange(rule, departureDate)) continue;
    const source = rule.sourceId;
    const merged = offers.filter((o) => o.rule?.id === rule.id);
    const blocked =
      searchReason ??
      sourceInactiveReason(config, source, clientId, now) ??
      (source === "SKYJOY" && !isSkyJoySearchablePax(pax) ? "SkyJoy chỉ 1–2 NL+TE, không em bé" : null) ??
      ruleOffSaleReason(rule, seats, now) ??
      (source === "CHARTER" && hasDeparted(departureDate, rule.departureTime, now) ? "chuyến hôm nay đã qua giờ bay" : null);

    if (blocked) {
      ruleStatuses.push({ rule, merged: merged.length > 0, reason: blocked });
      if (!searchReason) for (const o of merged) add({ status: "FAIL", source, flight: o.flightKey, ruleId: rule.id, item: "dòng không được áp dụng nhưng search vẫn trả offer", expected: "không có", actual: o.inventory.flightValue, note: blocked });
      if (!merged.length) add({ status: "INFO", source, ruleId: rule.id, flight: ruleLabel(rule), item: "dòng không áp dụng → không có offer (đúng)", note: blocked });
      continue;
    }
    if (merged.length) {
      ruleStatuses.push({ rule, merged: true, reason: `đã merge: ${merged.map((o) => o.flightKey).join(", ")}` });
      add({ status: "PASS", source, ruleId: rule.id, flight: ruleLabel(rule), item: `đã merge vào search (${merged.length} offer)` });
      continue;
    }
    // Đang bán mà không có offer: gợi ý lý do (không kết luận — không đối chiếu điều kiện giá).
    const hint = missingHint(rule);
    ruleStatuses.push({ rule, merged: false, reason: hint });
    const expectedMiss = hint.includes("đúng logic");
    add({ status: expectedMiss ? "INFO" : rule.sourceId === "CHARTER" ? "FAIL" : "WARN", source, ruleId: rule.id, flight: ruleLabel(rule), item: expectedMiss ? "không có offer: ARS không có chuyến khớp dòng" : "CHƯA MERGE: dòng đang bán, ARS có chuyến nhưng search không có offer", note: hint });
  }

  return { checks, offers, ruleStatuses };

  function ruleLabel(r: SpecialRule) {
    return `${r.flightNumber ?? "*"}|${departureDate}${r.departureTime ? " " + r.departureTime.slice(0, 5) : ""}`;
  }

  function missingHint(rule: SpecialRule): string {
    if (rule.sourceId === "CHARTER") return "CHARTER không phụ thuộc ARS — thiếu là lỗi BE";
    const flights = fareData.flatMap((f) => (f.flights ?? []).map((fl: any) => toSpecialFareFlight(fl)).filter(Boolean)) as NonNullable<ReturnType<typeof toSpecialFareFlight>>[];
    const match = flights.filter((f) => matchesFlight(rule, f));
    if (!match.length) {
      if (!rule.flightNumber) return `ARS không trả chuyến bay thẳng ${rule.airlineCode} nào khớp (${flights.length} chuyến bay thẳng) → không merge (đúng logic)`;
      const sameNo = flights.filter((f) => f.flightNumber === rule.flightNumber && f.departureDate === departureDate);
      if (sameNo.length && rule.departureTime)
        return `ARS có ${rule.flightNumber} lúc ${[...new Set(sameNo.map((f) => f.departureTime.slice(0, 5)))].join(", ")} ≠ giờ dòng ${rule.departureTime.slice(0, 5)} → không khớp (đúng logic)`;
      return `ARS không trả chuyến bay thẳng ${rule.flightNumber} ngày ${departureDate} → không merge (đúng logic)`;
    }
    // ARS có chuyến khớp: ghi giá Eco ARS rẻ nhất để tham khảo (không kết luận điều kiện giá).
    const ecoTotals = fareData.flatMap((f) =>
      (f.flights ?? []).filter((fl: any) => { const t = toSpecialFareFlight(fl); return t && matchesFlight(rule, t); })
        .flatMap((fl: any) => (fl.inventories ?? []).filter((i: any) => !specialTypeOf(i) && /^eco/i.test(String(i.cabinClass ?? ""))).map((i: any) => Number(i.totalAdt) * (i.adt || 0) + Number(i.totalChd || 0) * (i.chd || 0)))
    );
    if (!ecoTotals.length) return `ARS có chuyến nhưng không có hạng Economy vendor (BE chỉ dựng từ hạng Eco) → không merge (đúng logic)`;
    const eco = `Eco ARS rẻ nhất ${Math.min(...ecoTotals).toLocaleString("vi-VN")}`;
    const ref = (rule.totalPrice ?? 0) * seats + (rule.discountAmount ?? 0);
    const label = rule.sourceId === "SKYJOY" ? "có thể SkyJoy hết chỗ / điều kiện giá" : "có thể do điều kiện giá";
    return `ARS CÓ chuyến khớp nhưng chưa merge — ${label} (${eco}; total_price×${seats} + discount = ${ref.toLocaleString("vi-VN")})`;
  }

  function checkOffer(source: SpecialSource, type: FoundOffer["fareType"], key: string, fare: any, flight: any, inv: any, fv: ReturnType<typeof parseSpecialFlightValue>, rule: SpecialRule | null, t: ReturnType<typeof toSpecialFareFlight>) {
    if (!fv) return add({ status: "FAIL", source, flight: key, item: "flightValue không đúng format {fareType}|{inventoryId}|{số khách}|{reference}", actual: inv.flightValue });
    if (!rule) return add({ status: "FAIL", source, flight: key, item: "inventoryId trong flightValue không có trong DB", actual: fv.inventoryId });
    const fail = (item: string, expected: unknown, actual: unknown) => add({ status: "FAIL", source, flight: key, ruleId: rule.id, item, expected, actual });

    if (rule.sourceId !== source) fail("source của dòng ≠ fareType", source, rule.sourceId);
    if (fv.seats !== seats) fail("flightValue.số khách = NL + TE", seats, fv.seats);
    // Chuyến / chặng / ngày khớp dòng.
    const flightNo = flight.segments?.[0]?.flightNumber;
    const flightDate = String(flight.flightDate ?? "").slice(0, 10);
    if (rule.origin !== origin || rule.destination !== destination) fail("chặng", `${rule.origin}-${rule.destination}`, `${origin}-${destination}`);
    if (rule.airlineCode.toUpperCase() !== String(fare.system ?? "").replace(/^_+/, "").toUpperCase()) fail("hãng (system)", rule.airlineCode, fare.system);
    if (rule.flightNumber && rule.flightNumber !== (t?.flightNumber ?? flightNo)) fail("số hiệu chuyến", rule.flightNumber, flightNo);
    if (!isWithinDepartureRange(rule, flightDate)) fail("ngày bay trong khoảng của dòng", `${rule.departureStartDate ?? "…"}~${rule.departureEndDate ?? "…"}`, flightDate);
    if (rule.departureTime && t && rule.departureTime.slice(0, 5) !== t.departureTime.slice(0, 5)) fail("giờ bay", rule.departureTime, t.departureTime);
    const off = ruleOffSaleReason(rule, seats, now);
    if (off) fail("dòng phải đang bán (isRuleOnSale)", "đang bán", off);

    // fareType trên mọi segment + cờ.
    const ft = inv.fareType && typeof inv.fareType === "object" ? inv.fareType : {};
    const segs: string[] = (flight.segments ?? []).map((s: any) => s.flightNumber);
    if (segs.some((s) => String(ft[s] ?? "").toUpperCase() !== type)) fail(`fareType = ${type} trên mọi segment`, type, inv.fareType);
    if (!inv.excludeAutoApplyVoucher) fail("cờ excludeAutoApplyVoucher", true, inv.excludeAutoApplyVoucher ?? null);
    if (type === "ISSK" && inv.excludeFees) fail("ISSK không có excludeFees (markup vẫn cộng)", false, inv.excludeFees);

    // Giá: ISSV/ISCH lấy thẳng từ dòng.
    if (type !== "ISSK") {
      const unit = getRuleUnitPrices(rule);
      if (!unit) return fail("dòng có total_price", "có", null);
      const exp: Record<string, number | boolean> = {
        adt: pax.adt, chd: pax.chd, inf: 0,
        fareAdt: unit.fare, taxAdt: unit.tax, feeAdt: unit.fee, totalAdt: unit.total,
        ...(pax.chd ? { fareChd: unit.fare, taxChd: unit.tax, feeChd: unit.fee, totalChd: unit.total } : {}),
        totalAmount: unit.total * seats,
        excludeFees: true,
      };
      const bad = Object.entries(exp).filter(([f, e]) => (typeof e === "boolean" ? !!inv[f] !== e : Number(inv[f] ?? 0) !== e));
      for (const [f, e] of bad) fail(`inventory.${f} khớp DB (total_price ${rule.totalPrice}, base/tax/fee ${rule.baseFare}/${rule.totalTax}/${rule.totalFee})`, e, inv[f] ?? null);
      if (!bad.length) add({ status: "PASS", source, flight: key, ruleId: rule.id, item: `giá khớp DB: ${unit.total} × ${seats} = ${unit.total * seats}` });
    }
    if (type === "ISCH") {
      const seg = flight.segments?.[0];
      const exp: Record<string, [unknown, unknown]> = {
        "fareData.id": [`ISCH-${rule.id}`, fare.id],
        "fareData.fees": [[], fare.fees],
        "segment.startTime": [`${flightDate}T${rule.departureTime}Z`, seg?.startTime],
        "segment.seat (= available_slots)": [rule.availableSlots ?? 0, seg?.seat],
        "inventory.cabinClass (= cabin_class)": [rule.cabinClass ?? "", inv.cabinClass],
        "inventory.fareBasis (= fare_class)": [rule.fareClass ? { [rule.flightNumber!]: rule.fareClass } : {}, inv.fareBasis],
        "flightValue.reference (= ngày bay)": [flightDate, fv.reference],
      };
      for (const [item, [e, a]] of Object.entries(exp)) if (!same(e, a)) fail(item, e, a);
    }
  }
}

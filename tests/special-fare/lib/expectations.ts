import { FARE_TYPE_BY_SOURCE, SpecialConfig, SpecialRule, SpecialSource } from "../../helpers/specialInventoryAdmin";
import {
  Pax,
  ParsedFlightValue,
  SKYJOY_AIRLINE,
  discountCapacity,
  findCheapestVendorInventory,
  getRulePartyTotal,
  getRuleReferenceTotal,
  getRuleUnitPrices,
  hasDeparted,
  hasPercentFee,
  isSkyJoySearchablePax,
  isWithinDepartureRange,
  markupAmount,
  parseSpecialFlightValue,
  ruleOffSaleReason,
  searchNotEligibleReason,
  selectRule,
  sourceInactiveReason,
  specialTypeOf,
  toSpecialFareFlight,
  vendorTotal,
  vendorTotalWithMarkup,
} from "./rules";

/**
 * API ↔ DB theo SỐ HIỆU CHUYẾN (mỗi ngày 1 số hiệu = 1 chuyến) — doc special-flight-inventory.md §2, §3:
 *   - SERIES (ISSV): chuyến ARS khớp dòng (số hiệu, ngày, giờ nếu dòng đặt). Điều kiện: giá kho × khách + discount <
 *     giá Eco vendor rẻ nhất (gồm markup, trước voucher) → THÊM hạng ISSV giá = giá kho (không markup, không voucher).
 *   - SKYJOY (ISSK): như SERIES nhưng so với inventory vendor rẻ nhất MỌI hạng → THÊM hạng ISSK giá = giá vendor đó −
 *     discount (markup vẫn cộng). Cần thêm SkyJoy live còn chỗ (test không gọi được) → đủ điều kiện mà thiếu = WARN.
 *   - CHARTER (ISCH): không điều kiện giá → luôn THÊM fareData mới giá = giá kho.
 *   - Dòng DB có số hiệu nhưng API không có chuyến / lệch giờ bay → WARN (thông tin DB ≠ API).
 */

export type CheckStatus = "PASS" | "FAIL" | "WARN" | "INFO";
export type RowCheck = { status: CheckStatus; item: string; expected?: unknown; actual?: unknown; note?: string };

export type FoundOffer = {
  source: SpecialSource;
  fareType: "ISSK" | "ISSV" | "ISCH";
  flightKey: string;
  rule: SpecialRule | null;
  fv: ParsedFlightValue | null;
  fare: any;
  flight: any;
  inventory: any;
  /** Giá khách trả cho cả đoàn: vendorTotal + markup `fareData.fees` (trừ inventory excludeFees). */
  displayTotal: number;
};

export type FlightRow = {
  key: string;
  flightNumber: string;
  date: string;
  source: SpecialSource;
  fareType: FoundOffer["fareType"];
  rule: SpecialRule | null;
  dbTime: string | null;
  apiTime: string | null;
  /** Vendor rẻ nhất dùng cho điều kiện giá (SERIES: Eco; SKYJOY: mọi hạng), gồm markup, cả đoàn. */
  vendor: { total: number; cabin: string } | null;
  /** Giá kho cả đoàn + discount. */
  reference: number | null;
  conditionOk: boolean | null;
  /** Lệch THÔNG TIN DB ↔ API (giờ bay, API không có chuyến) — report tô tím, tách khỏi lệch giá. */
  mismatch: string | null;
  /**
   * Khoảng lệch giá API ↔ kho (chỉ khi API có chuyến):
   *   - SKYJOY: `margin` = API rẻ nhất − (giá kho + discount) — dư địa còn thoả điều kiện; `maxUnitPrice` = giá kho tối đa
   *     / khách vẫn thoả (giá bán thực vẫn = API − discount, không phụ thuộc giá kho);
   *   - SERIES: `gap` = Eco API rẻ nhất (gồm markup) − giá bán kho (không tính discount); dương = series rẻ hơn API.
   */
  spread: {
    margin: number | null;
    maxUnitPrice: number | null;
    gap: number | null;
    sellingTotal: number | null;
    /** SERIES: giá gốc / khách = total_price − markupPerPax (special-fare.json → series). */
    baseUnitPrice?: number | null;
    markupPerPax?: number;
    /** SERIES: markup / khách tối đa còn thoả điều kiện = maxUnitPrice − giá gốc. */
    maxMarkupPerPax?: number | null;
    /** SERIES: markup / khách đề xuất = maxMarkupPerPax làm tròn xuống theo bước (special-fare.json → series.markupStep). */
    suggestedMarkup?: number | null;
  } | null;
  expected: "CÓ" | "KHÔNG" | "CÓ THỂ";
  /** Giá khách phải trả cả đoàn cho offer (FE / meta so với số này). */
  expectedTotal: number | null;
  offer: FoundOffer | null;
  status: CheckStatus;
  note: string;
  checks: RowCheck[];
};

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
  itinerary?: 0 | 1;
  sources?: SpecialSource[];
  /** Markup / khách đã cộng vào giá DB của SERIES (special-fare.json → series.markupPerPax). */
  seriesMarkupPerPax?: number;
  /** Bước làm tròn markup đề xuất (mặc định 10.000). */
  seriesMarkupStep?: number;
};

export type EvaluateResult = { rows: FlightRow[]; offers: FoundOffer[]; blocked: string | null };

const RANK: Record<CheckStatus, number> = { FAIL: 3, WARN: 2, INFO: 1, PASS: 0 };
export const worst = (list: { status: CheckStatus }[]): CheckStatus => list.reduce<CheckStatus>((w, c) => (RANK[c.status] > RANK[w] ? c.status : w), "PASS");
const hhmm = (s: unknown) => String(s ?? "").slice(0, 5);
const money = (v: number | null | undefined) => (v === null || v === undefined ? "—" : Math.round(v).toLocaleString("vi-VN"));
const near = (a: number, b: number) => Math.abs(a - b) <= 1;
const sys = (s: unknown) => String(s ?? "").replace(/^_+/, "").toUpperCase();
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export function evaluateSearch(input: EvaluateInput): EvaluateResult {
  const { fareData, rules, config, clientId, now, pax, origin, destination, departureDate } = input;
  const system = sys(input.system);
  const seats = pax.adt + pax.chd;
  const sources = input.sources ?? (["SKYJOY", "SERIES", "CHARTER"] as SpecialSource[]);
  const rows: FlightRow[] = [];
  const byId = new Map(rules.map((r) => [r.id, r]));

  // Chuyến bay thẳng của system trong response: số hiệu|ngày → mọi lần xuất hiện (nhiều fareData có thể chứa cùng chuyến).
  const apiFlights = new Map<string, { fare: any; flight: any; t: NonNullable<ReturnType<typeof toSpecialFareFlight>> }[]>();
  const offers: FoundOffer[] = [];
  for (const fare of fareData) {
    for (const flight of fare.flights ?? []) {
      const t = toSpecialFareFlight(flight);
      if (t && sys(fare.system) === system && !String(fare.id ?? "").startsWith("ISCH-")) {
        const key = `${t.flightNumber}|${t.departureDate}`;
        apiFlights.set(key, [...(apiFlights.get(key) ?? []), { fare, flight, t }]);
      }
      for (const inv of flight.inventories ?? []) {
        const fareType = specialTypeOf(inv) as FoundOffer["fareType"] | null;
        if (!fareType) continue;
        const fv = parseSpecialFlightValue(inv.flightValue);
        const source = (Object.keys(FARE_TYPE_BY_SOURCE) as SpecialSource[]).find((s) => FARE_TYPE_BY_SOURCE[s] === fareType)!;
        const flightKey = t ? `${t.flightNumber}|${t.departureDate}` : `${fv?.flightNumber || flight.segments?.[0]?.flightNumber}|${fv?.departureDate ?? flight.flightDate}`;
        const displayTotal = vendorTotal(inv, fare.system) + (inv.excludeFees ? 0 : markupAmount(fare.fees, inv));
        offers.push({ source, fareType, flightKey, rule: fv ? byId.get(fv.inventoryId) ?? null : null, fv, fare, flight, inventory: inv, displayTotal });
      }
    }
  }
  const used = new Set<FoundOffer>();

  // Search không mang được special fare (khứ hồi / em bé / …) → không được có offer nào.
  const blocked = searchNotEligibleReason(pax, { itinerary: input.itinerary ?? 0, currency: "VND" });
  if (blocked) {
    for (const o of offers) {
      used.add(o);
      rows.push(row({ key: o.flightKey, source: o.source, rule: o.rule, offer: o, expected: "KHÔNG", checks: [{ status: "FAIL", item: `search ${blocked} nhưng vẫn có offer ${o.fareType}`, expected: "không có", actual: o.inventory.flightValue }] }));
    }
    return { rows, offers, blocked };
  }

  for (const source of sources) {
    const fareType = FARE_TYPE_BY_SOURCE[source];
    const srcRules = rules.filter((r) => r.sourceId === source && sys(r.airlineCode) === system && r.origin === origin && r.destination === destination && isWithinDepartureRange(r, departureDate));
    if (!srcRules.length) continue;
    const inactive =
      sourceInactiveReason(config, source, clientId, now) ??
      (source === "SKYJOY" && system !== SKYJOY_AIRLINE ? "SkyJoy chỉ VJ" : null) ??
      (source === "SKYJOY" && !isSkyJoySearchablePax(pax) ? "SkyJoy chỉ 1–2 NL+TE, không em bé" : null);
    const onSale = srcRules.filter((r) => !ruleOffSaleReason(r, seats, now));
    const offerOf = (key: string, ruleId?: string) => offers.find((o) => o.fareType === fareType && o.flightKey === key && (!ruleId || o.fv?.inventoryId === ruleId) && !used.has(o));

    if (source === "CHARTER") {
      // Mỗi số hiệu + giờ bay của các dòng = 1 chuyến; dòng áp dụng theo selectRule.
      const groups = new Map<string, SpecialRule[]>();
      for (const r of srcRules.filter((r) => r.flightNumber)) {
        const k = `${r.flightNumber}|${hhmm(r.departureTime)}`;
        groups.set(k, [...(groups.get(k) ?? []), r]);
      }
      for (const group of groups.values()) {
        const first = group[0];
        const flight = { airlineCode: system, flightNumber: first.flightNumber!, departureDate, departureTime: first.departureTime ?? "" };
        const sel = selectRule(onSale, flight, seats, now);
        const rule = sel ?? first;
        const key = `${first.flightNumber}|${departureDate}`;
        const offer = offerOf(key);
        const reason = inactive ?? (!sel ? ruleOffSaleReason(first, seats, now) ?? "không có dòng được chọn" : null) ?? (hasDeparted(departureDate, rule.departureTime, now) ? "chuyến hôm nay đã qua giờ bay" : null);
        const checks: RowCheck[] = [];
        const expectedTotal = reason ? null : getRulePartyTotal(rule, pax);
        if (reason) checks.push(offer ? { status: "FAIL", item: "dòng không áp dụng nhưng search vẫn có ISCH", expected: "không có", actual: offer.inventory.flightValue, note: reason } : { status: "PASS", item: `không áp dụng → không có ISCH (đúng)`, note: reason });
        else if (!offer) checks.push({ status: "FAIL", item: "CHARTER đang bán nhưng search không có ISCH (charter không phụ thuộc giá ARS)", expected: money(expectedTotal) });
        else checks.push(...checkFixedOffer(offer, rule, expectedTotal!), ...checkCharterFields(offer, rule), ...checkFlightValue(offer, rule, { flightNumber: first.flightNumber!, departureDate, departureTime: rule.departureTime ?? "" }));
        const ars = apiFlights.get(key);
        if (ars) checks.push({ status: "INFO", item: `ARS cũng có ${first.flightNumber} (${ars.map((a) => hhmm(a.t.departureTime)).join(", ")}) — charter giả định ARS không có` });
        if (offer) used.add(offer);
        rows.push(row({ key, source, rule, offer: offer ?? null, expected: reason ? "KHÔNG" : "CÓ", expectedTotal, dbTime: hhmm(rule.departureTime) || null, apiTime: ars ? hhmm(ars[0].t.departureTime) : null, checks }));
      }
      continue;
    }

    // SERIES / SKYJOY: mỗi chuyến bay thẳng của API có dòng được chọn.
    const covered = new Set<string>();
    for (const [key, occ] of apiFlights) {
      const t = occ[0].t;
      const sel = selectRule(onSale, t, seats, now);
      if (!sel) continue;
      covered.add(sel.id);
      // Vendor rẻ nhất của chuyến trên mọi fareData (gồm markup, trước voucher).
      const vendor = cheapestVendor(occ, source);
      const reference = getRuleReferenceTotal(sel, pax);
      const discount = sel.discountAmount ?? 0;
      const cheaper = !!vendor && reference !== null && reference < vendor.total;
      const allocatable = source !== "SKYJOY" || (!!vendor && vendor.total - discount > 0 && discountCapacity(vendor.inv) >= discount);
      const conditionOk = vendor ? cheaper && allocatable : null;
      const expected: FlightRow["expected"] = inactive || !conditionOk ? "KHÔNG" : source === "SKYJOY" ? "CÓ THỂ" : "CÓ";
      const expectedTotal = !conditionOk ? null : source === "SKYJOY" ? vendor!.total - discount : getRulePartyTotal(sel, pax);
      const offer = offerOf(key);
      const cond = vendor
        ? `giá kho ${money(getRulePartyTotal(sel, pax))} + discount ${money(discount)} = ${money(reference)} ${cheaper ? "<" : "≥"} ${source === "SERIES" ? "Eco" : "rẻ nhất"} API ${money(vendor.total)} (${vendor.cabin}, gồm markup)${source === "SKYJOY" && cheaper && !allocatable ? " — phí + thuế không đủ chứa discount" : ""}`
        : `API không có hạng ${source === "SERIES" ? "Economy" : "nào"} để so`;
      const checks: RowCheck[] = [];
      if (inactive) checks.push(offer ? { status: "FAIL", item: `source không chạy nhưng có ${fareType}`, actual: offer.inventory.flightValue, note: inactive } : { status: "PASS", item: "source không chạy → không có offer (đúng)", note: inactive });
      else if (!conditionOk) checks.push(offer ? { status: "FAIL", item: `LỖI NGHIỆP VỤ: giá kho + discount ≥ API nhưng vẫn bán ${fareType}`, expected: "không có", actual: money(offer.displayTotal), note: cond } : { status: "PASS", item: `không đủ điều kiện giá → không có ${fareType} (đúng)`, note: cond });
      else if (!offer) checks.push(source === "SKYJOY" ? { status: "WARN", item: "đủ điều kiện giá nhưng không có ISSK", note: `${cond} — SkyJoy live có thể hết chỗ / không có chuyến (test không gọi được SkyJoy)` } : { status: "FAIL", item: "đủ điều kiện giá nhưng không có ISSV (chưa merge)", expected: money(expectedTotal), note: cond });
      else {
        checks.push({ status: "PASS", item: `đủ điều kiện giá → có ${fareType}`, note: cond });
        checks.push(...(source === "SKYJOY" ? checkSkyJoyOffer(offer, sel, expectedTotal!, vendor!) : checkFixedOffer(offer, sel, expectedTotal!)));
      }
      checks.push(...checkFlightValue(offer, sel, t));
      if (offer) used.add(offer);
      rows.push(row({ key, source, rule: sel, offer: offer ?? null, expected, expectedTotal, dbTime: hhmm(sel.departureTime) || null, apiTime: hhmm(t.departureTime), vendor, reference, conditionOk, checks }));
    }

    /** Vendor rẻ nhất của chuyến trên mọi fareData (gồm markup, trước voucher): SERIES chỉ Economy, SKYJOY mọi hạng. */
    function cheapestVendor(occ: { fare: any; flight: any }[], src: SpecialSource) {
      let best: { total: number; cabin: string; inv: any; fare: any } | null = null;
      for (const { fare, flight } of occ) {
        const inv = findCheapestVendorInventory(flight, (i) => vendorTotalWithMarkup(i, fare), src === "SERIES");
        if (!inv) continue;
        const total = vendorTotalWithMarkup(inv, fare);
        if (!best || total < best.total) best = { total, cabin: inv.cabinClass, inv, fare };
      }
      return best;
    }

    // Dòng có số hiệu mà không được chọn cho chuyến nào: API không có chuyến / lệch giờ / không bán / dòng khác ưu tiên.
    for (const rule of srcRules.filter((r) => r.flightNumber && !covered.has(r.id))) {
      const key = `${rule.flightNumber}|${departureDate}`;
      const occ = apiFlights.get(key);
      const stray = offers.find((o) => o.fv?.inventoryId === rule.id && !used.has(o));
      const off = ruleOffSaleReason(rule, seats, now);
      const checks: RowCheck[] = [];
      const apiTime = occ ? hhmm(occ[0].t.departureTime) : null;
      let mismatch: string | null = null;
      if (!occ) {
        checks.push({ status: off || inactive ? "INFO" : "WARN", item: `API không trả chuyến ${rule.flightNumber} ngày ${departureDate}`, note: off ?? inactive ?? "DB có dòng nhưng ARS không có chuyến → không merge" });
        if (!off && !inactive) mismatch = "API không có chuyến";
      } else if (rule.departureTime && hhmm(rule.departureTime) !== apiTime) {
        checks.push({ status: "WARN", item: `lệch giờ bay: DB ${hhmm(rule.departureTime)} ≠ API ${apiTime} → BE không merge`, expected: `DB ${hhmm(rule.departureTime)}`, actual: `API ${apiTime}` });
        mismatch = `giờ bay DB ${hhmm(rule.departureTime)} ≠ API ${apiTime}`;
      }
      else if (off || inactive) checks.push({ status: "PASS", item: "dòng không áp dụng → không có offer (đúng)", note: off ?? inactive! });
      else {
        const winner = selectRule(onSale, occ[0].t, seats, now);
        checks.push({ status: "INFO", item: "dòng khác được ưu tiên cho chuyến này (selectRule)", actual: winner?.id ?? "—" });
      }
      if (stray) {
        used.add(stray);
        checks.push({ status: "FAIL", item: "search vẫn có offer của dòng này", actual: stray.inventory.flightValue });
      }
      // Không merge nhưng API có chuyến → vẫn ghi giá API rẻ nhất vs giá kho + discount để đối chiếu.
      const vendor = occ ? cheapestVendor(occ, source) : null;
      const reference = getRuleReferenceTotal(rule, pax);
      const conditionOk = vendor && reference !== null ? reference < vendor.total : null;
      if (occ) {
        checks.push({
          status: "INFO",
          item: vendor
            ? `giá kho ${money(getRulePartyTotal(rule, pax))} + discount ${money(rule.discountAmount ?? 0)} = ${money(reference)} ${conditionOk ? "<" : "≥"} ${source === "SERIES" ? "Eco" : "rẻ nhất"} API ${money(vendor.total)} (${vendor.cabin}, gồm markup)${conditionOk ? " — nếu khớp chuyến thì đủ điều kiện giá" : ""}`
            : `API không có hạng ${source === "SERIES" ? "Economy" : "nào"} để so`,
        });
      }
      rows.push(row({ key, source, rule, offer: stray ?? null, expected: "KHÔNG", dbTime: hhmm(rule.departureTime) || null, apiTime, vendor, reference, conditionOk, checks, mismatch }));
    }
    if (!apiFlights.size && srcRules.some((r) => !r.flightNumber)) {
      rows.push(row({ key: `*|${departureDate}`, source, rule: srcRules.find((r) => !r.flightNumber) ?? null, offer: null, expected: "KHÔNG", checks: [{ status: "INFO", item: `API không trả chuyến bay thẳng ${system} nào` }] }));
    }
  }

  // Offer không gắn được vào dòng / chuyến nào (bỏ qua loại vé không kiểm ở lần chạy này, vd --source SERIES).
  for (const o of offers.filter((o) => !used.has(o) && sources.includes(o.source))) {
    const why = !o.fv ? "flightValue sai format" : !o.rule ? `inventoryId ${o.fv.inventoryId} không có trong DB` : `dòng ${o.rule.id} không phải dòng được chọn / không áp dụng`;
    rows.push(row({ key: o.flightKey, source: o.source, rule: o.rule, offer: o, expected: "KHÔNG", checks: [{ status: "FAIL", item: `offer ${o.fareType} không khớp dòng DB`, actual: o.inventory.flightValue, note: why }] }));
  }

  // SkyJoy: test không gọi được SkyJoy live. Lượt đã có ≥ 1 ISSK → SkyJoy chạy, chuyến thiếu chỉ là hết chỗ / không mở bán
  // (INFO). Không có ISSK nào dù nhiều chuyến đủ điều kiện → giữ WARN (SkyJoy có thể lỗi / tắt).
  if (offers.some((o) => o.fareType === "ISSK")) {
    for (const r of rows.filter((r) => r.fareType === "ISSK" && r.expected === "CÓ THỂ" && !r.offer)) {
      for (const c of r.checks) if (c.status === "WARN") c.status = "INFO";
      Object.assign(r, { status: worst(r.checks), note: `SkyJoy không mở bán chuyến này (lượt có ISSK chuyến khác) — ${r.checks[0]?.note ?? ""}` });
    }
  }

  rows.sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }) || a.source.localeCompare(b.source));
  return { rows, offers: offers.filter((o) => sources.includes(o.source)), blocked: null };

  function row(r: Partial<FlightRow> & Pick<FlightRow, "key" | "source" | "rule" | "offer" | "expected" | "checks">): FlightRow {
    const [flightNumber, date] = r.key.split("|");
    const status = worst(r.checks);
    const top = r.checks.find((c) => c.status === status) ?? r.checks[0];
    return {
      flightNumber,
      date,
      fareType: FARE_TYPE_BY_SOURCE[r.source],
      dbTime: null,
      apiTime: null,
      vendor: null,
      reference: null,
      conditionOk: null,
      expectedTotal: null,
      mismatch: null,
      ...r,
      vendor: r.vendor ? { total: r.vendor.total, cabin: r.vendor.cabin } : null,
      spread: spreadOf(r.source, r.rule, r.vendor ?? null),
      status,
      note: top ? `${top.item}${top.note ? ` — ${top.note}` : ""}` : "",
    };
  }

  function spreadOf(source: SpecialSource, rule: SpecialRule | null, vendor: { total: number } | null): FlightRow["spread"] {
    if (!rule || !vendor || source === "CHARTER") return null;
    const party = getRulePartyTotal(rule, pax);
    const reference = getRuleReferenceTotal(rule, pax);
    const discount = rule.discountAmount ?? 0;
    if (party === null || reference === null) return null;
    // Điều kiện chặt: giá kho × khách + discount < API → giá kho / khách tối đa = ceil((API − discount) / khách) − 1 (khi chỉ có NL hoặc TE cùng giá).
    const maxUnitPrice = seats > 0 ? Math.ceil((vendor.total - discount) / seats) - 1 : null;
    return source === "SKYJOY"
      ? { margin: vendor.total - reference, maxUnitPrice, gap: null, sellingTotal: vendor.total - discount }
      : (() => {
          const markupPerPax = input.seriesMarkupPerPax ?? 0;
          const baseUnitPrice = rule.totalPrice === null ? null : rule.totalPrice - markupPerPax;
          return {
            margin: vendor.total - reference,
            maxUnitPrice,
            gap: vendor.total - party,
            sellingTotal: party,
            baseUnitPrice,
            markupPerPax,
            maxMarkupPerPax: maxUnitPrice !== null && baseUnitPrice !== null ? maxUnitPrice - baseUnitPrice : null,
            suggestedMarkup: (() => {
              const max = maxUnitPrice !== null && baseUnitPrice !== null ? maxUnitPrice - baseUnitPrice : null;
              const step = Math.max(1, input.seriesMarkupStep ?? 10_000);
              return max === null || max <= 0 ? null : Math.max(0, Math.floor(max / step) * step);
            })(),
          };
        })();
  }

  /** ISSV / ISCH: giá lấy thẳng từ dòng, không markup, không voucher. */
  function checkFixedOffer(o: FoundOffer, rule: SpecialRule, expectedTotal: number): RowCheck[] {
    const out: RowCheck[] = [];
    const inv = o.inventory;
    const adt = getRuleUnitPrices(rule, "adt")!;
    const chd = getRuleUnitPrices(rule, "chd")!;
    const exp: Record<string, number> = {
      adt: pax.adt, chd: pax.chd, inf: 0,
      fareAdt: pax.adt ? adt.fare : 0, taxAdt: pax.adt ? adt.tax : 0, feeAdt: pax.adt ? adt.fee : 0, totalAdt: pax.adt ? adt.total : 0,
      fareChd: pax.chd ? chd.fare : 0, taxChd: pax.chd ? chd.tax : 0, feeChd: pax.chd ? chd.fee : 0, totalChd: pax.chd ? chd.total : 0,
      totalAmount: (pax.adt ? adt.total : 0) + (pax.chd ? chd.total : 0),
    };
    const bad = Object.entries(exp).filter(([f, e]) => Number(inv[f] ?? 0) !== e);
    for (const [f, e] of bad) out.push({ status: "FAIL", item: `inventory.${f} ≠ DB`, expected: e, actual: inv[f] ?? null });
    if (!near(o.displayTotal, expectedTotal)) out.push({ status: "FAIL", item: "giá bán cả đoàn ≠ giá kho", expected: money(expectedTotal), actual: money(o.displayTotal) });
    else if (!bad.length) out.push({ status: "PASS", item: `giá bán = giá kho ${money(expectedTotal)}` });
    if (!inv.excludeFees) out.push({ status: "FAIL", item: "thiếu cờ excludeFees (không cộng markup)", expected: true, actual: inv.excludeFees ?? null });
    if (!inv.excludeAutoApplyVoucher) out.push({ status: "FAIL", item: "thiếu cờ excludeAutoApplyVoucher (không voucher)", expected: true, actual: inv.excludeAutoApplyVoucher ?? null });
    if (o.fareType === "ISSV") {
      const fb = rule.fareClass || "ISSV";
      const seg = o.flight.segments?.[0]?.flightNumber;
      if (inv.fareBasis && seg && inv.fareBasis[seg] !== fb) out.push({ status: "FAIL", item: "fareBasis = fare_class (không có thì ISSV)", expected: fb, actual: inv.fareBasis[seg] });
      if (rule.cabinClass && inv.cabinClass !== rule.cabinClass) out.push({ status: "FAIL", item: "cabinClass = cabin_class của dòng", expected: rule.cabinClass, actual: inv.cabinClass });
    }
    return out;
  }

  /** ISSK: bản sao inventory vendor rẻ nhất, giá = vendor (gồm markup) − discount; markup vẫn cộng; Economy. */
  function checkSkyJoyOffer(o: FoundOffer, rule: SpecialRule, expectedTotal: number, vendor: { total: number; inv: any; fare: any }): RowCheck[] {
    const out: RowCheck[] = [];
    const inv = o.inventory;
    if (near(o.displayTotal, expectedTotal)) out.push({ status: "PASS", item: `giá ISSK = API rẻ nhất ${money(vendor.total)} − discount ${money(rule.discountAmount ?? 0)} = ${money(expectedTotal)}` });
    else out.push({ status: hasPercentFee(o.fare.fees) ? "WARN" : "FAIL", item: "giá ISSK ≠ API rẻ nhất − discount", expected: money(expectedTotal), actual: money(o.displayTotal), note: hasPercentFee(o.fare.fees) ? "markup PERCENT tính lại trên giá đã trừ discount → lệch nhỏ chấp nhận được" : undefined });
    if (inv.excludeFees) out.push({ status: "FAIL", item: "ISSK không được có excludeFees (markup vẫn cộng)", expected: false, actual: true });
    if (!inv.excludeAutoApplyVoucher) out.push({ status: "FAIL", item: "thiếu cờ excludeAutoApplyVoucher", expected: true, actual: inv.excludeAutoApplyVoucher ?? null });
    if (String(inv.cabinClass) !== "Economy") out.push({ status: "FAIL", item: "ISSK luôn cabinClass Economy", expected: "Economy", actual: inv.cabinClass });
    const seg = o.flight.segments?.[0]?.flightNumber;
    const fb = rule.fareClass || "ISSK";
    if (inv.fareBasis && seg && inv.fareBasis[seg] !== fb) out.push({ status: "FAIL", item: "fareBasis = fare_class (không có thì ISSK)", expected: fb, actual: inv.fareBasis[seg] });
    const vendorKept = (o.flight.inventories ?? []).some((i: any) => i === vendor.inv || (!specialTypeOf(i) && i.flightValue === vendor.inv.flightValue));
    if (!vendorKept) out.push({ status: "FAIL", item: "inventory vendor phải giữ nguyên (ISSK là hạng THÊM)" });
    return out;
  }

  function checkCharterFields(o: FoundOffer, rule: SpecialRule): RowCheck[] {
    const seg = o.flight.segments?.[0];
    const exp: Record<string, [unknown, unknown]> = {
      "fareData.id": [`ISCH-${rule.id}`, o.fare.id],
      "fareData.fees": [[], o.fare.fees],
      "segment.startTime": [`${departureDate}T${rule.departureTime}Z`, seg?.startTime],
      "segment.seat (= available_slots)": [rule.availableSlots ?? 0, seg?.seat],
      "inventory.cabinClass (= cabin_class)": [rule.cabinClass ?? "", o.inventory.cabinClass],
      "inventory.fareBasis (= fare_class, không có thì ISCH)": [{ [rule.flightNumber!]: rule.fareClass || "ISCH" }, o.inventory.fareBasis],
    };
    return Object.entries(exp).filter(([, [e, a]]) => !same(e, a)).map(([item, [e, a]]) => ({ status: "FAIL" as const, item, expected: e, actual: a }));
  }

  /** flightValue mới: {leg}{số hiệu}{fareType}{đi}{đến}{yyyyMMdd}{HHmm}{khách}{inventoryId}. */
  function checkFlightValue(o: FoundOffer | undefined | null, rule: SpecialRule, t: { flightNumber: string; departureDate: string; departureTime: string }): RowCheck[] {
    if (!o) return [];
    const fv = o.fv;
    if (!fv) return [{ status: "FAIL", item: "flightValue sai format", actual: o.inventory.flightValue }];
    if (!byId.has(fv.inventoryId))
      return [{ status: "FAIL", item: "offer trỏ tới dòng KHÔNG có trong DB (BE dùng cache dòng cũ / dòng đã xoá?)", expected: `dòng đang có: ${rule.id}`, actual: fv.inventoryId }];
    const exp: Record<string, [unknown, unknown]> = {
      "flightValue.inventoryId (= dòng được chọn)": [rule.id, fv.inventoryId],
      "flightValue.số khách (= NL + TE)": [seats, fv.seats],
      ...(fv.legacy ? {} : {
        "flightValue.số hiệu": [t.flightNumber, fv.flightNumber],
        "flightValue.chặng": [`${origin}${destination}`, `${fv.origin}${fv.destination}`],
        "flightValue.ngày bay": [t.departureDate, fv.departureDate],
        "flightValue.giờ bay": [hhmm(t.departureTime) || "00:00", fv.departureTime],
      }),
    };
    const out: RowCheck[] = Object.entries(exp).filter(([, [e, a]]) => !same(e, a)).map(([item, [e, a]]) => ({ status: "FAIL" as const, item, expected: e, actual: a }));
    if (fv.legacy) out.push({ status: "WARN", item: "flightValue còn format cũ {fareType}|…", actual: o.inventory.flightValue });
    const segs: string[] = (o.flight.segments ?? []).map((s: any) => s.flightNumber);
    const ft = o.inventory.fareType && typeof o.inventory.fareType === "object" ? o.inventory.fareType : {};
    if (segs.some((s) => String(ft[s] ?? "").toUpperCase() !== o.fareType)) out.push({ status: "FAIL", item: `fareType = ${o.fareType} trên mọi segment`, actual: o.inventory.fareType });
    return out;
  }
}

import type { UiCard } from "../../fe-flight/lib/resultReader";
import type { FareOption } from "../../pages/flight/FlightFareDrawer";
import type { FoundOffer } from "./expectations";
import { markupAmount } from "./rules";

/**
 * FE hiển thị offer đặc biệt có khớp data BE không (doc §2 "Cờ trên inventory", §11.6 "FE web").
 * Theo FE web-user (uat 5af03bf9 — callbackSearchFlights / useChoosenFlightsDetailPrice / DrawerReviewFlights):
 *   - SKYJOY (ISSK) GHI ĐÈ hạng Eco vendor: chuyến chỉ còn 1 hạng Eco (ISSK), giá = totalAmount + markup fees;
 *   - SERIES (ISSV) / CHARTER (ISCH) THÊM hạng: FE gộp trùng theo cabinClass + mã ISSV/ISCH → hạng vendor cùng
 *     cabinClass vẫn hiện; hạng đặc biệt tên "<cabin> - Ưu đãi độc quyền", giá = totalAmount (không markup);
 *   - card = giá/khách của hạng rẻ nhất; chuyến có hạng đặc biệt rẻ nhất → không badge voucher;
 *   - ISSK: banner "Voucher giảm giá đặc biệt".
 */

export type FeStatus = "PASS" | "FAIL" | "WARN" | "INFO";
export type FeCheck = { status: FeStatus; item: string; expected?: unknown; actual?: unknown; note?: string };
export type FeOfferResult = {
  fareType: string;
  flightKey: string;
  ruleId: string | null;
  depTime: string;
  beTotal: number;
  fees: number;
  excludeFees: boolean;
  /** Giá FE phải hiện (cả đoàn / mỗi khách). */
  expectedTotal: number;
  expectedPerPax: number;
  /** Giá nếu FE cộng nhầm markup cho inventory excludeFees. */
  buggyPerPax: number | null;
  cardIndex: number | null;
  card?: UiCard;
  drawer?: FareOption[];
  checks: FeCheck[];
  screenshot?: string;
};

const EXCLUSIVE = ["ISSV", "ISCH"];
const SPECIAL = ["ISSK", ...EXCLUSIVE];
const EXCLUSIVE_LABEL = /ưu đãi độc quyền|exclusive offer/i;
const hhmm = (s: unknown) => String(s ?? "").slice(11, 16);
const near = (a: number | null | undefined, b: number) => a !== null && a !== undefined && Math.abs(a - b) <= 1;
const money = (v: number) => Math.round(v).toLocaleString("vi-VN");

/** fareType là string hoặc { [flightNumber]: code } → mã đặc biệt trong `codes` ("" nếu không có) — như skyscannerFareType.ts. */
export function fareTypeCode(fareType: unknown, codes = SPECIAL): string {
  const values = typeof fareType === "string" ? [fareType] : fareType && typeof fareType === "object" ? Object.values(fareType as object) : [];
  return values.map((v) => String(v ?? "").trim().toUpperCase()).find((v) => codes.includes(v)) ?? "";
}
const exclusiveCode = (inv: any) => fareTypeCode(inv?.fareType, EXCLUSIVE);

/** Giá BE cần hiện cho 1 inventory: totalAmount + markup `fareData.fees`, bỏ markup khi `excludeFees` (ISSV/ISCH). */
export function displayTotal(inv: any, fees: any[] | undefined): number {
  return (Number(inv.totalAmount) || 0) + (inv.excludeFees ? 0 : markupAmount(fees, inv));
}

/** Hạng FE hiện cho 1 chuyến: sort totalAmount, bỏ HF, gộp trùng (cabinClass + mã ISSV/ISCH). */
export function feVisibleInventories(flight: any): any[] {
  const seen = new Set<string>();
  return [...(flight.inventories ?? [])]
    .sort((a, b) => a.totalAmount - b.totalAmount)
    .filter((inv) => {
      const key = `${inv.cabinClass}|${exclusiveCode(inv)}`;
      if (inv.cabinClass === "HF" || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

export function findCards(cards: UiCard[], offer: FoundOffer): UiCard[] {
  const seg = offer.flight.segments?.[0];
  const code = String(seg?.flightNumber ?? "");
  const dep = hhmm(seg?.startTime);
  return cards.filter((c) => c.legs.length === 1 && c.legs[0].flightCodes.replace(/\s+/g, "").includes(code) && (!dep || c.legs[0].depTime.padStart(5, "0") === dep));
}

export function checkOfferOnFe(offer: FoundOffer, seats: number, card: UiCard | undefined, drawer: FareOption[] | undefined, cardText: string): FeOfferResult {
  const inv = offer.inventory;
  const isExclusive = EXCLUSIVE.includes(offer.fareType);
  const fees = markupAmount(offer.fare.fees, inv);
  const expectedTotal = displayTotal(inv, offer.fare.fees);
  const expectedPerPax = expectedTotal / seats;
  const buggyPerPax = inv.excludeFees && fees > 0 ? (Number(inv.totalAmount) + fees) / seats : null;
  // FE mới bỏ cả feeAdt/feeChd/feeInf của inventory ISSV/ISCH (useChoosenFlightsDetailPrice) — lệch nếu dòng DB có phí.
  const invFee = (Number(inv.feeAdt) || 0) * (Number(inv.adt) || 0) + (Number(inv.feeChd) || 0) * (Number(inv.chd) || 0) + (Number(inv.feeInf) || 0) * (Number(inv.inf) || 0);
  const droppedFeePerPax = isExclusive && invFee > 0 ? (expectedTotal - invFee) / seats : null;
  const checks: FeCheck[] = [];
  const add = (c: FeCheck) => checks.push(c);

  const all = offer.flight.inventories ?? [];
  const visible = feVisibleInventories(offer.flight);
  const sameCabinVendor = all.filter((v: any) => v !== inv && v.cabinClass === inv.cabinClass && !fareTypeCode(v.fareType));

  // 1. Hạng trên data FE nhận: ISSK ghi đè Eco, ISSV/ISCH thêm hạng.
  if (!visible.includes(inv)) {
    const winner = visible.find((v) => v.cabinClass === inv.cabinClass);
    add({ status: "FAIL", item: `FE gộp mất hạng ${offer.fareType} (trùng cabinClass "${inv.cabinClass}")`, expected: `hiện ${offer.fareType} ${money(inv.totalAmount)}`, actual: `giữ ${fareTypeCode(winner?.fareType) || "vendor"} ${winner ? money(winner.totalAmount) : "?"}` });
  }
  if (offer.fareType === "ISSK") {
    if (sameCabinVendor.length) add({ status: "FAIL", item: `ISSK phải ghi đè hạng ${inv.cabinClass} vendor nhưng response còn hạng vendor`, actual: sameCabinVendor.map((v: any) => money(v.totalAmount)) });
    else add({ status: "PASS", item: `ISSK ghi đè hạng ${inv.cabinClass} (không còn ${inv.cabinClass} vendor)` });
  } else if (sameCabinVendor.length) {
    add({ status: "INFO", item: `${offer.fareType} thêm hạng — hạng ${inv.cabinClass} vendor vẫn phải hiện`, actual: sameCabinVendor.map((v: any) => money(displayTotal(v, offer.fare.fees))) });
  }

  if (!card) {
    add({ status: "FAIL", item: "FE không có card cho chuyến có offer đặc biệt", expected: `${offer.flight.segments?.[0]?.flightNumber} ${hhmm(offer.flight.segments?.[0]?.startTime)}` });
    return result();
  }

  // 2. Card: giá/khách của hạng rẻ nhất.
  const cheapest = visible[0];
  const cardExpected = cheapest ? displayTotal(cheapest, offer.fare.fees) / seats : expectedPerPax;
  const cardShowsSpecial = cheapest === inv;
  const label = cardShowsSpecial ? `hạng ${offer.fareType}` : `hạng rẻ nhất ${fareTypeCode(cheapest?.fareType) || "vendor"} ${cheapest?.cabinClass ?? ""}`.trim();
  if (near(card.priceMain, cardExpected)) add({ status: "PASS", item: `giá card/khách (${label})`, expected: Math.round(cardExpected), actual: card.priceMain });
  else if (cardShowsSpecial && buggyPerPax !== null && near(card.priceMain, buggyPerPax)) add({ status: "FAIL", item: "card cộng markup fees vào hạng excludeFees", expected: Math.round(expectedPerPax), actual: card.priceMain, note: `+ fees ${money(fees)}` });
  else if (cardShowsSpecial && droppedFeePerPax !== null && near(card.priceMain, droppedFeePerPax)) add({ status: "FAIL", item: `card bỏ phí trong giá dòng ${offer.fareType} (feeAdt/feeChd)`, expected: Math.round(expectedPerPax), actual: card.priceMain, note: `− ${money(invFee)} (useChoosenFlightsDetailPrice bỏ inventory.fee* với ISSV/ISCH)` });
  else add({ status: "FAIL", item: `giá card/khách không khớp BE (${label})`, expected: Math.round(cardExpected), actual: card.priceMain });

  if (cardShowsSpecial && inv.excludeAutoApplyVoucher) {
    if (card.voucherBadge) add({ status: "FAIL", item: "excludeAutoApplyVoucher nhưng card có badge voucher", expected: "không có", actual: card.voucherBadge });
    else add({ status: "PASS", item: "không badge voucher (excludeAutoApplyVoucher)" });
  }
  if (offer.fareType === "ISSK") {
    const banner = /voucher giảm giá đặc biệt/i.test(cardText);
    add({ status: banner ? "PASS" : "WARN", item: "banner ISSK \"Voucher giảm giá đặc biệt\"", actual: banner ? "có" : "không thấy" });
  }

  // ISCH: chỉ có dữ liệu dòng (không giờ đến / hành lý / máy bay) — card vẫn phải đọc được.
  if (offer.fareType === "ISCH") {
    const leg = card.legs[0];
    if (leg.depTime.padStart(5, "0") !== hhmm(offer.flight.segments?.[0]?.startTime)) add({ status: "FAIL", item: "giờ đi ISCH", expected: hhmm(offer.flight.segments?.[0]?.startTime), actual: leg.depTime });
    if (/NaN|Invalid|undefined|null/i.test(cardText)) add({ status: "FAIL", item: "card ISCH hiện giá trị lỗi (NaN/Invalid/undefined)", actual: cardText.match(/.{0,20}(NaN|Invalid|undefined|null).{0,20}/i)?.[0] });
    else add({ status: "PASS", item: "card ISCH hiển thị được (không giờ đến / hành lý)", actual: `đi ${leg.depTime} · đến "${leg.arrTime}"` });
  }

  // 3. Drawer: hạng đặc biệt đúng giá + đúng tên; ISSV/ISCH vẫn có hạng vendor cùng cabin.
  if (drawer) {
    const priceHit = (f: FareOption, perPax: number) => near(f.price, perPax * seats) || near(f.price, perPax);
    const tagged = drawer.filter((f) => EXCLUSIVE_LABEL.test(f.className));
    const pool = isExclusive ? tagged : drawer.filter((f) => !EXCLUSIVE_LABEL.test(f.className));
    const hit = pool.find((f) => priceHit(f, expectedPerPax));
    const bug = buggyPerPax !== null ? drawer.find((f) => priceHit(f, buggyPerPax)) : droppedFeePerPax !== null ? drawer.find((f) => priceHit(f, droppedFeePerPax)) : undefined;
    const show = drawer.map((f) => `${f.className}: ${f.price === null ? "—" : money(f.price)}`);
    if (hit) add({ status: "PASS", item: `drawer có hạng ${offer.fareType} đúng giá${isExclusive ? " + nhãn \"Ưu đãi độc quyền\"" : ""}`, expected: money(expectedTotal), actual: `${hit.className}: ${money(hit.price!)}` });
    else if (bug) add({ status: "FAIL", item: `drawer: hạng ${offer.fareType} sai giá (${buggyPerPax !== null ? "cộng markup" : "bỏ phí dòng"})`, expected: money(expectedTotal), actual: `${bug.className}: ${money(bug.price!)}` });
    else if (isExclusive && !tagged.length && drawer.some((f) => priceHit(f, expectedPerPax))) add({ status: "FAIL", item: `drawer: hạng ${offer.fareType} đúng giá nhưng thiếu nhãn "Ưu đãi độc quyền"`, actual: show });
    else add({ status: "FAIL", item: `drawer không có hạng ${offer.fareType} giá ${money(expectedTotal)}`, expected: money(expectedTotal), actual: show });

    if (isExclusive && sameCabinVendor.length) {
      const vendor = visible.find((v) => sameCabinVendor.includes(v));
      const vendorPerPax = vendor ? displayTotal(vendor, offer.fare.fees) / seats : null;
      // Hạng vendor được áp voucher → giá BE nằm ở giá gạch (oldPrice), giá đỏ = sau giảm.
      const oldHit = (f: FareOption, perPax: number) => near(f.oldPrice, perPax * seats) || near(f.oldPrice, perPax);
      const vHit = vendorPerPax !== null && drawer.find((f) => !EXCLUSIVE_LABEL.test(f.className) && (priceHit(f, vendorPerPax) || oldHit(f, vendorPerPax)));
      const voucher = vHit && vHit.oldPrice && vHit.price ? ` (giá gạch ${money(vHit.oldPrice)})` : "";
      add({ status: vHit ? "PASS" : "FAIL", item: `drawer vẫn có hạng ${inv.cabinClass} vendor (${offer.fareType} là hạng thêm)`, expected: vendorPerPax !== null ? money(vendorPerPax * seats) : "—", actual: vHit ? `${vHit.className}: ${money(vHit.price!)}${voucher}` : show });
    }
    if (offer.fareType === "ISSK") {
      const sameName = drawer.filter((f) => !EXCLUSIVE_LABEL.test(f.className) && f.className.trim().toLowerCase() === (hit?.className ?? "").trim().toLowerCase());
      if (hit && sameName.length > 1) add({ status: "FAIL", item: `drawer có ${sameName.length} hạng "${hit.className}" — ISSK phải ghi đè, không thêm`, actual: show });
    }
  }
  return result();

  function result(): FeOfferResult {
    return {
      fareType: offer.fareType,
      flightKey: offer.flightKey,
      ruleId: offer.rule?.id ?? null,
      depTime: hhmm(offer.flight.segments?.[0]?.startTime),
      beTotal: Number(inv.totalAmount) || 0,
      fees,
      excludeFees: !!inv.excludeFees,
      expectedTotal,
      expectedPerPax,
      buggyPerPax,
      cardIndex: card?.index ?? null,
      card,
      drawer,
      checks,
    };
  }
}

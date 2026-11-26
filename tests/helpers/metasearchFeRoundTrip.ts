import fs from "fs";
import path from "path";
import { Page } from "@playwright/test";
import { openResultAndCapture, saveResponses } from "../fe-flight/lib/searchCapture";
import { readCards, loadAllCards, CARD_SELECTOR, UiCard } from "../fe-flight/lib/resultReader";
import type { DetailRow, LegInfo } from "./metasearchCompareV2";

/** URL trang kết quả — bỏ `class=economy` (FE lọc hết chuyến khi có tham số này). */
function feResultUrl(webUrl: string): string {
  const u = new URL(webUrl);
  u.searchParams.delete("class");
  return u.toString();
}

/**
 * FE KHỨ HỒI ↔ API ↔ Meta (compare:metasearch:v2 --fe, điều kiện khứ hồi).
 * Web (uat 11/2026) hiển thị khứ hồi theo 2 kiểu (src/utils/flight/isComboFare.ts):
 *   - COMBO: fare Galileo, hoặc VN / 9G có cả chiều đi + về trong 1 fare → 1 card 2 dòng (đi + về), giá trọn gói,
 *     chỉ hiện ở bước chọn chiều đi (byFlightInputIndex loại combo ở bước chiều về);
 *   - 2 CHẶNG LẺ: chọn chiều đi (card 1 dòng) → bấm "Chọn" → danh sách chiều về (card 1 dòng).
 * Kỳ vọng lấy từ kết quả meta ↔ API đã có (DetailRow của compareMetaAgainstWeb): mỗi hành trình meta biết web bán
 * combo hay 2 chặng lẻ, giá web (gồm phí, trước voucher) và giá từng chiều.
 *   - combo: card combo cùng 2 chặng; giá card = giá web rẻ nhất của combo (API) và = giá meta (+ voucher);
 *   - 2 chặng lẻ: card đi + card về; mỗi chiều = giá web rẻ nhất của chiều đó; tổng 2 card = giá meta.
 * Card hiện giá / khách hoặc tổng cả đoàn (FE mới) → nhận cả 2. Mỗi hành trình chụp ảnh card đi / về / combo.
 */

export type RtStatus = "KHỚP" | "Lệch giá dưới 1k" | "LỆCH GIÁ" | "KHÔNG CÓ TRÊN FE" | "KHÔNG KIỂM" | "WEB ẨN (đúng)";
export type RtSide = { card: number | null; gross: number | null; shot?: string };
export type FeRtRow = {
  itinerary: string;
  system: string;
  source: "combo" | "2 chặng lẻ";
  /** Giá web (API) rẻ nhất: combo = trọn gói; 2 chặng lẻ = [đi, về]; cả đoàn, gồm phí, trước voucher. */
  apiTotal: number | null;
  apiLegs: (number | null)[];
  /** Giá meta (+ voucher) cả đoàn. */
  metaTotal: number | null;
  combo?: RtSide;
  out?: RtSide;
  ret?: RtSide;
  /** Tổng FE quy về cả đoàn. */
  feTotal: number | null;
  feMode: "khách" | "đoàn" | "";
  vsApi: RtStatus;
  vsMeta: RtStatus;
  note: string;
};

export type FeRtResult = {
  url: string;
  /** Thư mục ảnh / JSON của điều kiện (page-outbound.png, page-return.png, card…). */
  dir: string;
  ms: number;
  error: string;
  outCards: number;
  retCards: number;
  comboCards: number;
  returnStep: string;
  rows: FeRtRow[];
  counts: { combo: number; split: number; ok: number; apiDiff: number; metaDiff: number; small: number; missing: number; hidden: number };
};

const hhmm = (t: unknown) => {
  const s = String(t ?? "");
  return /T\d{2}:\d{2}/.test(s) ? s.slice(11, 16) : s.padStart(5, "0");
};
const fmt = (n: number | null | undefined) => (n == null ? "—" : Math.round(n).toLocaleString("vi-VN"));
/** Số hiệu bỏ mã hãng (VN6002 / 9G1955 / 6002 → 6002 / 1955) — meta và web ghi khác nhau. */
const flightNo = (code: string) => {
  const c = code.trim().toUpperCase();
  const m = /^(?:[A-Z]{2}|[A-Z]\d|\d[A-Z])(\d+[A-Z]?)$/.exec(c);
  return m ? m[1] : c;
};
const legKeyOfInfo = (l: LegInfo) => `${l.flightNumbers.split("-").map(flightNo).join("-")}|${hhmm(l.depart)}|${hhmm(l.arrive)}`;
const legKeyOfCard = (l: UiCard["legs"][number]) => `${l.flightCodes.split(/[,\s]+/).filter(Boolean).map(flightNo).join("-")}|${hhmm(l.depTime)}|${hhmm(l.arrTime)}`;
/** Web ẩn cả fare Galileo có chặng VJ/JQ (hãng bán, hãng khai thác hoặc số hiệu) — isGalileoVjOrJqFare (uat). */
const isVjOrJqSeg = (s: any) => [s?.airline, s?.operatingAirline, s?.flightNumber].some((v) => /^(VJ|JQ)/.test(String(v ?? "").replace(/_/g, "").toUpperCase()));
const hiddenGalileo = (r: DetailRow) =>
  /GALILEO/i.test(r.system) && (r.raw?.meta?.flights ?? []).some((f: any) => (f.segments ?? []).some(isVjOrJqSeg));
const cardGross = (ui: UiCard) => (ui.voucherBadge && ui.priceStrike != null ? ui.priceStrike : ui.priceMain);

/** Giá card → cả đoàn: card hiện giá / khách hoặc tổng đoàn; chọn cách gần `target` nhất. */
function toParty(gross: number | null, pax: number, target: number | null): { total: number | null; mode: FeRtRow["feMode"] } {
  if (gross == null) return { total: null, mode: "" };
  if (pax <= 1 || target == null) return { total: gross, mode: pax <= 1 ? "đoàn" : "đoàn" };
  return Math.abs(gross * pax - target) < Math.abs(gross - target) ? { total: gross * pax, mode: "khách" } : { total: gross, mode: "đoàn" };
}
const statusOf = (a: number | null, b: number | null): RtStatus => {
  if (a == null || b == null) return "KHÔNG KIỂM";
  const d = Math.abs(a - b);
  return d <= 1 ? "KHỚP" : d < 1000 ? "Lệch giá dưới 1k" : "LỆCH GIÁ";
};

async function shot(page: Page, index: number, file: string): Promise<string | undefined> {
  const el = page.locator(CARD_SELECTOR).nth(index);
  await el.scrollIntoViewIfNeeded().catch(() => {});
  return el.screenshot({ path: file, timeout: 10_000 }).then(() => file, () => undefined);
}

export async function runFeRoundTrip(
  page: Page,
  input: { webUrl: string; from: string; to: string; adults: number; children: number; infants: number; rows: DetailRow[]; dir: string; maxShots?: number }
): Promise<FeRtResult> {
  const url = feResultUrl(input.webUrl);
  fs.mkdirSync(input.dir, { recursive: true });
  const pax = Math.max(input.adults + input.children + input.infants, 1);
  const maxShots = input.maxShots ?? 60;
  let shots = 0;
  const res: FeRtResult = { url, dir: input.dir, ms: 0, error: "", outCards: 0, retCards: 0, comboCards: 0, returnStep: "", rows: [], counts: { combo: 0, split: 0, ok: 0, apiDiff: 0, metaDiff: 0, small: 0, missing: 0, hidden: 0 } };

  const cap = await openResultAndCapture(page, url);
  saveResponses(path.join(input.dir, "responses"), cap.responses);
  res.ms = cap.ms;
  if (cap.error) {
    res.error = cap.error;
    await page.screenshot({ path: path.join(input.dir, "page.png") }).catch(() => {});
    await page.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
    return res;
  }

  // Bước 1: danh sách chiều đi (combo 2 dòng + chiều đi lẻ).
  // Galileo trả hàng trăm fare → cuộn tối đa 2000 card (mặc định 400 không đủ).
  const outLoadedAll = await loadAllCards(page, 2000);
  const outList = await readCards(page);
  fs.writeFileSync(path.join(input.dir, "cards-outbound.json"), JSON.stringify(outList, null, 1));
  await page.screenshot({ path: path.join(input.dir, "page-outbound.png") }).catch(() => {});
  const combos = outList.filter((c) => c.legs.length >= 2);
  const outSingles = outList.filter((c) => c.legs.length === 1 && c.legs[0].from === input.from);
  res.comboCards = combos.length;
  res.outCards = outSingles.length;
  // FE hiện MỖI FARE 1 CARD → 1 hành trình có thể có nhiều card (VD Galileo nhiều fare cùng chuyến) → giữ cả danh sách.
  const group = (cards: UiCard[], key: (c: UiCard) => string) => {
    const m = new Map<string, UiCard[]>();
    for (const c of cards) m.set(key(c), [...(m.get(key(c)) ?? []), c]);
    return m;
  };
  const comboByKey = group(combos, (c) => c.legs.map(legKeyOfCard).join(" + "));
  const outByKey = group(outSingles, (c) => legKeyOfCard(c.legs[0]));
  /** Card của hành trình có giá (quy về cả đoàn) gần `target` nhất + ghi chú khi có nhiều card. */
  const pickCard = (list: UiCard[] | undefined, target: number | null) => {
    if (!list?.length) return { card: undefined as UiCard | undefined, note: "" };
    const ranked = [...list].sort((a, b) => Math.abs((toParty(cardGross(a), pax, target).total ?? Infinity) - (target ?? 0)) - Math.abs((toParty(cardGross(b), pax, target).total ?? Infinity) - (target ?? 0)));
    return { card: ranked[0], note: list.length > 1 ? `${list.length} card cùng hành trình (${list.map((c) => fmt(cardGross(c))).join(", ")})` : "" };
  };

  // Hành trình meta đã ghép với web (bỏ dòng chỉ meta / chỉ web có).
  // Meta trả 1 item / hạng → 1 hành trình nhiều dòng; card web hiện hạng RẺ NHẤT → gộp theo hành trình:
  // giá meta = dòng rẻ nhất, giá web = mọi mức giá của các dòng.
  const merged = new Map<string, DetailRow>();
  for (const r of input.rows) {
    if (r.side !== "META" || (r.webSource !== "combo" && r.webSource !== "2 chặng lẻ") || r.legs.length < 2) continue;
    const k = `${r.webSource}#${r.system}#${r.legs.map(legKeyOfInfo).join(" + ")}`;
    const cur = merged.get(k);
    if (!cur) merged.set(k, { ...r, webPrices: [...r.webPrices], webLegPrices: r.webLegPrices.map((l) => [...l]) });
    else {
      cur.webPrices.push(...r.webPrices);
      r.webLegPrices.forEach((l, i) => (cur.webLegPrices[i] = [...(cur.webLegPrices[i] ?? []), ...l]));
      if ((r.metaFinal ?? Infinity) < (cur.metaFinal ?? Infinity)) Object.assign(cur, { metaFinal: r.metaFinal, metaClass: r.metaClass });
    }
  }
  const rows = [...merged.values()];

  // Combo: kiểm + chụp ngay ở bước chiều đi.
  for (const r of rows.filter((r) => r.webSource === "combo")) {
    const key = r.legs.map(legKeyOfInfo).join(" + ");
    const apiTotal = r.webPrices.length ? Math.min(...r.webPrices) : null;
    const picked = pickCard(comboByKey.get(key), apiTotal);
    const card = picked.card;
    const row: FeRtRow = { itinerary: key, system: r.system, source: "combo", apiTotal, apiLegs: [], metaTotal: r.metaFinal, feTotal: null, feMode: "", vsApi: "KHÔNG CÓ TRÊN FE", vsMeta: "KHÔNG CÓ TRÊN FE", note: "" };
    if (card) {
      const gross = cardGross(card);
      const p = toParty(gross, pax, apiTotal);
      row.combo = { card: card.index, gross };
      if (shots < maxShots) {
        row.combo.shot = await shot(page, card.index, path.join(input.dir, `combo-${r.system}-${key.replace(/[^\w]+/g, "_").slice(0, 60)}.png`));
        shots++;
      }
      Object.assign(row, { feTotal: p.total, feMode: p.mode, vsApi: statusOf(p.total, apiTotal), vsMeta: statusOf(p.total, r.metaFinal) });
      row.note = [row.vsMeta !== "KHỚP" && row.vsApi === "KHỚP" && `meta ${fmt(r.metaFinal)} khác giá web rẻ nhất ${fmt(apiTotal)} (meta chọn hạng: ${r.metaClass})`, picked.note].filter(Boolean).join(" · ");
    } else if (hiddenGalileo(r)) {
      Object.assign(row, { vsApi: "WEB ẨN (đúng)", vsMeta: "WEB ẨN (đúng)", note: "Galileo có chặng do VJ/JQ bán / khai thác → web chủ ý ẩn (isGalileoVjOrJqFare); meta vẫn trả hành trình này" });
    } else {
      row.note = outLoadedAll ? "web không có card combo này" : "chưa cuộn hết danh sách (quá 2000 card) — có thể nằm ở phần chưa tải";
      if (!outLoadedAll) Object.assign(row, { vsApi: "KHÔNG KIỂM", vsMeta: "KHÔNG KIỂM" });
    }
    res.rows.push(row);
  }

  // 2 chặng lẻ: cần danh sách chiều về → bấm "Chọn" 1 chuyến chiều đi lẻ (giá chiều về không phụ thuộc chiều đi đã chọn).
  const splitRows = rows.filter((r) => r.webSource === "2 chặng lẻ");
  let retByKey = new Map<string, UiCard[]>();
  const outShots = new Map<number, string | undefined>();
  if (splitRows.length) {
    // Chụp card chiều đi lẻ trước khi rời bước 1.
    for (const r of splitRows) {
      const card = pickCard(outByKey.get(legKeyOfInfo(r.legs[0])), r.webLegPrices[0]?.length ? Math.min(...r.webLegPrices[0]) : null).card;
      if (card && !outShots.has(card.index) && shots < maxShots) {
        outShots.set(card.index, await shot(page, card.index, path.join(input.dir, `out-${legKeyOfInfo(r.legs[0]).replace(/[^\w]+/g, "_")}.png`)));
        shots++;
      }
    }
    // Chọn chuyến đi lẻ khởi hành sớm nhất (không bị chặn "chiều về quá sát chiều đi").
    const pick = [...outSingles].sort((a, b) => hhmm(a.legs[0].depTime).localeCompare(hhmm(b.legs[0].depTime)))[0];
    if (!pick) res.returnStep = "không có card chiều đi lẻ để bấm Chọn";
    else {
      const el = page.locator(CARD_SELECTOR).nth(pick.index);
      await el.scrollIntoViewIfNeeded().catch(() => {});
      await el.locator(".flights__list--item-choose-btn").first().click({ force: true, timeout: 30_000 }).catch((e: Error) => (res.returnStep = `không bấm được Chọn: ${e.message.split("\n")[0]}`));
      // Đợi danh sách chuyển sang chiều về (card đầu bay từ điểm đến).
      let ok = false;
      for (let i = 0; i < 40 && !res.returnStep; i++) {
        await page.waitForTimeout(500);
        const first = await page.locator(CARD_SELECTOR).first().locator(".flights__list--item-flight-row").first().innerText().catch(() => "");
        if (first.includes(input.to) && first.indexOf(input.to) < first.indexOf(input.from)) {
          ok = true;
          break;
        }
      }
      if (!ok && !res.returnStep) {
        // Có thể FE mở drawer chọn hạng thay vì sang chiều về.
        const drawer = await page.locator(".flights__review-leg, .flights__review-oneway").first().isVisible().catch(() => false);
        res.returnStep = drawer ? "bấm Chọn chiều đi mở drawer, không sang danh sách chiều về" : "không chuyển sang danh sách chiều về sau 20s";
        await page.screenshot({ path: path.join(input.dir, "page-return-fail.png") }).catch(() => {});
      }
      if (ok) {
        await loadAllCards(page, 2000);
        const retList = (await readCards(page)).filter((c) => c.legs.length === 1 && c.legs[0].from === input.to);
        fs.writeFileSync(path.join(input.dir, "cards-return.json"), JSON.stringify(retList, null, 1));
        await page.screenshot({ path: path.join(input.dir, "page-return.png") }).catch(() => {});
        res.retCards = retList.length;
        retByKey = group(retList, (c) => legKeyOfCard(c.legs[0]));
        res.returnStep = `đã chọn chiều đi ${pick.legs[0].flightCodes} ${pick.legs[0].depTime} → ${retList.length} card chiều về`;
      }
    }
  }

  const retShots = new Map<number, string | undefined>();
  for (const r of splitRows) {
    const key = r.legs.map(legKeyOfInfo).join(" + ");
    const apiLegs = [0, 1].map((i) => (r.webLegPrices[i]?.length ? Math.min(...r.webLegPrices[i]) : null));
    const apiTotal = apiLegs.every((v) => v != null) ? apiLegs[0]! + apiLegs[1]! : null;
    const outPick = pickCard(outByKey.get(legKeyOfInfo(r.legs[0])), apiLegs[0]);
    const retPick = pickCard(retByKey.get(legKeyOfInfo(r.legs[1])), apiLegs[1]);
    const out = outPick.card;
    const ret = retPick.card;
    const row: FeRtRow = { itinerary: key, system: r.system, source: "2 chặng lẻ", apiTotal, apiLegs, metaTotal: r.metaFinal, feTotal: null, feMode: "", vsApi: "KHÔNG KIỂM", vsMeta: "KHÔNG KIỂM", note: "" };
    if (out) row.out = { card: out.index, gross: cardGross(out), shot: outShots.get(out.index) };
    if (ret) {
      if (!retShots.has(ret.index) && shots < maxShots) {
        retShots.set(ret.index, await shot(page, ret.index, path.join(input.dir, `ret-${legKeyOfInfo(r.legs[1]).replace(/[^\w]+/g, "_")}.png`)));
        shots++;
      }
      row.ret = { card: ret.index, gross: cardGross(ret), shot: retShots.get(ret.index) };
    }
    if (!out || (!ret && retByKey.size)) {
      Object.assign(row, { vsApi: "KHÔNG CÓ TRÊN FE", vsMeta: "KHÔNG CÓ TRÊN FE", note: [!out && "web không có card chiều đi", !ret && retByKey.size && "web không có card chiều về"].filter(Boolean).join(" · ") });
    } else if (!ret) {
      row.note = `chưa đọc được chiều về: ${res.returnStep}`;
      const o = toParty(row.out!.gross, pax, apiLegs[0]);
      row.vsApi = statusOf(o.total, apiLegs[0]);
    } else {
      const o = toParty(row.out!.gross, pax, apiLegs[0]);
      const t = toParty(row.ret!.gross, pax, apiLegs[1]);
      const fe = o.total != null && t.total != null ? o.total + t.total : null;
      const legStatus = [statusOf(o.total, apiLegs[0]), statusOf(t.total, apiLegs[1])];
      Object.assign(row, {
        feTotal: fe,
        feMode: o.mode,
        vsApi: legStatus.includes("LỆCH GIÁ") ? "LỆCH GIÁ" : legStatus.includes("Lệch giá dưới 1k") ? "Lệch giá dưới 1k" : statusOf(fe, apiTotal),
        vsMeta: statusOf(fe, r.metaFinal),
        note: [
          legStatus[0] !== "KHỚP" && `chiều đi: card ${fmt(o.total)} ≠ API ${fmt(apiLegs[0])}`,
          legStatus[1] !== "KHỚP" && `chiều về: card ${fmt(t.total)} ≠ API ${fmt(apiLegs[1])}`,
          statusOf(fe, r.metaFinal) !== "KHỚP" && statusOf(fe, apiTotal) === "KHỚP" && `meta ${fmt(r.metaFinal)} ≠ tổng 2 chiều rẻ nhất ${fmt(apiTotal)} (meta chọn hạng: ${r.metaClass})`,
          outPick.note && `đi: ${outPick.note}`,
          retPick.note && `về: ${retPick.note}`,
        ].filter(Boolean).join(" · "),
      });
    }
    res.rows.push(row);
  }

  const c = res.counts;
  c.combo = res.rows.filter((r) => r.source === "combo").length;
  c.split = res.rows.filter((r) => r.source === "2 chặng lẻ").length;
  c.ok = res.rows.filter((r) => r.vsApi === "KHỚP" && r.vsMeta === "KHỚP").length;
  c.apiDiff = res.rows.filter((r) => r.vsApi === "LỆCH GIÁ").length;
  c.metaDiff = res.rows.filter((r) => r.vsMeta === "LỆCH GIÁ").length;
  c.small = res.rows.filter((r) => r.vsApi === "Lệch giá dưới 1k" || r.vsMeta === "Lệch giá dưới 1k").length;
  c.missing = res.rows.filter((r) => r.vsApi === "KHÔNG CÓ TRÊN FE").length;
  c.hidden = res.rows.filter((r) => r.vsApi === "WEB ẨN (đúng)").length;
  await page.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
  fs.writeFileSync(path.join(input.dir, "fe-rt-result.json"), JSON.stringify(res, null, 1));
  return res;
}

export function feRtVerdict(rt: FeRtResult | undefined): string {
  if (!rt) return "";
  if (rt.error) return `FE lỗi: ${rt.error}`;
  const c = rt.counts;
  const bad = c.apiDiff + c.metaDiff + c.missing;
  return `FE khứ hồi: ${c.combo} combo + ${c.split} cặp lẻ · ${bad || c.small ? `↔API lệch ${c.apiDiff} · ↔Meta lệch ${c.metaDiff} · <1k ${c.small} · không có trên FE ${c.missing}` : `khớp ${c.ok}`}${c.hidden ? ` · web ẩn Galileo VJ/JQ ${c.hidden} (đúng)` : ""}`;
}

const esc = (v: unknown) => String(v ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]!);

/** Section HTML cho fe-report.html (dùng chung style của metasearchFeCheck.writeFeReport). */
export function feRtSection(rt: FeRtResult, reportDir: string): string {
  const rel = (p?: string) => (p ? path.relative(reportDir, p).split(path.sep).join("/") : "");
  const cls = (st: RtStatus) => (st === "KHỚP" || st === "WEB ẨN (đúng)" ? "" : st === "Lệch giá dưới 1k" || st === "KHÔNG KIỂM" ? "WARN" : "FAIL");
  const cond = path.basename(rt.dir);
  const anchor = (file: string) => `fe-${cond}-${path.basename(file, ".png").replace(/[^w-]+/g, "_")}`;
  const figure = (file: string, caption: string, id = "") => `<figure${id ? ` id="${id}"` : ""}><figcaption>${esc(caption)}</figcaption><img src="${esc(rel(file))}" alt="${esc(caption)}" loading="lazy"></figure>`;

  // Ảnh từng card: mỗi card (combo / đi / về) 1 lần, kèm số hiệu + giá — bảng trỏ link tới đây.
  const gallery = new Map<string, string>();
  for (const r of rt.rows) {
    const [outKey, retKey] = r.itinerary.split(" + ");
    if (r.combo?.shot) gallery.set(r.combo.shot, `combo ${r.system}: ${outKey} ⇄ ${retKey} · card ${fmt(r.combo.gross)}`);
    if (r.out?.shot) gallery.set(r.out.shot, `chiều đi ${r.system}: ${outKey} · card ${fmt(r.out.gross)}`);
    if (r.ret?.shot) gallery.set(r.ret.shot, `chiều về ${r.system}: ${retKey} · card ${fmt(r.ret.gross)}`);
  }
  const link = (side: RtSide | undefined, label: string) => (side?.shot ? `<a href="#${anchor(side.shot)}">${label}</a>` : "");
  const inline = (r: FeRtRow) =>
    `<div class="shots">${r.source === "combo" ? (r.combo?.shot ? figure(r.combo.shot, "card combo (đi + về)") : "") : (r.out?.shot ? figure(r.out.shot, "card chiều đi") : "") + (r.ret?.shot ? figure(r.ret.shot, "card chiều về") : "")}</div>`;

  const rowHtml = (r: FeRtRow, withImages: boolean) => {
    const worst = [r.vsApi, r.vsMeta].map(cls).includes("FAIL") ? "FAIL" : [r.vsApi, r.vsMeta].map(cls).includes("WARN") ? "WARN" : "";
    const card = r.source === "combo" ? `combo <b>${fmt(r.combo?.gross)}</b>` : `đi <b>${fmt(r.out?.gross)}</b><br>về <b>${fmt(r.ret?.gross)}</b>`;
    const api = r.source === "combo" ? fmt(r.apiTotal) : `${fmt(r.apiTotal)}<br><span class="muted">đi ${fmt(r.apiLegs[0])} · về ${fmt(r.apiLegs[1])}</span>`;
    const links = [link(r.combo, "ảnh combo"), link(r.out, "ảnh đi"), link(r.ret, "ảnh về")].filter(Boolean).join(" · ");
    return `<tr class="${worst}"><td>${esc(r.itinerary.replace(" + ", " ⇄ "))}</td><td>${esc(r.system)}<br><span class="muted">${r.source}</span></td><td class="n">${api}</td><td class="n">${fmt(r.metaTotal)}</td><td class="n">${card}</td><td class="n">${fmt(r.feTotal)}${r.feMode === "khách" ? '<br><span class="muted">card giá / khách × khách</span>' : ""}</td><td class="${cls(r.vsApi)}">${r.vsApi}</td><td class="${cls(r.vsMeta)}">${r.vsMeta}</td><td>${esc(r.note)}${links ? `<br>${links}` : ""}${withImages ? inline(r) : ""}</td></tr>`;
  };
  const head = '<tr><th>Hành trình (đi ⇄ về)</th><th>System</th><th class="n">API (web) cả đoàn</th><th class="n">Meta (+voucher)</th><th class="n">Card</th><th class="n">FE cả đoàn</th><th>FE↔API</th><th>FE↔Meta</th><th>Ghi chú · ảnh</th></tr>';
  const isOk = (r: FeRtRow) => (r.vsApi === "KHỚP" && r.vsMeta === "KHỚP") || r.vsApi === "WEB ẨN (đúng)";
  const bad = rt.rows.filter((r) => !isOk(r));
  const ok = rt.rows.filter(isOk);
  const pages = [["page-outbound.png", "Trang kết quả — bước chọn CHIỀU ĐI (combo + chiều đi lẻ)"], ["page-return.png", "Trang kết quả — bước chọn CHIỀU VỀ (sau khi chọn 1 chiều đi lẻ)"], ["page-return-fail.png", "Không sang được bước chiều về"]]
    .filter(([file]) => fs.existsSync(path.join(rt.dir, file)))
    .map(([file, label]) => figure(path.join(rt.dir, file), label))
    .join("");

  return `<h3>FE khứ hồi ↔ API ↔ Meta <small class="muted">${rt.comboCards} card combo · ${rt.outCards} card đi lẻ · ${rt.retCards} card về lẻ · ${esc(rt.returnStep)}</small></h3>
${bad.length ? `<p><b class="FAIL">${bad.length} hành trình lệch / chưa kiểm được</b> (kèm ảnh card)</p><div class="wrap"><table>${head}${bad.map((r) => rowHtml(r, true)).join("")}</table></div>` : '<p class="PASS">Không có hành trình lệch</p>'}
${ok.length ? `<details><summary>${ok.length} hành trình khớp (combo ${ok.filter((r) => r.source === "combo").length} · cặp lẻ ${ok.filter((r) => r.source !== "combo").length}) — bấm để xem bảng, link "ảnh" nhảy tới ảnh card</summary><div class="wrap"><table>${head}${ok.map((r) => rowHtml(r, false)).join("")}</table></div></details>` : ""}
${pages ? `<h3>Ảnh toàn trang</h3><div class="shots">${pages}</div>` : ""}
${gallery.size ? `<h3>Ảnh từng card (${gallery.size})</h3><div class="shots">${[...gallery].map(([file, cap]) => figure(file, cap, anchor(file))).join("")}</div>` : ""}`;
}

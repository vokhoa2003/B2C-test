import { test, expect } from "@playwright/test";
import fs from "fs";
import path from "path";
import { loginWebApi } from "../helpers/webSearchClient";
import { MetasearchClient } from "../helpers/metasearchClient";
import { FARE_TYPE_BY_SOURCE, SPECIAL_SOURCES, SpecialInventoryAdmin, SpecialRule, SpecialSource } from "../helpers/specialInventoryAdmin";
import { openResultAndCapture, saveResponses } from "../fe-flight/lib/searchCapture";
import { readCards, loadAllCards, CARD_SELECTOR } from "../fe-flight/lib/resultReader";
import { FlightFareDrawer } from "../pages/flight/FlightFareDrawer";
import { buildCases, SpecialCase } from "./lib/cases";
import { loadSpecialFareConfig } from "./lib/config";
import { evaluateSearch } from "./lib/expectations";
import { checkOfferOnFe, findCards, FeOfferResult } from "./lib/feCheck";
import { compareMeta } from "./lib/metaCheck";
import { CaseResult, apiStatus, feStatus, metaStatus, summarize, writeReport } from "./lib/report";
import { Pax, sourceInactiveReason, toSaleClock } from "./lib/rules";

/**
 * Special Flight Inventory (ISSK / ISSV / ISCH) — doc traveleasy-cms src/modules/flight/docs/special-flight-inventory.md.
 * Mỗi lượt search (hãng + chặng + ngày + khách), gốc so sánh là SỐ HIỆU CHUYẾN:
 *   1. API ↔ DB: search TE web → dòng DB đã merge đúng điều kiện giá / giá bán / giờ bay chưa (lib/expectations.ts).
 *   2. Meta ↔ API: search metasearch cùng điều kiện → offer đặc biệt có cùng flightValue, cùng giá, không voucher.
 *   3. FE: trang kết quả web → card có chuyến, giá card / drawer đúng giá BE.
 * Điều kiện mặc định: special-fare.json (giới hạn SkyJoy, bật/tắt meta & FE). Chỉ ĐỌC DB (Super Admin).
 *
 * Chạy: yarn special-fare [--source SERIES,CHARTER,SKYJOY] [--route HAN-SGN] [--date …|--from … --to …] [--no-meta] [--no-fe]
 */

const env = process.env;
const CFG = loadSpecialFareConfig();
const trim = (u?: string) => (u ?? "").replace(/\/+$/, "");
const WEB_API_URL = trim(env.WEB_API_URL);
const WEB_URL = trim(env.FE_FLIGHT_WEB_URL || env.META_COMPARE_WEB_URL || "https://dev.triphubs.vn");
const ADMIN_API_URL = trim(env.SUPER_ADMIN_API_URL || env.WEB_API_URL);
const ADMIN_AUTH_URL = trim(env.SUPER_ADMIN_AUTH_URL || ADMIN_API_URL).replace(/\/auth\/login$/i, "");
const RUN_DIR = env.SPECIAL_FARE_RUN_DIR || path.join(__dirname, "..", "..", ".test-state", "special-fare", new Date().toISOString().replace(/[:.]/g, "-"));

const SOURCES = (env.SPECIAL_FARE_SOURCES?.split(",").map((s) => s.trim().toUpperCase()) as SpecialSource[]) || [...SPECIAL_SOURCES];
const TRIPS = (env.SPECIAL_FARE_TRIP === "ROUNDTRIP" ? ["RT"] : env.SPECIAL_FARE_TRIP === "BOTH" ? ["OW", "RT"] : ["OW"]) as ("OW" | "RT")[];
const PAX: Pax[] = env.SPECIAL_FARE_ADT ? [{ adt: Number(env.SPECIAL_FARE_ADT), chd: Number(env.SPECIAL_FARE_CHD || 0), inf: Number(env.SPECIAL_FARE_INF || 0) }] : CFG.paxVariants;
const META_ON = CFG.meta.enabled && env.SPECIAL_FARE_NO_META !== "1";
const FE_ON = CFG.fe.enabled && env.SPECIAL_FARE_NO_FE !== "1";
const FE_MAX = Number(env.SPECIAL_FARE_FE_MAX || CFG.fe.maxCases);
const sys = (s: unknown) => String(s ?? "").replace(/^_+/, "").toUpperCase();

test.describe.configure({ mode: "serial", retries: 0 });

function searchBody(c: SpecialCase, withAirline: boolean) {
  const leg = (from: string, to: string, date: string) => ({ startPoint: from, endPoint: to, departDate: date, ...(withAirline ? { airline: c.airline } : {}) });
  return {
    adt: c.pax.adt,
    chd: c.pax.chd,
    inf: c.pax.inf,
    itinerary: c.itinerary,
    currency: "VND",
    language: "VI",
    flightType: c.flightType,
    viewMode: "1",
    flights: [leg(c.origin, c.destination, c.departureDate), ...(c.itinerary === 1 && c.returnDate ? [leg(c.destination, c.origin, c.returnDate)] : [])],
  };
}

const resultUrl = (c: SpecialCase) =>
  `${WEB_URL}/vi/flights/result?${new URLSearchParams({
    adult: String(c.pax.adt),
    child: String(c.pax.chd),
    infant: String(c.pax.inf),
    itinerary: String(c.itinerary),
    ...(c.returnDate ? { dt1: c.returnDate } : {}),
    f1: c.origin,
    t1: c.destination,
    df1: c.departureDate,
    // Không gửi class=economy: FE uat lọc hết chuyến khi có tham số này.
    ...(env.SPECIAL_FARE_FE_CLASS ? { class: env.SPECIAL_FARE_FE_CLASS } : {}),
  })}`;

test("Special fare — API ↔ DB, Meta, FE", async ({ page, request }) => {
  test.setTimeout(3 * 60 * 60_000);
  fs.mkdirSync(RUN_DIR, { recursive: true });
  await page.setViewportSize({ width: 1440, height: 900 });

  // DB (Super Admin), search TE và meta phải cùng 1 môi trường — lẫn dev/prod thì so dòng DB này với search môi trường kia.
  const hosts = { "SUPER_ADMIN_API_URL (DB)": ADMIN_API_URL, "WEB_API_URL (search TE)": WEB_API_URL, ...(META_ON && env.META_API_URL ? { "META_API_URL (meta)": trim(env.META_API_URL) } : {}) };
  const origins = new Set(Object.values(hosts).map((u) => { try { return new URL(u).host; } catch { return u; } }));
  console.log(`Môi trường: ${Object.entries(hosts).map(([k, v]) => `${k} = ${v}`).join(" · ")} · FE = ${WEB_URL}`);
  if (origins.size > 1 && env.SPECIAL_FARE_ALLOW_MIXED_ENV !== "1") {
    throw new Error(`.env đang lẫn môi trường — ${Object.entries(hosts).map(([k, v]) => `${k}=${v}`).join(", ")}. Kiểm tra biến bị khai báo 2 lần (dotenv lấy giá trị SAU CÙNG). Cố ý thì đặt SPECIAL_FARE_ALLOW_MIXED_ENV=1.`);
  }

  const admin = new SpecialInventoryAdmin(request, ADMIN_API_URL, ADMIN_AUTH_URL, { clientId: env.SUPER_ADMIN_CLIENT_ID ?? "", email: env.SUPER_ADMIN_EMAIL ?? "", password: env.SUPER_ADMIN_PASSWORD ?? "" }, env.SUPER_ADMIN_TOKEN);
  const [rules, dbConfig] = await Promise.all([admin.listAll(), admin.getConfig()]);
  fs.writeFileSync(path.join(RUN_DIR, "db-rules.json"), JSON.stringify(rules, null, 1));
  fs.writeFileSync(path.join(RUN_DIR, "config.json"), JSON.stringify({ db: dbConfig, run: CFG }, null, 1));
  console.log(`DB: ${rules.length} dòng · config: ${JSON.stringify(dbConfig)} · giờ VN ${JSON.stringify(toSaleClock(new Date()))}`);

  const cases = buildCases(rules as SpecialRule[], {
    sources: SOURCES,
    paxVariants: PAX,
    maxCases: env.SPECIAL_FARE_DATE_FROM ? Math.max(CFG.maxCases, 500) : CFG.maxCases,
    skyjoy: CFG.skyjoy,
    route: env.SPECIAL_FARE_ROUTE,
    date: env.SPECIAL_FARE_DATE,
    dateFrom: env.SPECIAL_FARE_DATE_FROM,
    dateTo: env.SPECIAL_FARE_DATE_TO,
    airlines: env.SPECIAL_FARE_AIRLINES?.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean),
    flightType: env.SPECIAL_FARE_FLIGHT_TYPE,
    trips: TRIPS,
    returnDays: Number(env.SPECIAL_FARE_RETURN_DAYS || 3),
  });
  console.log(`${cases.length} lượt search (meta ${META_ON ? "bật" : "tắt"}, FE ${FE_ON ? `bật, tối đa ${FE_MAX}` : "tắt"}):\n${cases.map((c) => `  ${c.id} [${c.sources.join(",")}]${c.skyjoyOnly ? " (SkyJoy riêng)" : ""} ${c.ruleIds.length} dòng`).join("\n")}`);
  expect(cases.length, "không có dòng DB nào để kiểm (ngày bay đã qua hoặc bộ lọc quá hẹp)").toBeGreaterThan(0);
  if (env.SPECIAL_FARE_DRY_RUN) return;

  const webToken = env.WEB_API_TOKEN?.trim() || (await loginWebApi(request, WEB_API_URL, { clientId: env.WEB_API_CLIENT_ID ?? "", username: env.WEB_API_USERNAME ?? "", password: env.WEB_API_PASSWORD ?? "" }));
  const meta = META_ON && env.META_API_URL ? new MetasearchClient(request, trim(env.META_API_URL), { clientId: env.META_CLIENT_ID ?? "", username: env.META_USERNAME ?? "", password: env.META_PASSWORD ?? "" }) : null;
  const metaClientId = env.META_CLIENT_ID ?? "";
  const fePerSource: Record<string, number> = {};
  let feRuns = 0;

  const results: CaseResult[] = [];
  for (const c of cases) {
    await test.step(c.id, async () => {
      const caseDir = path.join(RUN_DIR, c.id.replace(/[^\w-]+/g, "_"));
      fs.mkdirSync(caseDir, { recursive: true });
      const evalInput = { rules: rules as SpecialRule[], config: dbConfig, pax: c.pax, system: c.airline, origin: c.origin, destination: c.destination, departureDate: c.departureDate, itinerary: c.itinerary, sources: SOURCES, seriesMarkupPerPax: CFG.series.markupPerPax, seriesMarkupStep: CFG.series.markupStep };
      const result: CaseResult = { case: c, api: { status: 0, ms: 0, fareDataCount: 0, rows: [] }, meta: { rows: [] }, fe: { offers: [] } };
      results.push(result);

      // 1. API TE ↔ DB.
      const body = searchBody(c, true);
      const t0 = Date.now();
      const post = () => request.post(`${WEB_API_URL}/flights/search/`, { data: body, headers: { Authorization: `Bearer ${webToken}`, "accept-language": "vi-VN" }, timeout: CFG.searchTimeoutMs }).catch((e: Error) => e);
      let res = await post();
      // BE dev hay trả 5xx thoáng qua → thử lại 1 lần sau 3 giây.
      if (res instanceof Error || res.status() >= 500) {
        console.log(`   API ${res instanceof Error ? res.message.split("\n")[0] : `HTTP ${res.status()}`} → thử lại`);
        await new Promise((r) => setTimeout(r, 3000));
        res = await post();
      }
      result.api.ms = Date.now() - t0;
      if (res instanceof Error) result.api.error = res.message.split("\n")[0];
      const json = res instanceof Error ? {} : await res.json().catch(() => ({}));
      fs.writeFileSync(path.join(caseDir, "api-search.json"), JSON.stringify({ body, response: json }));
      const fareData: any[] = Array.isArray(json?.fareData) ? json.fareData : [];
      result.api.fareDataCount = fareData.length;
      if (!(res instanceof Error)) {
        result.api.status = res.status();
        if (!res.ok()) result.api.error = `HTTP ${res.status()}: ${json?.message ?? "lỗi search"}`;
      }
      const be = evaluateSearch({ ...evalInput, fareData, clientId: CFG.clientId, now: new Date() });
      if (!result.api.error) result.api.rows = be.rows;
      const n = (s: string) => be.rows.filter((r) => r.status === s).length;
      console.log(`${c.id}: API ${fareData.length} fareData · ${be.offers.length} offer đặc biệt · ${be.rows.length} chuyến: FAIL ${n("FAIL")} WARN ${n("WARN")} (${result.api.ms} ms)`);
      const vnd = (v: number | null) => (v === null ? "—" : Math.round(v).toLocaleString("vi-VN"));
      for (const r of be.rows.filter((r) => r.status === "FAIL" || r.status === "WARN"))
        console.log(`   ${r.mismatch ? "LỆCH TT" : r.status} ${r.fareType} ${r.flightNumber}: ${r.note}${r.vendor ? ` · API rẻ nhất ${vnd(r.vendor.total)} (${r.vendor.cabin}) vs kho+discount ${vnd(r.reference)}` : ""}${r.spread?.gap != null ? ` · API − giá bán ${vnd(r.spread.gap)}` : ""}${r.spread?.suggestedMarkup !== undefined && r.spread?.baseUnitPrice != null ? ` · đề xuất markup ${r.spread.suggestedMarkup == null ? "không có (giá gốc + discount ≥ API)" : vnd(r.spread.suggestedMarkup) + "/khách"}` : ""}${r.spread?.baseUnitPrice != null ? ` · giá gốc ${vnd(r.spread.baseUnitPrice)}/khách + markup ${vnd(r.spread.markupPerPax ?? 0)} · markup tối đa còn thoả ${vnd(r.spread.maxMarkupPerPax ?? null)}/khách` : ""}`);
      // Khoảng lệch giá của mọi chuyến có giá API (SKYJOY: dư địa + giá kho tối đa; SERIES: API − giá bán).
      for (const r of be.rows.filter((r) => r.spread && r.status !== "FAIL" && r.status !== "WARN"))
        console.log(
          r.fareType === "ISSK"
            ? `   · ISSK ${r.flightNumber}: API ${vnd(r.vendor!.total)} − kho+disc ${vnd(r.reference)} = ${(r.spread!.margin ?? 0) > 0 ? `dư ${vnd(r.spread!.margin)} → giá kho còn nâng được tới ${vnd(r.spread!.maxUnitPrice)}/khách` : `thiếu ${vnd(-(r.spread!.margin ?? 0))} → cần hạ giá kho ≤ ${vnd(r.spread!.maxUnitPrice)}/khách`} · bán thực ${vnd(r.spread!.sellingTotal)}${r.offer ? "" : " (không có ISSK)"}`
            : `   · ${r.fareType} ${r.flightNumber}: API ${vnd(r.vendor!.total)} − giá bán ${vnd(r.spread!.sellingTotal)} = ${vnd(r.spread!.gap)} · giá gốc ${vnd(r.spread!.baseUnitPrice ?? null)}/khách + markup ${vnd(r.spread!.markupPerPax ?? 0)} · markup tối đa còn thoả ${vnd(r.spread!.maxMarkupPerPax ?? null)}/khách · đề xuất markup ${r.spread!.suggestedMarkup == null ? "không có" : vnd(r.spread!.suggestedMarkup) + "/khách"}`
        );

      // 2. Meta ↔ API (cùng điều kiện, client meta).
      if (!meta) result.meta.skipped = META_ON ? "thiếu META_API_URL trong .env" : "tắt (--no-meta / special-fare.json)";
      else if (result.api.error) result.meta.skipped = "API TE lỗi";
      else if (c.itinerary === 1) result.meta.skipped = "khứ hồi — đã kiểm ở API (không có offer đặc biệt)";
      else {
        const metaSearch = () => meta.search(searchBody(c, false) as any, CFG.searchTimeoutMs).catch((e: Error) => e);
        let m = await metaSearch();
        // Meta hay trả 5xx thoáng qua (502/504) → thử lại 1 lần sau 3 giây, như bước API.
        if (m instanceof Error || m.status >= 500) {
          console.log(`   meta ${m instanceof Error ? m.message.split(/\r?\n/)[0] : `HTTP ${m.status}`} → thử lại`);
          await new Promise((r) => setTimeout(r, 3000));
          m = await metaSearch();
        }
        if (m instanceof Error) result.meta.error = m.message.split("\n")[0];
        else {
          result.meta.status = m.status;
          result.meta.ms = m.ms;
          fs.writeFileSync(path.join(caseDir, "meta-search.json"), JSON.stringify(m.data));
          if (m.status < 200 || m.status >= 300) result.meta.error = `HTTP ${m.status}: ${m.data?.message ?? m.data?.errorCode ?? "lỗi metasearch"}`;
          else {
            const inactive = Object.fromEntries(SPECIAL_SOURCES.map((s) => [s, sourceInactiveReason(dbConfig, s, metaClientId, new Date())]));
            result.meta.rows = compareMeta(be.rows, m.data.fareData ?? [], c.airline, inactive, SOURCES.map((s) => FARE_TYPE_BY_SOURCE[s]));
            const bad = result.meta.rows.filter((r) => r.status === "FAIL" || r.status === "WARN");
            console.log(`   meta: ${(m.data.fareData ?? []).length} item · ${result.meta.rows.length} chuyến đặc biệt${bad.length ? ` · ${bad.map((b) => `${b.status} ${b.flightNumber}: ${b.note}`).join(" | ")}` : " · khớp"}`);
          }
        }
      }

      // 3. FE: chỉ lượt có offer đặc biệt (hoặc khứ hồi), tối đa FE_MAX lượt, perSource lượt / loại vé.
      const types = [...new Set(be.offers.map((o) => o.source))];
      const filtered = !!(env.SPECIAL_FARE_ROUTE || env.SPECIAL_FARE_DATE || env.SPECIAL_FARE_DATE_FROM);
      const feSkip = !FE_ON
        ? "tắt (--no-fe / special-fare.json)"
        : result.api.error
          ? "API TE lỗi"
          : feRuns >= FE_MAX
            ? `đã đủ ${FE_MAX} lượt FE (special-fare.json → fe.maxCases)`
            : c.itinerary === 0 && !be.offers.length
              ? "API không có offer đặc biệt để kiểm hiển thị"
              : !filtered && c.itinerary === 0 && types.every((t) => (fePerSource[t] ?? 0) >= CFG.fe.perSource)
                ? `đã đủ ${CFG.fe.perSource} lượt FE cho ${types.join(", ")} (fe.perSource)`
                : null;
      if (feSkip) {
        result.fe.skipped = feSkip;
        return;
      }
      feRuns++;
      for (const t of types) fePerSource[t] = (fePerSource[t] ?? 0) + 1;
      await runFe(c, caseDir, result, evalInput);
      await page.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
    });
  }

  const report = writeReport(RUN_DIR, { results, dbConfig, rulesCount: rules.length, command: env.SPECIAL_FARE_COMMAND });
  const s = summarize(results);
  console.log(`\nAPI ↔ DB: FAIL ${s.api.FAIL} · WARN ${s.api.WARN}   Meta: FAIL ${s.meta.FAIL} · WARN ${s.meta.WARN}   FE: FAIL ${s.fe.FAIL} · WARN ${s.fe.WARN}`);
  console.log(`Báo cáo: ${report}`);
  const failed = results.filter((r) => apiStatus(r) === "FAIL" || metaStatus(r) === "FAIL" || feStatus(r) === "FAIL").map((r) => r.case.id);
  expect.soft(failed, "lượt có FAIL — xem report.html").toEqual([]);

  /** FE: mở trang kết quả, đánh giá lại trên response CHÍNH trang nhận, rồi đối chiếu card + drawer. */
  async function runFe(c: SpecialCase, caseDir: string, result: CaseResult, evalInput: Omit<Parameters<typeof evaluateSearch>[0], "fareData" | "clientId" | "now">) {
    const url = resultUrl(c);
    result.fe.url = url;
    const cap = await openResultAndCapture(page, url, { timeout: 240_000 });
    saveResponses(path.join(caseDir, "fe"), cap.responses);
    const res = cap.responses.find((r) => sys(r.system) === sys(c.airline));
    if (!res || res.status < 200 || res.status >= 300) {
      result.fe.error = cap.error || `FE không search system ${c.airline} (HTTP ${res?.status ?? "—"})`;
      return;
    }
    const fareData = res.response?.fareData ?? [];
    const be = evaluateSearch({ ...evalInput, fareData, clientId: CFG.clientId, now: new Date() });
    await loadAllCards(page);
    const cards = await readCards(page);
    result.fe.cards = cards.length;
    fs.writeFileSync(path.join(caseDir, "fe-cards.json"), JSON.stringify(cards, null, 1));
    await page.screenshot({ path: path.join(caseDir, "fe-page.png") }).catch(() => {});

    if (c.itinerary === 1) {
      const text = (await page.locator(".flights__list--results").innerText().catch(() => "")) ?? "";
      const shown = ["Ưu đãi độc quyền", "Voucher giảm giá đặc biệt"].filter((s) => text.includes(s));
      const problems = [
        be.offers.length ? `response khứ hồi có ${be.offers.length} offer đặc biệt` : "",
        shown.length ? `FE khứ hồi hiện "${shown.join('", "')}"` : "",
        !cards.length && fareData.length ? `FE khứ hồi 0 card dù API trả ${fareData.length} fareData` : "",
      ].filter(Boolean);
      if (problems.length) result.fe.error = problems.join(" · ");
      console.log(`   FE khứ hồi: ${cards.length} card · ${problems.join(" · ") || "không có hạng đặc biệt (đúng)"}`);
      return;
    }
    if (!cards.length && fareData.length) {
      const empty = await page.getByText("Không tìm thấy chuyến bay").isVisible().catch(() => false);
      result.fe.error = `FE không hiển thị chuyến nào${empty ? ' ("Không tìm thấy chuyến bay phù hợp")' : ""} dù API trả ${fareData.length} fareData (${be.offers.length} offer đặc biệt)`;
      console.log(`   FE: ${result.fe.error}`);
      return;
    }
    const seats = c.pax.adt + c.pax.chd;
    const offers: FeOfferResult[] = [];
    for (const offer of be.offers) {
      const card = findCards(cards, offer)[0];
      let drawer;
      let cardText = "";
      let shot: string | undefined;
      if (card) {
        const el = page.locator(CARD_SELECTOR).nth(card.index);
        await el.scrollIntoViewIfNeeded().catch(() => {});
        cardText = (await el.innerText().catch(() => "")) ?? "";
        shot = path.join(caseDir, `fe-${offer.fareType}-${offer.flightKey.replace(/[^\w-]+/g, "_")}.png`);
        await el.screenshot({ path: shot }).catch(() => (shot = undefined));
        try {
          // Bấm nút "Chọn" BÊN TRONG card (nth toàn trang lệch khi card SkyJoy có khung banner), rồi xác nhận drawer đúng chuyến.
          const want = String(offer.flight.segments?.[0]?.flightNumber ?? "");
          const flightNo = page.locator(".flights__review-leg-flightno").first();
          // Drawer lần trước phải đóng hẳn (hiệu ứng đóng còn để DOM cũ → đọc nhầm chuyến trước).
          await flightNo.waitFor({ state: "hidden", timeout: 10_000 }).catch(() => {});
          await el.locator(".flights__list--item-choose-btn").first().click({ force: true, timeout: 30_000 });
          const d = new FlightFareDrawer(page);
          await d.waitForOpen();
          // Đợi drawer render đúng số hiệu chuyến vừa bấm (tối đa 10s).
          await expect(flightNo).toContainText(want, { timeout: 10_000 }).catch(() => {});
          const leg = (await d.readLegs())[0];
          if (leg && want && !leg.flightNumber.replace(/\s+/g, "").includes(want)) {
            console.log(`   drawer mở nhầm chuyến ${leg.flightNumber} (cần ${want}) — bỏ đọc drawer`);
          } else drawer = leg?.fares;
          if (shot) await page.screenshot({ path: shot.replace(/\.png$/, "-drawer.png") }).catch(() => {});
          await d.closeWithoutBooking();
        } catch (e) {
          console.log(`   không mở được drawer ${offer.flightKey}: ${(e as Error).message.split("\n")[0]}`);
          await page.keyboard.press("Escape").catch(() => {});
        }
      }
      const r = checkOfferOnFe(offer, seats, card, drawer, cardText);
      r.screenshot = shot && path.relative(RUN_DIR, shot);
      offers.push(r);
      const bad = r.checks.filter((x) => x.status === "FAIL");
      console.log(`   FE ${offer.fareType} ${offer.flightKey}: cần ${Math.round(r.expectedPerPax)}/khách · card ${card?.priceMain ?? "—"} · ${bad.length ? bad.map((b) => b.item).join("; ") : "OK"}`);
    }
    result.fe.offers = offers;
  }
});

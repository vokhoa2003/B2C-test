import { test, expect } from "@playwright/test";
import fs from "fs";
import path from "path";
import { openResultAndCapture, saveResponses } from "../fe-flight/lib/searchCapture";
import { readCards, loadAllCards, CARD_SELECTOR } from "../fe-flight/lib/resultReader";
import { FlightResultsPage } from "../pages/flight/FlightResultsPage";
import { SPECIAL_SOURCES, SpecialInventoryAdmin, SpecialSource } from "../helpers/specialInventoryAdmin";
import { buildCases, SpecialCase } from "./lib/cases";
import { evaluateSearch } from "./lib/expectations";
import { checkOfferOnFe, findCards, FeOfferResult } from "./lib/feCheck";
import { writeFeReport, FeCaseResult } from "./lib/feReport";

/**
 * Special Flight Inventory — FE hiển thị có khớp data BE không.
 *   1. Super Admin đọc dòng DB + config → sinh case (như special-fare-api) — mặc định 2 case / source.
 *   2. Mở trang kết quả web, bắt response `/flights/search/` mà CHÍNH trang nhận.
 *   3. Offer đặc biệt trong response (đã merge từ DB) → card + drawer hạng vé hiển thị đúng giá BE chưa.
 *
 * Chạy: SPECIAL_FARE_SPEC=tests/special-fare/special-fare-fe.spec.ts yarn special-fare [--source …] [--route …] [--date …]
 *   hoặc  yarn special-fare:fe …
 */

const env = process.env;
const trim = (u?: string) => (u ?? "").replace(/\/+$/, "");
const WEB_URL = trim(env.FE_FLIGHT_WEB_URL || env.META_COMPARE_WEB_URL || "https://dev.triphubs.vn");
const ADMIN_API_URL = trim(env.SUPER_ADMIN_API_URL || env.WEB_API_URL);
const ADMIN_AUTH_URL = trim(env.SUPER_ADMIN_AUTH_URL || ADMIN_API_URL).replace(/\/auth\/login$/i, "");
const RUN_DIR = env.SPECIAL_FARE_RUN_DIR || path.join(__dirname, "..", "..", ".test-state", "special-fare", `fe-${new Date().toISOString().replace(/[:.]/g, "-")}`);
const TRIPS = (env.SPECIAL_FARE_TRIP === "ROUNDTRIP" ? ["RT"] : env.SPECIAL_FARE_TRIP === "BOTH" ? ["OW", "RT"] : ["OW"]) as ("OW" | "RT")[];
const SOURCES = (env.SPECIAL_FARE_SOURCES?.split(",").map((s) => s.trim().toUpperCase()) as SpecialSource[]) || [...SPECIAL_SOURCES];
const PER_SOURCE = Number(env.SPECIAL_FARE_FE_PER_SOURCE || 2);
const CLIENT_ID = "TE";

test.describe.configure({ mode: "serial", retries: 0 });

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
    // Không gửi class=economy: bản FE uat 5af03bf9 lọc hết chuyến khi có tham số này (0 card dù API có data).
    ...(env.SPECIAL_FARE_FE_CLASS ? { class: env.SPECIAL_FARE_FE_CLASS } : {}),
  })}`;

/** Mặc định PER_SOURCE case / source; SERIES lấy ngày xa trước (ARS dev hay có chuyến hơn), có lọc --route/--date thì lấy hết. */
function pickCases(all: SpecialCase[]): SpecialCase[] {
  // Đã lọc chặng / ngày → lấy hết, tối đa SPECIAL_FARE_FE_MAX (mặc định 10; mỗi case ~3–4 phút).
  if (env.SPECIAL_FARE_ROUTE || env.SPECIAL_FARE_DATE || env.SPECIAL_FARE_DATE_FROM) {
    const max = Number(env.SPECIAL_FARE_FE_MAX || 10);
    if (all.length > max) console.log(`Có ${all.length} case, chỉ chạy ${max} case đầu (tăng bằng SPECIAL_FARE_FE_MAX)`);
    return all.slice(0, max);
  }
  const picked: SpecialCase[] = [];
  for (const source of SOURCES) {
    // ISSK đã có trong case SERIES HAN-SGN (dòng SKYJOY không giới hạn ngày) — case SKYJOY riêng chỉ khi --source SKYJOY.
    if (source === "SKYJOY" && !env.SPECIAL_FARE_SOURCES) continue;
    const list = all.filter((c) => c.sources.includes(source) && !picked.includes(c));
    if (source === "SERIES") list.reverse();
    picked.push(...list.slice(0, PER_SOURCE));
  }
  return picked;
}

test("Special fare — FE hiển thị khớp data BE", async ({ page, request }) => {
  test.setTimeout(60 * 60_000);
  fs.mkdirSync(RUN_DIR, { recursive: true });
  await page.setViewportSize({ width: 1440, height: 900 });

  const admin = new SpecialInventoryAdmin(request, ADMIN_API_URL, ADMIN_AUTH_URL, { clientId: env.SUPER_ADMIN_CLIENT_ID ?? "", email: env.SUPER_ADMIN_EMAIL ?? "", password: env.SUPER_ADMIN_PASSWORD ?? "" }, env.SUPER_ADMIN_TOKEN);
  const [rules, config] = await Promise.all([admin.listAll(), admin.getConfig()]);
  const pax = env.SPECIAL_FARE_ADT ? [{ adt: Number(env.SPECIAL_FARE_ADT), chd: Number(env.SPECIAL_FARE_CHD || 0), inf: Number(env.SPECIAL_FARE_INF || 0) }] : [{ adt: 1, chd: 0, inf: 0 }];
  const cases = pickCases(buildCases(rules, { sources: SOURCES, paxVariants: pax, skyjoyMaxCases: 5, skyjoyMinDays: 7, maxCases: 200, route: env.SPECIAL_FARE_ROUTE, date: env.SPECIAL_FARE_DATE, dateFrom: env.SPECIAL_FARE_DATE_FROM, dateTo: env.SPECIAL_FARE_DATE_TO, trips: TRIPS, returnDays: Number(env.SPECIAL_FARE_RETURN_DAYS || 3), airlines: env.SPECIAL_FARE_AIRLINES?.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean), flightType: env.SPECIAL_FARE_FLIGHT_TYPE }));
  console.log(`${cases.length} case FE:\n${cases.map((c) => `  ${c.id} [${c.sources.join(",")}]`).join("\n")}`);
  expect(cases.length).toBeGreaterThan(0);
  if (env.SPECIAL_FARE_DRY_RUN) return;

  const results: FeCaseResult[] = [];
  for (const c of cases) {
    await test.step(c.id, async () => {
      const caseDir = path.join(RUN_DIR, c.id.replace(/[^\w-]+/g, "_"));
      const url = resultUrl(c);
      const cap = await openResultAndCapture(page, url, { timeout: 240_000 });
      saveResponses(caseDir, cap.responses);
      const res = cap.responses.find((r) => r.system.replace(/^_+/, "").toUpperCase() === c.airline.toUpperCase());
      if (!res || res.status < 200 || res.status >= 300) {
        results.push({ case: c, url, error: cap.error || `FE không search system ${c.airline} (HTTP ${res?.status ?? "—"})`, offers: [], beChecks: [] });
        await page.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
        return;
      }
      const fareData = res.response?.fareData ?? [];
      const be = evaluateSearch({ fareData, rules, config, clientId: CLIENT_ID, now: new Date(), pax: c.pax, system: c.airline, origin: c.origin, destination: c.destination, departureDate: c.departureDate, itinerary: c.itinerary });

      // Khứ hồi: special fare chỉ áp một chiều (doc §1) → response và trang không được có hạng / banner đặc biệt.
      if (c.itinerary === 1) {
        await loadAllCards(page);
        const cards = await readCards(page);
        await page.screenshot({ path: path.join(caseDir, "page.png") }).catch(() => {});
        const text = (await page.locator(".flights__list--results").innerText().catch(() => "")) ?? "";
        const shown = ["Ưu đãi độc quyền", "Voucher giảm giá đặc biệt"].filter((s) => text.includes(s));
        const problems = [
          be.offers.length ? `BE trả ${be.offers.length} offer đặc biệt cho search khứ hồi (${[...new Set(be.offers.map((o) => o.fareType))].join(", ")})` : "",
          shown.length ? `FE khứ hồi hiện "${shown.join('", "')}"` : "",
          !cards.length && fareData.length ? `FE khứ hồi 0 card dù API trả ${fareData.length} fareData` : "",
        ].filter(Boolean);
        results.push({ case: c, url, error: problems.join(" · ") || undefined, offers: [], beChecks: be.checks });
        console.log(`  ${c.id}: khứ hồi · ${cards.length} card · ${problems.length ? problems.join(" · ") : "không có offer đặc biệt (đúng)"}`);
        await page.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
        return;
      }

      await loadAllCards(page);
      const cards = await readCards(page);
      fs.writeFileSync(path.join(caseDir, "cards.json"), JSON.stringify(cards, null, 1));
      await page.screenshot({ path: path.join(caseDir, "page.png") }).catch(() => {});
      const apiFares = cap.responses.reduce((t, r) => t + (r.response?.fareData?.length ?? 0), 0);
      if (!cards.length && apiFares > 0) {
        const empty = await page.getByText("Không tìm thấy chuyến bay").isVisible().catch(() => false);
        results.push({ case: c, url, error: `FE không hiển thị chuyến nào${empty ? ' ("Không tìm thấy chuyến bay phù hợp")' : ""} dù API trả ${apiFares} fareData (${be.offers.length} offer đặc biệt) — lỗi chung trang kết quả, không kiểm được hiển thị`, offers: [], beChecks: be.checks });
        console.log(`  ${c.id}: FE 0 card / API ${apiFares} fareData — bỏ qua kiểm hiển thị`);
        await page.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
        return;
      }
      const seats = c.pax.adt + c.pax.chd;
      const offers: FeOfferResult[] = [];
      const resultsPage = new FlightResultsPage(page);
      for (const offer of be.offers) {
        const card = findCards(cards, offer)[0];
        let drawer;
        let cardText = "";
        let shot: string | undefined;
        if (card) {
          const el = page.locator(CARD_SELECTOR).nth(card.index);
          await el.scrollIntoViewIfNeeded().catch(() => {});
          cardText = (await el.innerText().catch(() => "")) ?? "";
          shot = path.join(caseDir, `${offer.fareType}-${offer.flightKey.replace(/[^\w-]+/g, "_")}.png`);
          await el.screenshot({ path: shot }).catch(() => (shot = undefined));
          try {
            const d = await resultsPage.openFareDrawerForFlight(card.index);
            drawer = (await d.readLegs())[0]?.fares;
            await page.screenshot({ path: shot.replace(/\.png$/, "-drawer.png") }).catch(() => {});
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
        console.log(`  ${offer.fareType} ${offer.flightKey}: BE ${r.beTotal} + fees ${r.fees}${r.excludeFees ? " (excludeFees)" : ""} → cần ${Math.round(r.expectedPerPax)}/khách · card ${card?.priceMain ?? "—"} · ${bad.length ? bad.map((b) => b.item).join("; ") : "OK"}`);
      }
      results.push({ case: c, url, offers, beChecks: be.checks });
      await page.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
    });
  }

  const report = writeFeReport(RUN_DIR, results);
  console.log(`\nBáo cáo FE: ${report}`);
  const failed = results.filter((r) => r.error || r.offers.some((o) => o.checks.some((x) => x.status === "FAIL")));
  expect.soft(failed.map((r) => r.case.id), "case FE hiển thị lệch BE — xem báo cáo").toEqual([]);
});

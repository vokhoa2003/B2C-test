import { test, expect, Page } from "@playwright/test";
import fs from "fs";
import path from "path";
import { loadTestData } from "../helpers/testDataLoader";
import { BookingFlowData, applyEnvOverrides, buildPassengers, pickRoute } from "../helpers/bookingFlow";
import { PortalOrderClient } from "../helpers/portalOrderClient";
import { DEFAULT_ABROAD_PASSENGER_NAMES, DEFAULT_FOREIGN_NATIONALITIES, DEFAULT_PASSENGER_NAMES, RouteAirport, daysFromNowToDate } from "../helpers/randomPassenger";
import { FlightSearchWidget } from "../pages/flight/FlightSearchWidget";
import { FlightResultsPage } from "../pages/flight/FlightResultsPage";
import { PassengerFormPage } from "../pages/flight/PassengerFormPage";
import { ONEPAY_TEST_CARD, ONEPAY_TEST_OTP } from "../pages/flight/OnePayGateway";

/**
 * NHẬP SAI ngày hết hạn hộ chiếu — khứ hồi quốc tế, khách 1 nhập hạn hộ chiếu sai, còn lại hợp lệ → web phải CHẶN.
 * Luật FE uat (src/components/booking/flight/index.tsx · passportExpiryValidityIsSatisfied): hạn hộ chiếu ≥ ngày đi
 * chiều đi + 6 tháng, sai thì báo "Ngày hết hạn tối thiểu là {ngày}". BE / hãng còn có "Hộ chiếu đã hết hạn…".
 *
 *   E1  hạn < ngày đi (hết hạn trước chuyến)                    → chặn
 *   E2  hạn = ngày đi                                          → chặn
 *   E3  hạn = ngày đến / quá cảnh (ngày đi + 1)                → chặn
 *   E4  hạn = ngày về − 1 (hết hạn giữa chuyến, khứ hồi ngắn)  → chặn
 *   E5  khứ hồi DÀI (về sau ngày đi > 6 tháng): hạn ≥ ngày đi + 6 tháng nhưng < ngày về → PHẢI chặn
 *       (FE chỉ xét ngày đi chiều đi → nghi lọt; tạo được đơn thì FAIL)
 *
 * Kết quả mỗi kịch bản: CHẶN Ở FORM (đọc lỗi) / BE TỪ CHỐI / TẠO ĐƯỢC ĐƠN (đọc portal xem đơn lưu hạn hộ chiếu gì).
 * Chỉ tạo đơn khi web không chặn (lỗ hổng) — đơn chưa thanh toán.
 * Report: .test-state/booking-reconcile/<thời điểm>-passport/report.html. Chạy: yarn booking:passport [--scenario E1,E5] [--headed]
 */

type SpecData = BookingFlowData & { scenarios: string[]; longReturnDays: number };
const DATA = applyEnvOverrides(
  loadTestData<SpecData>(__filename, {
    scenarios: ["E1", "E2", "E3", "E4", "E5"],
    longReturnDays: 200,
    maxSoldOutRetries: 2,
    routes: [
      { code: "SGN", searchText: "Tân Sơn Nhất", isDomestic: true },
      { code: "TPE", searchText: "Đài Bắc", isDomestic: false },
    ],
    route: "SGN-TPE",
    domesticMinDays: 20,
    internationalMinDays: 40,
    paxCounts: { adults: 1, children: 0, infants: 0 },
    maxRandomAdults: 1,
    passengerNames: DEFAULT_PASSENGER_NAMES,
    abroadPassengerNames: DEFAULT_ABROAD_PASSENGER_NAMES,
    foreignNationalities: DEFAULT_FOREIGN_NATIONALITIES,
    contact: { fullName: "VO PHAM DANG KHOA", phone: "935912495", emails: ["vophamdangkhoa.010103@gmail.com"] },
    services: { baggage: "none", seat: "none", checkin: false },
    onePayTestCard: ONEPAY_TEST_CARD,
    onePayTestOtp: ONEPAY_TEST_OTP,
  })
);

const env = process.env;
const SCENARIOS = (env.BOOKING_SCENARIOS?.split(",") ?? DATA.scenarios).map((s) => s.trim().toUpperCase());
const RUN_DIR = env.BOOKING_RECONCILE_RUN_DIR || path.join(__dirname, "..", "..", ".test-state", "booking-reconcile", `${new Date().toISOString().replace(/[:.]/g, "-")}-passport`);
const WEB_URL = (env.BOOKING_WEB_URL || env.META_COMPARE_WEB_URL || env.BASE_URL || "").replace(/\/+$/, "");
test.use({ baseURL: WEB_URL, viewport: { width: 1440, height: 900 } });
test.describe.configure({ retries: 0 });

const DESCRIPTIONS: Record<string, string> = {
  E1: "hạn hộ chiếu < ngày đi (hết hạn trước chuyến)",
  E2: "hạn hộ chiếu = ngày đi",
  E3: "hạn hộ chiếu = ngày đến / quá cảnh (ngày đi + 1)",
  E4: "hạn hộ chiếu = ngày về − 1 (hết hạn giữa chuyến)",
  E5: "khứ hồi dài: hạn ≥ ngày đi + 6 tháng nhưng < ngày về",
};

type Outcome = "CHẶN Ở FORM" | "BE TỪ CHỐI" | "TẠO ĐƯỢC ĐƠN" | "KHÔNG KIỂM ĐƯỢC";
type Row = { id: string; desc: string; route: string; departure: string; returnDate: string; expiry: string; minRule: string; outcome: Outcome; status: "PASS" | "FAIL" | "WARN"; messages: string[]; orderCode?: string; portalExpiry?: string; shots: string[] };

const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const parts = (d: Date) => ({ day: String(d.getDate()).padStart(2, "0"), month: String(d.getMonth() + 1).padStart(2, "0"), year: String(d.getFullYear()) });

/** Ngày đi / về / hạn hộ chiếu của kịch bản. */
function plan(id: string, depOffset: number) {
  const dep = daysFromNowToDate(depOffset);
  const ret = id === "E5" ? addDays(dep, DATA.longReturnDays) : addDays(dep, 4);
  const sixMonths = new Date(dep.getFullYear(), dep.getMonth() + 6, dep.getDate());
  const expiry = { E1: addDays(dep, -10), E2: dep, E3: addDays(dep, 1), E4: addDays(ret, -1), E5: addDays(ret, -1) }[id] ?? dep;
  return { dep, ret, expiry, sixMonths, retOffset: depOffset + Math.round((ret.getTime() - dep.getTime()) / 86_400_000) };
}

async function runScenario(page: Page, id: string, portal: PortalOrderClient): Promise<Row> {
  const route = pickRoute(DATA) as { from: RouteAirport; to: RouteAirport; isInternational: boolean };
  const shotDir = path.join(RUN_DIR, id);
  fs.mkdirSync(shotDir, { recursive: true });
  const shots: string[] = [];
  const shot = async (name: string, full = false) => {
    const file = path.join(shotDir, `${String(shots.length + 1).padStart(2, "0")}-${name}.png`);
    if (await page.screenshot({ path: file, fullPage: full }).then(() => true, () => false)) shots.push(file);
  };
  let last: Row | null = null;
  for (let attempt = 0; attempt < DATA.maxSoldOutRetries; attempt++) {
    const depOffset = DATA.internationalMinDays + attempt * 7 + Math.floor(Math.random() * 7);
    const p = plan(id, depOffset);
    const row: Row = { id, desc: DESCRIPTIONS[id], route: `${route.from.code}⇄${route.to.code}`, departure: ymd(p.dep), returnDate: ymd(p.ret), expiry: ymd(p.expiry), minRule: ymd(p.sixMonths), outcome: "KHÔNG KIỂM ĐƯỢC", status: "WARN", messages: [], shots };
    console.log(`  [${id}] ${row.route} đi ${row.departure} về ${row.returnDate} · hạn hộ chiếu khách 1 = ${row.expiry} (FE yêu cầu ≥ ${row.minRule})`);

    const search = new FlightSearchWidget(page);
    await search.goto();
    await search.selectFromAirport(route.from.searchText);
    await search.selectToAirport(route.to.searchText);
    await search.enableRoundTrip();
    await search.selectDepartureDay(p.dep);
    await search.selectReturnDay(daysFromNowToDate(p.retOffset));
    await search.submit();
    const results = new FlightResultsPage(page);
    await results.waitForSearchDone();
    if ((await results.collectSearchTrackingData()).flightCount === 0) {
      row.messages = ["search không có chuyến"];
      last = row;
      continue;
    }
    await results.chooseRoundTripFlightsAndContinue(0, 0);
    const form = new PassengerFormPage(page);
    await form.waitForLoaded();
    const passengers = buildPassengers(DATA.paxCounts!, false, DATA);
    passengers[0].input.documentExpiry = parts(p.expiry);
    for (let i = 0; i < passengers.length; i++) await form.fillPassenger(passengers[i].input, false, i, passengers[i].type);
    await form.fillContact({ fullName: DATA.contact.fullName, phone: DATA.contact.phone, email: DATA.contact.emails[0] });

    const res = await form.submitBookingDetailed();
    row.messages = res.messages;
    await page.locator(".te-form-item-explain-error").first().scrollIntoViewIfNeeded().catch(() => {});
    await shot(`ket-qua-${res.outcome}`);
    if (res.outcome === "blocked") {
      row.outcome = "CHẶN Ở FORM";
      row.status = res.messages.some((m) => /hết hạn|tối thiểu|expir/i.test(m)) ? "PASS" : "WARN";
      if (row.status === "WARN") row.messages.push("bị chặn nhưng lỗi không nói về hạn hộ chiếu");
    } else if (res.outcome === "rejected") {
      row.outcome = "BE TỪ CHỐI";
      row.status = "PASS";
    } else if (res.outcome === "ok") {
      row.outcome = "TẠO ĐƯỢC ĐƠN";
      row.status = "FAIL";
      row.orderCode = form.getOrderCodeFromUrl() ?? undefined;
      if (row.orderCode) {
        const { order } = await portal.waitFor(row.orderCode, () => true, 30_000);
        const doc = order?.legs[0]?.passengers[0]?.documentInfo?.[0];
        row.portalExpiry = doc ? `${doc.documentType ?? ""} ${doc.documentCode ?? ""} hạn ${doc.documentExpiry ?? "—"}` : "—";
      }
    } else {
      row.messages.push(res.outcome === "sold_out" ? "hết chỗ — đổi ngày thử lại" : "không rõ kết quả");
      last = row;
      continue;
    }
    return row;
  }
  return last!;
}

function writeReport(rows: Row[]) {
  const esc = (v: unknown) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  const rel = (f: string) => path.relative(RUN_DIR, f).split(path.sep).join("/");
  const body = rows
    .map((r) => `<tr class="${r.status}"><td><b>${r.id}</b></td><td>${esc(r.desc)}</td><td>${esc(r.route)}<br>đi ${esc(r.departure)}<br>về ${esc(r.returnDate)}</td><td><b>${esc(r.expiry)}</b><br><span class="muted">FE yêu cầu ≥ ${esc(r.minRule)}</span></td><td><span class="b ${r.status}">${r.status}</span> ${esc(r.outcome)}${r.orderCode ? `<br>đơn <b>${esc(r.orderCode)}</b> · portal: ${esc(r.portalExpiry)}` : ""}</td><td>${r.messages.map(esc).join("<br>") || "—"}</td><td>${r.shots.map((s) => `<a href="${esc(rel(s))}"><img src="${esc(rel(s))}" alt="${esc(r.id)}" loading="lazy"></a>`).join("")}</td></tr>`)
    .join("");
  const html = `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Hạn hộ chiếu sai</title><style>
:root{--bg:#f6f7f9;--card:#fff;--fg:#1d2433;--muted:#667085;--line:#e4e7ec;--pass:#067647;--fail:#b42318;--warn:#b54708;--failbg:#fdecec;--warnbg:#fff4e5}
@media (prefers-color-scheme:dark){:root{--bg:#111418;--card:#1a1f26;--fg:#e6e8ee;--muted:#98a2b3;--line:#2c333d;--pass:#47cd89;--fail:#f97066;--warn:#fdb022;--failbg:#2d1517;--warnbg:#2b2112}}
body{background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;padding:16px}h1{font-size:20px;margin:0 0 4px}.muted{color:var(--muted)}
.wrap{overflow-x:auto;background:var(--card);border:1px solid var(--line);border-radius:10px}table{border-collapse:collapse;width:100%;font-size:13px}th,td{border-bottom:1px solid var(--line);padding:6px 8px;text-align:left;vertical-align:top}th{color:var(--muted);font-size:12px}
tr.FAIL{background:var(--failbg)}tr.WARN{background:var(--warnbg)}.b{display:inline-block;font-size:11px;font-weight:700;border-radius:4px;padding:0 6px;border:1px solid currentColor}.PASS{color:var(--pass)}.FAIL{color:var(--fail)}.WARN{color:var(--warn)}
img{display:block;width:320px;max-width:100%;border:1px solid var(--line);border-radius:6px;margin:2px 0}
</style></head><body><h1>Nhập sai ngày hết hạn hộ chiếu — web có chặn không</h1><p class="muted">${new Date().toLocaleString("vi-VN")} · khứ hồi quốc tế · khách 1 nhập hạn sai, còn lại hợp lệ · luật FE: hạn ≥ ngày đi + 6 tháng · PASS = bị chặn (form / BE), FAIL = tạo được đơn</p>
<div class="wrap"><table><tr><th>Mã</th><th>Kịch bản</th><th>Hành trình</th><th>Hạn hộ chiếu</th><th>Kết quả</th><th>Thông báo trên web</th><th>Ảnh</th></tr>${body}</table></div></body></html>`;
  fs.mkdirSync(RUN_DIR, { recursive: true });
  fs.writeFileSync(path.join(RUN_DIR, "result.json"), JSON.stringify(rows, null, 1));
  fs.writeFileSync(path.join(RUN_DIR, "report.html"), html);
  return path.join(RUN_DIR, "report.html");
}

test("nhập sai ngày hết hạn hộ chiếu — web phải chặn", async ({ page, request }) => {
  test.setTimeout(SCENARIOS.length * 6 * 60_000);
  const portal = new PortalOrderClient(request);
  console.log(`[passport] web ${WEB_URL} · kịch bản ${SCENARIOS.join(", ")} · report ${RUN_DIR}`);
  const rows: Row[] = [];
  for (const id of SCENARIOS) {
    if (!DESCRIPTIONS[id]) continue;
    await test.step(`${id} — ${DESCRIPTIONS[id]}`, async () => {
      const row = await runScenario(page, id, portal);
      rows.push(row);
      console.log(`  [${id}] ${row.status} · ${row.outcome}${row.orderCode ? ` (${row.orderCode})` : ""} · ${row.messages.join(" | ")}`);
      writeReport(rows);
    });
  }
  console.log(`[passport] Báo cáo: ${writeReport(rows)}`);
  expect.soft(rows.filter((r) => r.status === "FAIL").map((r) => `${r.id} ${r.orderCode ?? ""}`), "web cho đặt vé dù hộ chiếu hết hạn — xem report.html").toEqual([]);
});

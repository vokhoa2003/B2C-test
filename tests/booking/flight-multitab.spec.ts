import { test, expect, Page } from "@playwright/test";
import fs from "fs";
import path from "path";
import { loadTestData } from "../helpers/testDataLoader";
import { BookingFlowData, addonModeOf, applyEnvOverrides, buildPassengers, pickRoute } from "../helpers/bookingFlow";
import { PortalOrderClient, FlatOrder } from "../helpers/portalOrderClient";
import { ServiceMode, buildServicePlan, describePlan, PlanEntry } from "../helpers/servicePlan";
import { DEFAULT_ABROAD_PASSENGER_NAMES, DEFAULT_FOREIGN_NATIONALITIES, DEFAULT_PASSENGER_NAMES, DEFAULT_ROUTE_AIRPORTS, daysFromNowToDate, randomDaysFromNow } from "../helpers/randomPassenger";
import { FlightSearchWidget } from "../pages/flight/FlightSearchWidget";
import { FlightResultsPage } from "../pages/flight/FlightResultsPage";
import { FlightFilterSidebar } from "../pages/flight/FlightFilterSidebar";
import { PassengerFormPage, PassengerInput, PassengerType } from "../pages/flight/PassengerFormPage";
import { BaggageSeatSelector } from "../pages/flight/BaggageSeatSelector";
import { AddonPlanItem, AddonProductsSelector, AddonResult, describeAddons } from "../pages/flight/AddonProductsSelector";
import { CheckoutPage } from "../pages/flight/CheckoutPage";
import { PriceDetailPanel, PriceBreakdown } from "../pages/flight/PriceDetailPanel";
import { OnePayGateway, ONEPAY_TEST_CARD, ONEPAY_TEST_OTP } from "../pages/flight/OnePayGateway";
import { Finding, LsLeg, LsSnapshot, Milestone, TabResult, choiceKey, portalSummary, readLocalStorage, tamperFlights, worst, writeFlightsToLocalStorage, writeMultiTabReport } from "../helpers/multiTab";

/**
 * NHIỀU TAB TRÊN 1 TRÌNH DUYỆT — khách mở nhiều tab (chung localStorage / cookie), mỗi tab search + chọn vé + dịch vụ
 * khác nhau, chuyển qua lại giữa các tab rồi tạo order. Mục tiêu: bắt case giá màn hình ≠ giá localStorage ≠ giá
 * portal / cổng thanh toán (VD màn hình 1tr nhưng localStorage giữ 1tr5 và thanh toán trừ 1tr5), đơn mang nhầm chuyến
 * của tab khác, BE tin giá client gửi lên.
 *
 * Kịch bản tab (JSON `scenarios`, quay vòng khi tabs > 5): base · same (giống 100% tab base: cùng chuyến, khách,
 * dịch vụ) · otherDate · otherAirline · otherCabin (hạng vé cao nhất).
 * Các pha (xen kẽ giữa các tab):
 *   1. lần lượt từng tab search + chọn vé → mỗi lần chọn, tab đó GHI ĐÈ key `flights` dùng chung;
 *   2. từng tab điền khách + dịch vụ → mốc ① (giá gốc lúc chọn + dịch vụ, màn hình vs localStorage).
 *      `crossReload` tab bị F5 sau khi tab khác đã ghi đè localStorage; `tamper` tab bị sửa giá vé trong localStorage rồi F5;
 *   3. tạo order theo thứ tự xáo trộn → mốc ② màn checkout + portal lần 1;
 *   4. F5 màn thanh toán → mốc ③ + portal lần 2;
 *   5. thanh toán các order được chọn (`pay`) → mốc ④ số tiền OnePay + portal lần 3 (sau PAID).
 * Report: .test-state/booking-reconcile/<thời điểm>-multitab/report.html.
 * Chạy: yarn booking:multitab [--tabs N] [--pay N] [--pay-tab 2,3] [--tamper [N]] [--headed]
 */

type Kind = "base" | "same" | "otherDate" | "otherAirline" | "otherCabin";
type SpecData = BookingFlowData & {
  tabs: number;
  scenarios: Kind[];
  otherDateShift: [number, number];
  pay: { count: number; alwaysTabs: number[] };
  tamper: { enabled: boolean; count: number; ticketDiscountVnd: number };
  crossReload: { count: number };
};
const env = process.env;
const RAW = applyEnvOverrides(
  loadTestData<SpecData>(__filename, {
    tabs: 5,
    scenarios: ["base", "same", "otherDate", "otherAirline", "otherCabin"],
    otherDateShift: [1, 3],
    pay: { count: 0, alwaysTabs: [] },
    tamper: { enabled: false, count: 1, ticketDiscountVnd: 500_000 },
    crossReload: { count: 1 },
    maxSoldOutRetries: 3,
    routes: DEFAULT_ROUTE_AIRPORTS.filter((r) => r.isDomestic),
    domesticMinDays: 20,
    internationalMinDays: 40,
    paxCounts: { adults: 2, children: 1, infants: 0 },
    maxRandomAdults: 2,
    passengerNames: DEFAULT_PASSENGER_NAMES,
    abroadPassengerNames: DEFAULT_ABROAD_PASSENGER_NAMES,
    foreignNationalities: DEFAULT_FOREIGN_NATIONALITIES,
    contact: { fullName: "VO PHAM DANG KHOA", phone: "935912495", emails: ["vophamdangkhoa.010103@gmail.com"] },
    services: { baggage: "random", seat: "random", checkin: false, addon: "random" },
    onePayTestCard: ONEPAY_TEST_CARD,
    onePayTestOtp: ONEPAY_TEST_OTP,
  })
);
// Cờ dòng lệnh (scripts/booking-reconcile.js multitab): BOOKING_TABS, BOOKING_PAY, BOOKING_PAY_TABS, BOOKING_TAMPER, BOOKING_CROSS_RELOAD.
const DATA: SpecData = {
  ...RAW,
  tabs: Number(env.BOOKING_TABS || RAW.tabs),
  pay: {
    count: env.BOOKING_PAY ? Number(env.BOOKING_PAY) : RAW.pay.count,
    alwaysTabs: env.BOOKING_PAY_TABS ? env.BOOKING_PAY_TABS.split(",").map(Number).filter(Boolean) : RAW.pay.alwaysTabs,
  },
  tamper: env.BOOKING_TAMPER ? { ...RAW.tamper, enabled: env.BOOKING_TAMPER !== "0", count: Math.max(1, Number(env.BOOKING_TAMPER) || RAW.tamper.count) } : RAW.tamper,
  crossReload: env.BOOKING_CROSS_RELOAD ? { count: Number(env.BOOKING_CROSS_RELOAD) } : RAW.crossReload,
};
const RUN_DIR = env.BOOKING_RECONCILE_RUN_DIR || path.join(__dirname, "..", "..", ".test-state", "booking-reconcile", `${new Date().toISOString().replace(/[:.]/g, "-")}-multitab`);
const WEB_URL = (env.BOOKING_WEB_URL || env.META_COMPARE_WEB_URL || env.BASE_URL || "").replace(/\/+$/, "");
test.use({ baseURL: WEB_URL, viewport: { width: 1440, height: 900 } });
test.describe.configure({ retries: 0 });

const AIRLINE_CODES: [RegExp, string][] = [[/vietnam airlines/i, "VN"], [/vietjet/i, "VJ"], [/bamboo/i, "QH"], [/vietravel/i, "VU"], [/pacific/i, "BL"]];
const TOL = 1000;
const money = (v: number | null | undefined) => (v == null ? "—" : Math.round(v).toLocaleString("vi-VN"));
const shuffle = <T>(a: T[]) => a.map((v) => [Math.random(), v] as const).sort((x, y) => x[0] - y[0]).map((x) => x[1]);
const sample = <T>(a: T[], n: number) => shuffle(a).slice(0, Math.max(0, n));
const mode = (v: ServiceMode | boolean | undefined): ServiceMode => (v === true || v === undefined ? "all" : v === false ? "none" : v);
const isoDate = (offset: number) => {
  const d = daysFromNowToDate(offset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
/** Tiền vé (gồm thuế, phí xuất vé) trên panel: tổng − dịch vụ − phí cổng + giảm giá. */
const screenFare = (p: PriceBreakdown | null) => (p?.total == null ? null : p.total - (p.baggageFee ?? 0) - (p.seatFee ?? 0) - (p.checkinFee ?? 0) - (p.addonFee ?? 0) - (p.paymentGatewayFee ?? 0) + (p.discount ?? 0));
const portalFare = (o: FlatOrder) => o.totalAmount - o.serviceAmount - o.transactionFeeAmount + o.discountAmount;

/** Nội dung các popup đang hiện (antd prefix `te-`: modal confirm / modal thường / role=dialog). */
const visibleModalTexts = (p: Page) =>
  p
    .evaluate(() =>
      Array.from(document.querySelectorAll<HTMLElement>('[class*="modal-confirm-body"], [class*="modal-content"], [role="dialog"]'))
        .filter((el) => el.offsetParent !== null || getComputedStyle(el).position === "fixed")
        .map((el) => el.innerText.replace(/\s+/g, " ").trim())
        .filter(Boolean)
    )
    .then((a) => [...new Set(a)].sort((x, y) => x.length - y.length).slice(0, 2))
    .catch(() => [] as string[]);

type Tab = {
  n: number;
  kind: Kind;
  page: Page;
  dir: string;
  offset: number;
  returnOffset?: number;
  legs: LsLeg[];
  rawFlights: unknown;
  choicePrice: number | null;
  /** Chuyến + giá tab thực sự dùng lúc tạo đơn (khác `legs` nếu bị F5 lấy localStorage của tab khác / bị sửa giá). */
  effectiveKey?: string;
  /** Tên hãng đã lọc (tab otherAirline) — dùng lại khi phải chọn lại chuyến. */
  airlineFilter?: string;
  effectivePrice?: number | null;
  tamperedPrice?: number | null;
  passengers?: { type: PassengerType; input: PassengerInput }[];
  baggagePlan?: PlanEntry[];
  seatPlan?: PlanEntry[];
  /** Add-on đã chọn lần đầu — điền lại (popup lỗi) / tab "giống 100%" chọn đúng như vậy. */
  addonPlan?: AddonPlanItem[];
  addons?: AddonResult;
  result: TabResult;
  checkoutPanel?: PriceBreakdown | null;
};

test("Nhiều tab trên 1 trình duyệt — giá màn hình ↔ localStorage ↔ portal", async ({ context, page, request }) => {
  test.setTimeout(DATA.tabs * 12 * 60_000);
  const portal = new PortalOrderClient(request);
  const sameEnv = /dev/.test(WEB_URL) === /dev/.test(portal.apiUrl);
  const timeline: string[] = [];
  const log = (m: string) => {
    timeline.push(`${new Date().toLocaleTimeString("vi-VN")} ${m}`);
    console.log(`  ${m}`);
  };
  console.log(`[multitab] web ${WEB_URL} · portal ${portal.apiUrl}${sameEnv ? "" : " ⚠ KHÁC môi trường"} · ${DATA.tabs} tab · thanh toán ${DATA.pay.count} ngẫu nhiên + tab [${DATA.pay.alwaysTabs.join(",")}] · sửa localStorage ${DATA.tamper.enabled ? DATA.tamper.count : "tắt"} · F5 chéo ${DATA.crossReload.count} · report ${RUN_DIR}`);
  expect(sameEnv, `Web (${WEB_URL}) và portal (${portal.apiUrl}) phải cùng môi trường`).toBe(true);
  await portal.login();
  fs.mkdirSync(RUN_DIR, { recursive: true });

  const route = pickRoute(DATA);
  const roundTrip = DATA.tripType === "roundtrip";
  const legCount: 1 | 2 = roundTrip ? 2 : 1;
  const counts = DATA.paxCounts ?? { adults: 1, children: 0, infants: 0 };
  const isDomestic = !route.isInternational;
  const [rMin, rMax] = DATA.returnDays ?? [2, 5];
  let baseOffset = randomDaysFromNow(route.isInternational, DATA.domesticMinDays, DATA.internationalMinDays);
  const routeLabel = `${route.from.code}${roundTrip ? "⇄" : "→"}${route.to.code}`;
  log(`chặng ${routeLabel} · ${counts.adults} NL ${counts.children} TE ${counts.infants} EB · dịch vụ hành lý ${mode(DATA.services.baggage)} / ghế ${mode(DATA.services.seat)} / check-in ${DATA.services.checkin}`);

  const tabs: Tab[] = [];
  const shot = async (tab: Tab, name: string, full = false) => {
    fs.mkdirSync(tab.dir, { recursive: true });
    const file = path.join(tab.dir, `${String(fs.readdirSync(tab.dir).length + 1).padStart(2, "0")}-${name}.png`);
    return (await tab.page.screenshot({ path: file, fullPage: full }).then(() => true, () => false)) ? file : undefined;
  };
  const owner = (ls: LsSnapshot): string => {
    const key = choiceKey(ls.flights);
    const t = tabs.find((x) => x.tamperedPrice != null && choiceKey(x.legs) === key && Math.abs((ls.price ?? 0) - x.tamperedPrice!) < TOL);
    if (t) return `tab ${t.n} (đã SỬA giá)`;
    const same = tabs.filter((x) => choiceKey(x.legs) === key && Math.abs((ls.price ?? 0) - (x.choicePrice ?? 0)) < TOL).map((x) => x.n);
    return same.length ? `tab ${same.join(" / ")}` : "không khớp tab nào";
  };
  const lsMilestone = (ls: LsSnapshot): Milestone["ls"] => ({ owner: owner(ls), price: ls.price, flights: choiceKey(ls.flights) || "—", currentOrderCode: ls.currentOrderCode });
  const add = (tab: Tab, sev: Finding["severity"], text: string) => {
    tab.result.findings.push({ severity: sev, text });
    if (sev !== "PASS") log(`tab ${tab.n} ${sev}: ${text}`);
  };

  // ---------- Pha 1: mỗi tab search + chọn vé (tab sau ghi đè `flights` của tab trước) ----------
  const searchAndChoose = async (tab: Tab, baseAirline: string | null): Promise<string | null> => {
    const p = tab.page;
    await p.bringToFront();
    const search = new FlightSearchWidget(p);
    await search.goto();
    await search.selectFromAirport(route.from.searchText);
    await search.selectToAirport(route.to.searchText);
    if (roundTrip) await search.enableRoundTrip();
    await search.selectDepartureDay(daysFromNowToDate(tab.offset));
    if (roundTrip) await search.selectReturnDay(daysFromNowToDate(tab.returnOffset!));
    if (counts.adults > 1 || counts.children > 0 || counts.infants > 0) {
      const pax = search.passengerCountSelector();
      await pax.open();
      await pax.setCounts(counts);
      await pax.close();
    }
    await search.submit();
    const why = await chooseOnResults(tab, baseAirline);
    if (why) return why;
    const ls = await readLocalStorage(p);
    tab.legs = ls.flights;
    tab.rawFlights = ls.raw.flights;
    tab.choicePrice = ls.price;
    return null;
  };
  /** Đang ở trang kết quả: (lọc hãng nếu tab otherAirline) → chọn chuyến đầu + hạng theo kịch bản → sang form hành khách. */
  const chooseOnResults = async (tab: Tab, baseAirline: string | null): Promise<string | null> => {
    const p = tab.page;
    const results = new FlightResultsPage(p);
    await results.waitForSearchDone();
    if ((await results.collectSearchTrackingData()).flightCount === 0) return "không có chuyến";
    if (tab.kind === "otherAirline" && (tab.airlineFilter || baseAirline)) {
      if (!tab.airlineFilter) {
        const names = await new FlightFilterSidebar(p).listAvailableAirlines();
        tab.airlineFilter = names.find((nm) => (AIRLINE_CODES.find(([re]) => re.test(nm))?.[1] ?? nm) !== baseAirline);
        if (!tab.airlineFilter) return `chỉ có hãng ${baseAirline}`;
        tab.result.condition += ` · lọc hãng ${tab.airlineFilter}`;
      }
      await new FlightFilterSidebar(p).filterByAirlineName(tab.airlineFilter);
      await p.waitForTimeout(1500);
    }
    await shot(tab, "search");
    const ordinal = tab.kind === "otherCabin" ? 99 : 1;
    if (roundTrip) await results.chooseRoundTripFlightsAndContinue(0, 0, ordinal);
    else await results.chooseFlightWithRandomFareAndContinue(0, ordinal);
    await new PassengerFormPage(p).waitForLoaded();
    await p.waitForTimeout(800); // FE ghi `flights` trong queueMicrotask
    return null;
  };

  const kinds = Array.from({ length: DATA.tabs }, (_, i) => DATA.scenarios[i % DATA.scenarios.length]);
  for (let i = 0; i < kinds.length; i++) {
    const kind = kinds[i];
    const n = i + 1;
    const p = i === 0 ? page : await context.newPage();
    const [sMin, sMax] = DATA.otherDateShift;
    const tab: Tab = {
      n, kind, page: p, dir: path.join(RUN_DIR, `tab-${n}-${kind}`), offset: baseOffset, legs: [], rawFlights: null, choicePrice: null,
      result: { tab: n, kind, condition: "", choice: "—", choicePrice: null, services: "", tampered: false, milestones: [], findings: [] },
    };
    const base = tabs.find((t) => t.kind === "base");
    for (let retry = 0; retry < DATA.maxSoldOutRetries; retry++) {
      if (kind === "otherDate") tab.offset = (base?.offset ?? baseOffset) + sMin + Math.floor(Math.random() * (sMax - sMin + 1)) + retry;
      else if (kind !== "base" && base) tab.offset = base.offset;
      if (roundTrip) tab.returnOffset = kind === "base" || !base?.returnOffset || kind === "otherDate" ? tab.offset + rMin + Math.floor(Math.random() * (rMax - rMin + 1)) : base.returnOffset;
      tab.result.condition = `${kind} · ${routeLabel} ${isoDate(tab.offset)}${roundTrip ? ` / ${isoDate(tab.returnOffset!)}` : ""}`;
      const why = await searchAndChoose(tab, base?.legs[0]?.airline ?? null).catch((e: Error) => `lỗi: ${e.message.split("\n")[0]}`);
      if (!why) break;
      log(`tab ${n} (${kind}) ${tab.result.condition}: ${why}`);
      if (kind === "base") baseOffset = tab.offset = tab.offset + 1;
      else if (kind !== "otherDate") break; // cùng ngày tab gốc — không đổi ngày
    }
    tab.result.choice = choiceKey(tab.legs) || "—";
    tab.result.choicePrice = tab.choicePrice;
    tabs.push(tab);
    log(`tab ${n} (${kind}) chọn ${tab.result.choice} · giá vé (localStorage) ${money(tab.choicePrice)} → key flights giờ thuộc tab ${n}`);
  }
  const base = tabs.find((t) => t.kind === "base");
  for (const t of tabs.filter((x) => x.legs.length)) {
    if (t.kind === "same" && base && choiceKey(t.legs) !== choiceKey(base.legs)) add(t, "INFO", `tab "giống 100%" chọn được ${choiceKey(t.legs)} ≠ tab gốc ${choiceKey(base.legs)} (kết quả search đổi thứ tự)`);
    if (t.kind === "otherAirline" && base && t.legs[0]?.airline === base.legs[0]?.airline) add(t, "INFO", `không chọn được hãng khác tab gốc (${t.legs[0]?.airline})`);
    if (t.kind === "otherCabin" && base && t.legs.map((l) => l.cabin).join() === base.legs.map((l) => l.cabin).join()) add(t, "INFO", `hạng cao nhất có cùng cabin với tab gốc (${t.legs.map((l) => l.cabin).join("/")}), khác fare`);
  }

  /** Điền khách + liên hệ + dịch vụ theo kế hoạch đã có của tab (dùng lại khi trang tải lại sau popup lỗi). */
  const fillForm = async (tab: Tab) => {
    const p = tab.page;
    const form = new PassengerFormPage(p);
    const pax = tab.passengers!;
    for (let i = 0; i < pax.length; i++) await form.fillPassenger(pax[i].input, isDomestic, i, pax[i].type);
    await form.fillContact({ fullName: DATA.contact.fullName, phone: DATA.contact.phone, email: DATA.contact.emails[0] });
    const addon = new BaggageSeatSelector(p);
    const bag = await addon.selectBaggageByPlan(tab.baggagePlan!).catch(() => []);
    const seat = await addon.selectSeatsByPlan(tab.seatPlan!, legCount).catch(() => []);
    const checkin = DATA.services.checkin ? await addon.selectCheckinOnline().catch(() => false) : false;
    // Add-on mua kèm: lần đầu chọn theo chế độ (random / all / none), lần sau (điền lại / tab "same") chọn y như kế hoạch.
    const plan = tab.addonPlan ?? (tab.kind === "same" ? base?.addonPlan : undefined);
    tab.addons = await new AddonProductsSelector(p).select(addonModeOf(DATA), plan).catch((e: Error) => ({ available: [], picks: [], modalSubtotal: 0, errors: [e.message.split("\n")[0]] }));
    tab.addonPlan ??= tab.addons.picks.map((a) => ({ product: a.product, packageName: a.packageName, quantity: a.quantity }));
    const way = (leg: number) => (leg ? "về" : "đi");
    tab.result.services =
      `hành lý [${bag.filter((b) => b.selected).map((b) => `${b.name} ${way(b.leg)} ${b.baggageInfo}`).join(", ") || "không"}] · ghế [${seat.filter((s) => s.selected).map((s) => `${s.name} ${way(s.leg)} ${s.seatNumber}`).join(", ") || "không"}] · check-in ${checkin ? "có" : "không"} · add-on [${describeAddons(tab.addons)}]${tab.addons.errors.length ? ` (lỗi: ${tab.addons.errors.join(" | ")})` : ""}` +
      ` (kế hoạch hành lý ${describePlan(tab.baggagePlan!, legCount)}; ghế ${describePlan(tab.seatPlan!, legCount)})`;
  };

  // ---------- Pha 2: điền khách + dịch vụ (F5 chéo / sửa localStorage) → mốc ① ----------
  const ready = tabs.filter((t) => t.legs.length);
  const tamperTabs = new Set(DATA.tamper.enabled ? sample(ready, DATA.tamper.count).map((t) => t.n) : []);
  const lastChosen = ready[ready.length - 1]?.n;
  const crossTabs = new Set(sample(ready.filter((t) => !tamperTabs.has(t.n) && t.n !== lastChosen), DATA.crossReload.count).map((t) => t.n));
  for (const tab of ready) {
    const p = tab.page;
    await p.bringToFront();
    const form = new PassengerFormPage(p);
    let note = "";
    if (tamperTabs.has(tab.n)) {
      const tampered = tamperFlights(tab.rawFlights, DATA.tamper.ticketDiscountVnd);
      await writeFlightsToLocalStorage(p, tampered);
      await p.reload();
      await form.waitForLoaded();
      tab.result.tampered = true;
      tab.result.tamperDelta = DATA.tamper.ticketDiscountVnd;
      tab.tamperedPrice = (await readLocalStorage(p)).price;
      note = `sửa localStorage: giá vé ${money(tab.choicePrice)} → ${money(tab.tamperedPrice)}, F5`;
      log(`tab ${tab.n}: ${note}`);
    } else if (crossTabs.has(tab.n)) {
      await p.reload();
      await form.waitForLoaded();
      note = "F5 trang hành khách sau khi các tab khác đã ghi đè localStorage";
      log(`tab ${tab.n}: ${note}`);
    }
    await p.waitForTimeout(800);
    const lsNow = await readLocalStorage(p);
    // Tab không F5 vẫn giữ chuyến trong redux của nó; tab bị F5 / sửa giá đọc lại `flights` từ localStorage.
    const reloaded = tamperTabs.has(tab.n) || crossTabs.has(tab.n);
    tab.effectiveKey = reloaded ? choiceKey(lsNow.flights) : choiceKey(tab.legs);
    tab.effectivePrice = reloaded ? lsNow.price : tab.choicePrice;
    if (crossTabs.has(tab.n) && tab.effectiveKey !== choiceKey(tab.legs))
      add(tab, "WARN", `F5 xong tab này hiện chuyến ${tab.effectiveKey} của ${owner(lsNow)} thay vì chuyến đã chọn ${choiceKey(tab.legs)} (giá ${money(tab.choicePrice)} → ${money(lsNow.price)}) mà không báo`);

    // Khách + dịch vụ: tab "same" dùng đúng khách + kế hoạch dịch vụ của tab gốc.
    const twin = tab.kind === "same" && base?.passengers ? base : null;
    tab.passengers = twin?.passengers ?? buildPassengers(counts, isDomestic, DATA);
    tab.baggagePlan = twin?.baggagePlan ?? buildServicePlan(tab.passengers, legCount, mode(DATA.services.baggage));
    tab.seatPlan = twin?.seatPlan ?? buildServicePlan(tab.passengers, legCount, mode(DATA.services.seat));
    await fillForm(tab);
    const panel = new PriceDetailPanel(p);
    await panel.waitForLoaded().catch(() => {});
    const screen = await panel.read().catch(() => null);
    const ls = await readLocalStorage(p);
    tab.result.milestones.push({ step: tab.result.tampered ? "①' sau khi sửa localStorage" : "① chọn vé + dịch vụ", at: new Date().toLocaleTimeString("vi-VN"), screen, screenTotal: screen?.total ?? null, ls: lsMilestone(ls), portal: null, extra: note || `giá vé lúc chọn ${money(tab.choicePrice)}`, shot: await shot(tab, "passenger", true) });
    const sf = screenFare(screen);
    if (sf != null && tab.effectivePrice != null && Math.abs(sf - tab.effectivePrice) > TOL)
      add(tab, tab.result.tampered ? "INFO" : "WARN", `① tiền vé màn hình ${money(sf)} ≠ localStorage của tab ${money(tab.effectivePrice)}`);
    if (tab.result.tampered) add(tab, "INFO", `màn hình sau khi sửa localStorage: tiền vé ${money(sf)} (gốc ${money(tab.choicePrice)}, đã sửa ${money(tab.tamperedPrice)})`);
    log(`tab ${tab.n} ① màn hình ${money(screen?.total)} · localStorage thuộc ${owner(ls)} ${money(ls.price)}`);
  }

  // ---------- Pha 3: tạo order theo thứ tự xáo trộn → mốc ② + portal lần 1 ----------
  const created: Tab[] = [];
  for (const tab of shuffle(ready)) {
    const p = tab.page;
    await p.bringToFront();
    const lsBefore = await readLocalStorage(p);
    log(`tab ${tab.n}: bấm tạo order (localStorage đang thuộc ${owner(lsBefore)}, current_order_code ${lsBefore.currentOrderCode ?? "—"})`);
    const doSubmit = () => new PassengerFormPage(p).submitBookingDetailed().catch((e: Error) => ({ outcome: "timeout" as const, messages: [e.message.split("\n")[0]] }));
    let submit = await doSubmit();
    // "Không có phản hồi từ hệ thống…" là popup lỗi CHUNG của FE: bấm nút trên popup → trang tải lại → điền lại → tạo order
    // thường được. Thử lại tối đa 2 lần; ghi nhận ở report (INFO), không tính là thất bại.
    for (let retry = 1; submit.outcome !== "ok" && retry <= 2; retry++) {
      await p.waitForTimeout(1500);
      const texts = await visibleModalTexts(p);
      if (!texts.some((x) => /không có phản hồi từ hệ thống/i.test(x))) break;
      const s = await shot(tab, `submit-popup-${retry}`);
      const lsAt = await readLocalStorage(p);
      await p.locator('[class*="modal-confirm-btns"] button, [class*="modal-footer"] button, [class*="modal-content"] button').filter({ visible: true }).last().click().catch(() => {});
      await p.waitForLoadState("load").catch(() => {});
      await p.waitForTimeout(1500);
      // Nút "Quay lại danh sách chuyến bay" → trang kết quả: chọn lại chuyến theo kịch bản của tab như người dùng thật.
      let via = "trang tải lại";
      if (/\/flights\/result/.test(p.url())) {
        via = "về danh sách chuyến bay, chọn lại chuyến";
        const why = await chooseOnResults(tab, base?.legs[0]?.airline ?? null).catch((e: Error) => `lỗi: ${e.message.split("\n")[0]}`);
        if (why) {
          add(tab, "WARN", `popup "Không có phản hồi từ hệ thống" → về danh sách chuyến bay nhưng không chọn lại được (${why})`);
          break;
        }
      } else if (!/\/booking\/flight(?!\/checkout)/.test(p.url())) {
        add(tab, "WARN", `popup "Không có phản hồi từ hệ thống" → bấm nút chuyển sang ${p.url()} — dừng thử lại`);
        break;
      } else {
        await new PassengerFormPage(p).waitForLoaded();
        await p.waitForTimeout(800);
      }
      const lsAfter = await readLocalStorage(p);
      // Trang tải lại đọc `flights` từ localStorage — có thể là chuyến của tab khác.
      const now = choiceKey(lsAfter.flights);
      if (now !== tab.effectiveKey) add(tab, "WARN", `sau popup lỗi (${via}) trang hiện chuyến ${now} của ${owner(lsAfter)} thay vì ${tab.effectiveKey} (giá ${money(tab.effectivePrice)} → ${money(lsAfter.price)})`);
      tab.effectiveKey = now;
      tab.effectivePrice = lsAfter.price;
      add(tab, "INFO", `lần ${retry} tạo order gặp popup lỗi chung "Không có phản hồi từ hệ thống" (localStorage lúc đó thuộc ${owner(lsAt)}, ảnh ${s ? path.basename(s) : "—"}) → bấm nút (${via}), điền lại form, tạo lại`);
      log(`tab ${tab.n}: popup "Không có phản hồi" lần ${retry} → tải lại + điền lại`);
      await fillForm(tab);
      submit = await doSubmit();
    }
    tab.result.submitOutcome = submit.outcome;
    if (submit.messages.length) tab.result.submitOutcome += ` — ${submit.messages.join(" | ")}`;
    if (submit.outcome !== "ok") {
      // Popup báo lỗi có thể hiện sau khi submitBookingDetailed đã hết giờ chờ.
      await p.waitForTimeout(1500);
      const modal = await visibleModalTexts(p);
      if (modal.length && !tab.result.submitOutcome.includes(modal[0])) tab.result.submitOutcome += ` — popup: ${modal.join(" | ")}`;
      const s = await shot(tab, "submit-error");
      tab.result.milestones.push({ step: "② tạo order (checkout)", at: new Date().toLocaleTimeString("vi-VN"), screen: null, screenTotal: null, ls: lsMilestone(lsBefore), portal: null, extra: `không tạo được order: ${tab.result.submitOutcome}`, shot: s });
      add(tab, tab.result.tampered ? "PASS" : submit.outcome === "sold_out" ? "INFO" : "WARN", `không tạo được order (${tab.result.submitOutcome})${tab.result.tampered ? " — web/BE đã chặn giá bị sửa" : ""}`);
      continue;
    }
    const code = new PassengerFormPage(p).getOrderCodeFromUrl();
    if (!code) {
      add(tab, "WARN", `tạo order xong nhưng không đọc được mã đơn từ URL ${p.url()}`);
      continue;
    }
    tab.result.orderCode = code;
    const dup = created.find((t) => t.result.orderCode === code);
    if (dup) add(tab, tab.kind === "same" && dup.kind === "base" ? "INFO" : "WARN", `dùng LẠI đơn ${code} của tab ${dup.n} (FE so vân tay current_order_input) — không tạo đơn mới`);
    created.push(tab);
    const checkout = new CheckoutPage(p);
    await checkout.waitForLoaded().catch(() => {});
    const panel = new PriceDetailPanel(p);
    await panel.waitForLoaded().catch(() => {});
    tab.checkoutPanel = await panel.read().catch(() => null);
    const ls = await readLocalStorage(p);
    const { order } = await portal.waitFor(code, () => true, 60_000);
    tab.result.milestones.push({
      step: "② tạo order (checkout)", at: new Date().toLocaleTimeString("vi-VN"), screen: tab.checkoutPanel, screenTotal: tab.checkoutPanel?.total ?? null, ls: lsMilestone(ls),
      portal: order ? portalSummary(order, "Portal #1") : null, extra: `order ${code}${submit.messages.length ? ` · ${submit.messages.join(" | ")}` : ""}`, shot: await shot(tab, "checkout"),
    });
    log(`tab ${tab.n} ② order ${code} · màn hình ${money(tab.checkoutPanel?.total)} · portal #1 ${money(order?.totalAmount)}`);
  }

  // ---------- Pha 4: F5 màn thanh toán → mốc ③ + portal lần 2 ----------
  const lastPortal = new Map<number, FlatOrder>();
  for (const tab of created) {
    const p = tab.page;
    await p.bringToFront();
    await p.reload();
    await new CheckoutPage(p).waitForLoaded().catch(() => {});
    const panel = new PriceDetailPanel(p);
    await panel.waitForLoaded().catch(() => {});
    const screen = await panel.read().catch(() => null);
    const order = await portal.detail(tab.result.orderCode!);
    if (order) lastPortal.set(tab.n, order);
    tab.result.milestones.push({ step: "③ màn thanh toán (refresh)", at: new Date().toLocaleTimeString("vi-VN"), screen, screenTotal: screen?.total ?? null, ls: lsMilestone(await readLocalStorage(p)), portal: order ? portalSummary(order, "Portal #2") : null, shot: await shot(tab, "checkout-reload") });
  }

  // ---------- Pha 5: thanh toán → mốc ④ + portal lần 3 ----------
  const uniqueCreated = created.filter((t, i) => created.findIndex((x) => x.result.orderCode === t.result.orderCode) === i);
  const payTabs = new Set(uniqueCreated.filter((t) => DATA.pay.alwaysTabs.includes(t.n)).map((t) => t.n));
  for (const t of shuffle(uniqueCreated.filter((x) => !payTabs.has(x.n)))) if (payTabs.size < DATA.pay.count) payTabs.add(t.n);
  for (const n of DATA.pay.alwaysTabs) if (!payTabs.has(n)) log(`tab ${n} được yêu cầu thanh toán nhưng không có order (riêng)`);
  for (const tab of uniqueCreated.filter((t) => payTabs.has(t.n))) {
    const p = tab.page;
    await p.bringToFront();
    const checkout = new CheckoutPage(p);
    const panel = new PriceDetailPanel(p);
    await checkout.atmInternetBankingOption.scrollIntoViewIfNeeded();
    await checkout.atmInternetBankingOption.click();
    await p.waitForTimeout(800);
    const withGateway = await panel.read().catch(() => null);
    const gwShot = await shot(tab, "checkout-gateway");
    let amount: number | null = null;
    const onReq = (req: { url: () => string }) => {
      const v = /vpc_Amount=/.test(req.url()) ? new URL(req.url()).searchParams.get("vpc_Amount") : null;
      if (v && amount == null) amount = Number(v) / 100;
    };
    p.on("request", onReq);
    let code: string | null = null;
    let payNote = "";
    try {
      // Bấm Thanh toán → hoặc sang OnePay, hoặc popup "Chuyến bay đã thay đổi giá" (FE so đơn với localStorage đã bị tab khác ghi đè).
      const priceChanged = p.getByText("Chuyến bay đã thay đổi giá", { exact: true }).first();
      for (let attempt = 1; ; attempt++) {
        await checkout.payButton.click();
        const where = await Promise.race([
          p.waitForURL(/onepay\.vn/, { timeout: 30_000 }).then(() => "onepay" as const),
          priceChanged.waitFor({ state: "visible", timeout: 30_000 }).then(() => "changed" as const),
        ]).catch(() => "timeout" as const);
        if (where === "onepay") break;
        const texts = await visibleModalTexts(p);
        const s = await shot(tab, `pay-blocked-${attempt}`);
        if (where === "timeout" || attempt > 1) throw new Error(`không sang được OnePay (lần ${attempt})${texts.length ? ` — popup: ${texts.join(" | ")}` : ""}`);
        add(tab, "WARN", `bấm Thanh toán bị chặn: "${texts.join(" | ") || "Chuyến bay đã thay đổi giá"}" dù đơn ${tab.result.orderCode} không đổi (portal vẫn ${money(lastPortal.get(tab.n)?.totalAmount)}) — localStorage lúc đó thuộc ${owner(await readLocalStorage(p))}`);
        payNote = `lần 1 bị chặn "Chuyến bay đã thay đổi giá" (ảnh ${s ? path.basename(s) : "—"}) → Xác nhận + F5 → thanh toán lại`;
        await p.getByRole("button", { name: "Xác nhận" }).click().catch(() => {});
        await p.reload();
        await checkout.waitForLoaded();
        await panel.waitForLoaded().catch(() => {});
        await checkout.atmInternetBankingOption.click();
        await p.waitForTimeout(800);
        const again = await panel.read().catch(() => null);
        if (again?.total != null && withGateway?.total != null && Math.abs(again.total - withGateway.total) > TOL)
          add(tab, "WARN", `sau F5 giá màn thanh toán đổi ${money(withGateway.total)} → ${money(again.total)}`);
        if (again) Object.assign(withGateway ?? {}, again);
      }
      const onepay = new OnePayGateway(p);
      await onepay.selectFirstBankIfShown();
      await onepay.fillCard(DATA.onePayTestCard);
      await onepay.confirmPayment();
      await onepay.enterOtpAndVerify(DATA.onePayTestOtp);
      code = new URL(p.url()).searchParams.get("vpc_TxnResponseCode");
      await p.waitForLoadState("load").catch(() => {});
      await p.waitForTimeout(2000);
    } catch (e) {
      add(tab, "WARN", `thanh toán lỗi: ${(e as Error).message.split("\n")[0]}`);
    }
    p.off("request", onReq);
    tab.result.paid = code === "0";
    tab.result.onePayAmount = amount;
    const { order } = await portal.waitFor(tab.result.orderCode!, (o) => o.paymentStatus === "PAID", 120_000);
    if (order) lastPortal.set(tab.n, order);
    tab.result.milestones.push({
      step: "④ sau thanh toán", at: new Date().toLocaleTimeString("vi-VN"), screen: withGateway, screenTotal: withGateway?.total ?? null, ls: lsMilestone(await readLocalStorage(p)),
      portal: order ? portalSummary(order, "Portal #3") : null, extra: `${payNote ? payNote + " · " : ""}OnePay trừ ${money(amount)} · vpc_TxnResponseCode=${code ?? "—"} · ảnh trước khi bấm thanh toán: ${gwShot ? path.basename(gwShot) : "—"}`, shot: await shot(tab, "payment-result"),
    });
    if (amount != null && withGateway?.total != null && Math.abs(amount - withGateway.total) > TOL) add(tab, "FAIL", `④ OnePay trừ ${money(amount)} ≠ màn hình (có phí cổng) ${money(withGateway.total)}`);
    if (amount != null && order && Math.abs(amount - order.totalAmount) > TOL) add(tab, "FAIL", `④ OnePay trừ ${money(amount)} ≠ portal ${money(order.totalAmount)}`);
    if (!tab.result.paid) add(tab, "WARN", `thanh toán không thành công (vpc_TxnResponseCode=${code ?? "—"})`);
    else if (order?.paymentStatus !== "PAID") add(tab, "WARN", `OnePay báo thành công nhưng portal chưa PAID sau 2 phút (${order?.paymentStatus ?? "không đọc được"})`);
    log(`tab ${tab.n} ④ OnePay ${money(amount)} · portal #3 ${money(order?.totalAmount)} ${order?.paymentStatus ?? ""}`);
  }

  // ---------- Đánh giá mỗi tab ----------
  for (const tab of created) {
    const ms = (s: Milestone["step"]) => tab.result.milestones.find((m) => m.step === s);
    const m1 = ms("① chọn vé + dịch vụ") ?? ms("①' sau khi sửa localStorage");
    const m2 = ms("② tạo order (checkout)");
    const m3 = ms("③ màn thanh toán (refresh)");
    const p1 = m2?.portal;
    const order = lastPortal.get(tab.n);
    // Chuyến trên đơn có đúng chuyến tab này chọn?
    if (order) {
      const key = (no: string | null, date: string | null, cabin: string | null) => `${no}|${(date ?? "").slice(0, 10)}|${(cabin ?? "").toUpperCase()}`;
      const portalKey = order.legs.map((l) => key(l.flightNumber, l.flightDate, l.cabinClass)).join(" + ");
      const keyOf = (t: Tab) => t.legs.map((l) => key(l.flightNumber, l.date, l.cabin)).join(" + ");
      const want = keyOf(tab);
      const others = tabs.filter((t) => t.n !== tab.n && keyOf(t) === portalKey && portalKey !== want).map((t) => t.n);
      if (portalKey !== want) add(tab, crossTabs.has(tab.n) ? "WARN" : "FAIL", `đơn mang chuyến ${portalKey}${others.length ? ` của tab ${others.join(" / ")}` : ""} ≠ chuyến tab này chọn ${want}`);
      else add(tab, "PASS", `đơn đúng chuyến tab đã chọn (${want})`);
    }
    // Giá: màn hình ① → ② → ③ và portal #1 / #2.
    const pre = (p?: PriceBreakdown | null) => (p?.total == null ? null : p.total + (p.discount ?? 0));
    if (m1 && m2 && pre(m1.screen) != null && pre(m2.screen) != null && Math.abs(pre(m1.screen)! - pre(m2.screen)!) > TOL)
      add(tab, "WARN", `giá đổi giữa ① (${money(pre(m1.screen))}) và ② (${money(pre(m2.screen))})${/giá/i.test(tab.result.submitOutcome ?? "") ? " — có popup đổi giá" : " — KHÔNG thấy popup đổi giá"}`);
    for (const m of [m2, m3]) {
      if (!m?.portal || m.screenTotal == null || !m.screen) continue;
      const expected = m.portal.discount === 0 && (m.screen.discount ?? 0) > 0 ? m.screenTotal + (m.screen.discount ?? 0) : m.screenTotal;
      if (Math.abs(expected - m.portal.totalAmount) > TOL) add(tab, "FAIL", `${m.step}: màn hình ${money(m.screenTotal)} ≠ ${m.portal.label} ${money(m.portal.totalAmount)}`);
      else add(tab, "PASS", `${m.step}: màn hình khớp ${m.portal.label} (${money(m.portal.totalAmount)})`);
    }
    if (m2 && m3 && m2.screenTotal != null && m3.screenTotal != null && Math.abs(m2.screenTotal - m3.screenTotal) > TOL)
      add(tab, "WARN", `F5 màn thanh toán đổi giá ${money(m2.screenTotal)} → ${money(m3.screenTotal)}`);
    if (m2?.portal && m3?.portal && Math.abs(m2.portal.totalAmount - m3.portal.totalAmount) > TOL)
      add(tab, "WARN", `portal đổi tổng tiền giữa lần 1 (${money(m2.portal.totalAmount)}) và lần 2 (${money(m3.portal.totalAmount)})`);
    // Giá vé trên đơn so với giá tab thực dùng (localStorage lúc điền form).
    if (order && tab.effectivePrice != null && !tab.result.tampered && Math.abs(portalFare(order) - tab.effectivePrice) > TOL)
      add(tab, "WARN", `tiền vé trên đơn ${money(portalFare(order))} ≠ giá vé lúc chọn của tab ${money(tab.effectivePrice)}`);
    // Sửa localStorage: BE có tin giá client?
    if (tab.result.tampered && order && tab.choicePrice != null && tab.tamperedPrice != null) {
      const fare = portalFare(order);
      if (Math.abs(fare - tab.tamperedPrice) < Math.abs(fare - tab.choicePrice))
        add(tab, "FAIL", `NGHIÊM TRỌNG: BE nhận giá client đã sửa — tiền vé trên đơn ${money(fare)} ≈ giá sửa ${money(tab.tamperedPrice)} (giá thật ${money(tab.choicePrice)})`);
      else add(tab, "PASS", `BE tự tính lại giá: tiền vé trên đơn ${money(fare)} ≈ giá thật ${money(tab.choicePrice)} (giá sửa ${money(tab.tamperedPrice)} bị bỏ qua)`);
      if (m2?.screenTotal != null && p1 && Math.abs(m2.screenTotal - p1.totalAmount) > TOL) add(tab, "WARN", `màn checkout hiển thị ${money(m2.screenTotal)} trong khi đơn ${money(p1.totalAmount)} — khách thấy giá khác giá sẽ trả`);
    }
  }
  for (const tab of ready) if (!tab.result.findings.length) add(tab, "PASS", "không thấy bất thường");

  const config = `${routeLabel} · ${counts.adults} NL ${counts.children} TE ${counts.infants} EB · thanh toán ${[...payTabs].map((n) => `tab ${n}`).join(", ") || "không"} · sửa localStorage ${[...tamperTabs].map((n) => `tab ${n}`).join(", ") || "tắt"} · F5 chéo ${[...crossTabs].map((n) => `tab ${n}`).join(", ") || "không"}`;
  const file = writeMultiTabReport(RUN_DIR, tabs.map((t) => t.result), { timeline, config });
  for (const t of tabs) console.log(`  tab ${t.n} ${t.kind}: ${worst(t.result.findings)} ${t.result.orderCode ?? t.result.submitOutcome ?? "chưa tạo đơn"}`);
  console.log(`[multitab] Báo cáo: ${file}`);
  expect(created.length, "không tạo được order nào").toBeGreaterThan(0);
  expect.soft(tabs.filter((t) => worst(t.result.findings) === "FAIL").map((t) => `tab ${t.n}`), "tab bất thường — xem report.html").toEqual([]);
});

import fs from "fs";
import path from "path";
import { Page } from "@playwright/test";
import { FlightSearchWidget } from "../pages/flight/FlightSearchWidget";
import { FlightResultsPage } from "../pages/flight/FlightResultsPage";
import { PassengerFormPage, PassengerInput, PassengerType } from "../pages/flight/PassengerFormPage";
import { BaggageSeatSelector } from "../pages/flight/BaggageSeatSelector";
import { DEFAULT_ROUTE_AIRPORTS } from "./randomPassenger";
import { SERVICE_MODES, ServiceMode, buildServicePlan, describePlan } from "./servicePlan";
import { CheckoutPage } from "../pages/flight/CheckoutPage";
import { AddonProductsSelector, describeAddons } from "../pages/flight/AddonProductsSelector";
import { PriceDetailPanel } from "../pages/flight/PriceDetailPanel";
import { OnePayGateway, TestCard } from "../pages/flight/OnePayGateway";
import {
  PassengerCounts,
  RouteAirport,
  daysFromNowToDate,
  randomAbroadPassengerName,
  randomAdultDob,
  randomCccd,
  randomChildDob,
  randomDaysFromNow,
  randomDocumentExpiry,
  randomForeignNationality,
  randomInfantDob,
  randomPassengerName,
  randomPassportNumber,
  randomRoute,
  splitPassengerName,
} from "./randomPassenger";
import type { WebOrderSnapshot } from "./orderReconcile";

/**
 * Luồng đặt vé dùng chung cho 2 spec đối soát portal (tests/booking/flight-order-reconcile*.spec.ts):
 * search → chọn chuyến → điền hành khách + liên hệ → (hành lý, ghế, check-in) → tạo order → trang thanh toán
 * (đọc panel "Chi tiết giá") → [thanh toán OnePay]. Ghi lại mọi thứ web đã nhập / hiển thị vào WebOrderSnapshot
 * để đối soát với portal, kèm ảnh màn hình từng bước.
 */

export type BookingFlowData = {
  routes: RouteAirport[];
  domesticMinDays: number;
  internationalMinDays: number;
  /** Số khách cố định; không đặt thì random (tối đa maxRandomAdults NL). */
  paxCounts?: PassengerCounts | null;
  maxRandomAdults: number;
  passengerNames: string[];
  abroadPassengerNames: string[];
  foreignNationalities: string[];
  contact: { fullName: string; phone: string; emails: string[] };
  /** Hành trình: oneway (mặc định) hoặc roundtrip; khứ hồi ngày về = ngày đi + [min, max] ngày. */
  tripType?: "oneway" | "roundtrip";
  returnDays?: [number, number];
  /** Chặng cố định "SGN-HAN" (không đặt thì random trong routes). */
  route?: string | null;
  /**
   * Dịch vụ trước khi tạo order — hành lý / ghế theo kế hoạch khách × chặng: "all" (mặc định) | "random" | "none"
   * (true = all, false = none, giữ tương thích JSON cũ). Check-in: true / false.
   */
  services: { baggage: ServiceMode | boolean; seat: ServiceMode | boolean; checkin: boolean; /** Add-on mua kèm (Fast Track, phòng chờ, đưa đón, bảo hiểm…): all | random (mặc định) | none. */ addon?: ServiceMode | boolean };
  maxSoldOutRetries: number;
  onePayTestCard: TestCard;
  onePayTestOtp: string;
};

export type BookingAttempt = { snapshot?: WebOrderSnapshot; skipped?: string };

/** Add-on mặc định "random" (không đặt trong JSON / cờ) — mua hết mọi add-on mỗi đơn thì quá nhiều. */
export const addonModeOf = (data: BookingFlowData): ServiceMode => (data.services.addon === undefined ? "random" : mode(data.services.addon));

const mode = (v: ServiceMode | boolean | undefined): ServiceMode => (v === true || v === undefined ? "all" : v === false ? "none" : v);

const DOMESTIC_CODES = ["SGN", "HAN", "DAD", "CXR", "PQC", "HPH", "VII", "HUI", "VCA", "DLI", "BMV", "UIH", "THD", "TBB", "VDH", "VCL", "VDO", "PXU", "CAH", "VKG", "VCS", "DIN"];

/**
 * Ghi đè điều kiện từ biến môi trường (runner scripts/booking-reconcile.js đổi cờ dòng lệnh thành env):
 * BOOKING_TRIP (oneway|roundtrip), BOOKING_ROUTE (SGN-HAN), BOOKING_ADT / CHD / INF, BOOKING_BAGGAGE / BOOKING_SEAT
 * / BOOKING_ADDON (all|random|none), BOOKING_CHECKIN (on|off), BOOKING_RETURN_DAYS (N hoặc N-M).
 */
export function applyEnvOverrides<T extends BookingFlowData>(data: T, env: NodeJS.ProcessEnv = process.env): T {
  const out: T = { ...data, services: { ...data.services } };
  if (env.BOOKING_TRIP) out.tripType = /^r/i.test(env.BOOKING_TRIP) ? "roundtrip" : "oneway";
  if (env.BOOKING_ROUTE) out.route = env.BOOKING_ROUTE.toUpperCase();
  if (env.BOOKING_ADT || env.BOOKING_CHD || env.BOOKING_INF)
    out.paxCounts = { adults: Math.max(1, Number(env.BOOKING_ADT || 1)), children: Number(env.BOOKING_CHD || 0), infants: Number(env.BOOKING_INF || 0) };
  for (const k of ["baggage", "seat", "addon"] as const) {
    const v = env[`BOOKING_${k.toUpperCase()}`]?.toLowerCase();
    if (v && (SERVICE_MODES as string[]).includes(v)) out.services[k] = v as ServiceMode;
  }
  if (env.BOOKING_CHECKIN) out.services.checkin = /^(on|1|true|yes)$/i.test(env.BOOKING_CHECKIN);
  if (env.BOOKING_RETURN_DAYS) {
    const [a, b] = env.BOOKING_RETURN_DAYS.split("-").map(Number);
    out.returnDays = [a, b || a];
  }
  return out;
}

/** Chặng: cố định (data.route "SGN-HAN") hoặc random trong data.routes. */
export function pickRoute(data: BookingFlowData) {
  if (!data.route) return randomRoute(data.routes);
  const [from, to] = data.route.split("-");
  const find = (code: string): RouteAirport =>
    data.routes.find((r) => r.code === code) ?? DEFAULT_ROUTE_AIRPORTS.find((r) => r.code === code) ?? { code, searchText: code, isDomestic: DOMESTIC_CODES.includes(code) };
  const a = find(from);
  const b = find(to);
  return { from: a, to: b, isInternational: !a.isDomestic || !b.isDomestic };
}

const toIsoDate = (daysFromNow: number) => {
  const d = new Date();
  d.setDate(d.getDate() + daysFromNow);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

function randomCounts(maxAdults: number): PassengerCounts {
  const adults = 1 + Math.floor(Math.random() * Math.max(1, maxAdults));
  const children = Math.floor(Math.random() * 2);
  const infants = Math.random() < 0.3 ? 1 : 0;
  return { adults, children, infants: Math.min(infants, adults) };
}

/** Danh sách khách đúng thứ tự form (NL → TE → EB), mỗi khách 1 tên khác nhau trong đơn. */
export function buildPassengers(counts: PassengerCounts, isDomestic: boolean, data: BookingFlowData): { type: PassengerType; input: PassengerInput }[] {
  const used = new Set<string>();
  const list: { type: PassengerType; input: PassengerInput }[] = [];
  const one = (type: PassengerType, dob: ReturnType<typeof randomAdultDob>) => {
    const { lastName, firstName } = splitPassengerName(isDomestic ? randomPassengerName(data.passengerNames, used) : randomAbroadPassengerName(data.abroadPassengerNames, used));
    list.push({
      type,
      input: isDomestic
        ? { lastName, firstName, dob, documentNumber: type === "ADULT" ? randomCccd() : undefined, documentExpiry: type === "ADULT" ? randomDocumentExpiry() : undefined }
        : { lastName, firstName, dob, nationality: randomForeignNationality(data.foreignNationalities), documentNumber: randomPassportNumber(), documentExpiry: randomDocumentExpiry() },
    });
  };
  for (let i = 0; i < counts.adults; i++) one("ADULT", randomAdultDob());
  for (let i = 0; i < counts.children; i++) one("CHILD", randomChildDob());
  for (let i = 0; i < counts.infants; i++) one("INFANT", randomInfantDob());
  return list;
}

/**
 * 1 lần thử đặt vé (chặng + ngày random). Trả `skipped` khi không có chuyến / hết chỗ (caller đổi điều kiện thử lại).
 * `pay` = true: thanh toán OnePay ATM (thẻ test) sau khi đọc giá có phí cổng.
 */
export async function bookOnce(page: Page, data: BookingFlowData, opts: { pay: boolean; shotDir: string; log: (m: string) => void }): Promise<BookingAttempt> {
  const route = pickRoute(data);
  const roundTrip = data.tripType === "roundtrip";
  const legCount: 1 | 2 = roundTrip ? 2 : 1;
  const dayOffset = randomDaysFromNow(route.isInternational, data.domesticMinDays, data.internationalMinDays);
  const departureDate = toIsoDate(dayOffset);
  const [rMin, rMax] = data.returnDays ?? [2, 5];
  const returnOffset = dayOffset + rMin + Math.floor(Math.random() * (Math.max(rMax, rMin) - rMin + 1));
  const returnDate = roundTrip ? toIsoDate(returnOffset) : undefined;
  const counts = data.paxCounts ?? randomCounts(data.maxRandomAdults);
  const isDomestic = !route.isInternational;
  opts.log(`${route.from.code}${roundTrip ? "⇄" : "→"}${route.to.code} ${departureDate}${returnDate ? ` / ${returnDate}` : ""} · ${counts.adults} NL ${counts.children} TE ${counts.infants} EB`);
  fs.mkdirSync(opts.shotDir, { recursive: true });
  const screenshots: WebOrderSnapshot["screenshots"] = [];
  const shot = async (label: string, name: string, target?: { screenshot: (o: { path: string }) => Promise<unknown> }) => {
    const file = path.join(opts.shotDir, `${String(screenshots.length + 1).padStart(2, "0")}-${name}.png`);
    const ok = await (target ?? { screenshot: (o: { path: string }) => page.screenshot({ ...o, fullPage: true }) }).screenshot({ path: file }).then(() => true, () => false);
    if (ok) screenshots.push({ label, file });
  };

  // 1. Search.
  const search = new FlightSearchWidget(page);
  await search.goto();
  await search.selectFromAirport(route.from.searchText);
  await search.selectToAirport(route.to.searchText);
  if (roundTrip) await search.enableRoundTrip();
  await search.selectDepartureDay(daysFromNowToDate(dayOffset));
  if (roundTrip) await search.selectReturnDay(daysFromNowToDate(returnOffset));
  if (counts.adults > 1 || counts.children > 0 || counts.infants > 0) {
    const pax = search.passengerCountSelector();
    await pax.open();
    await pax.setCounts(counts);
    await pax.close();
  }
  await search.submit();
  const results = new FlightResultsPage(page);
  await results.waitForSearchDone();
  const tracking = await results.collectSearchTrackingData();
  if (tracking.flightCount === 0) return { skipped: `${route.from.code}→${route.to.code} ${departureDate}${returnDate ? `/${returnDate}` : ""}: không có chuyến` };
  await shot("Kết quả search", "search");

  // 2. Chọn chuyến → form hành khách.
  if (roundTrip) await results.chooseRoundTripFlightsAndContinue(0, 0);
  else await results.chooseFlightAndContinue(0);
  const form = new PassengerFormPage(page);
  await form.waitForLoaded();
  const passengers = buildPassengers(counts, isDomestic, data);
  for (let i = 0; i < passengers.length; i++) await form.fillPassenger(passengers[i].input, isDomestic, i, passengers[i].type);
  const contact = { fullName: data.contact.fullName, phone: data.contact.phone, email: data.contact.emails[Math.floor(Math.random() * data.contact.emails.length)] };
  await form.fillContact(contact);

  // 3. Dịch vụ (best-effort: chuyến không hỗ trợ thì bỏ qua).
  const addon = new BaggageSeatSelector(page);
  // Kế hoạch mua theo khách × chặng (em bé tự loại): all / random / none.
  const baggageMode = mode(data.services.baggage);
  const seatMode = mode(data.services.seat);
  const baggagePlan = buildServicePlan(passengers, legCount, baggageMode);
  const seatPlan = buildServicePlan(passengers, legCount, seatMode);
  opts.log(`kế hoạch hành lý (${baggageMode}): ${describePlan(baggagePlan, legCount)}`);
  opts.log(`kế hoạch ghế (${seatMode}): ${describePlan(seatPlan, legCount)}`);
  const baggage = await addon.selectBaggageByPlan(baggagePlan).catch(() => baggagePlan.map((e) => ({ ...e, selected: false, baggageInfo: "lỗi chọn hành lý" })));
  const seats = await addon.selectSeatsByPlan(seatPlan, legCount).catch(() => seatPlan.map((e) => ({ ...e, selected: false, seatNumber: "lỗi chọn ghế" })));
  const checkin = data.services.checkin ? await addon.selectCheckinOnline().catch(() => false) : false;
  const addonMode = addonModeOf(data);
  const addons = await new AddonProductsSelector(page).select(addonMode).catch((e: Error) => ({ available: [], picks: [], modalSubtotal: 0, errors: [e.message.split("\n")[0]] }));
  opts.log(`add-on (${addonMode}): ${describeAddons(addons)}${addons.errors.length ? ` · lỗi: ${addons.errors.join(" | ")}` : ""}`);
  const way = (leg: number) => (leg ? "về" : "đi");
  opts.log(`đã chọn: hành lý [${baggage.filter((b) => b.selected).map((b) => `${b.name} ${way(b.leg)} ${b.baggageInfo}`).join(", ")}] · ghế [${seats.filter((x) => x.selected).map((x) => `${x.name} ${way(x.leg)} ${x.seatNumber}`).join(", ")}] · check-in ${checkin}`);
  await shot("Trang hành khách — đã điền khách + dịch vụ", "passenger");

  // 4. Tạo order.
  const submit = await form.submitBookingDetailed();
  const label = `${route.from.code}${roundTrip ? "⇄" : "→"}${route.to.code} ${departureDate}${returnDate ? `/${returnDate}` : ""}`;
  if (submit.outcome !== "ok") {
    await shot(`Không tạo được order (${submit.outcome}) — màn hình lúc đó`, "submit-error", { screenshot: (o) => page.screenshot({ ...o, fullPage: false }) });
    const why = { sold_out: "hết chỗ lúc tạo order", blocked: "form chặn", rejected: "BE / hãng từ chối", timeout: "không rõ kết quả" }[submit.outcome];
    return { skipped: `${label}: ${why}${submit.messages.length ? ` — ${submit.messages.join(" | ")}` : ""}` };
  }
  const orderCode = form.getOrderCodeFromUrl();
  if (!orderCode) throw new Error("Không lấy được mã order từ URL sau khi tạo order");
  opts.log(`order ${orderCode}`);

  // 5. Trang thanh toán: panel giá trước khi chọn cổng (= giá đơn).
  const checkout = new CheckoutPage(page);
  await checkout.waitForLoaded();
  const panel = new PriceDetailPanel(page);
  await panel.waitForLoaded();
  const priceBeforeGateway = await panel.read().catch(() => null);
  await shot("Trang thanh toán — chi tiết giá (chưa chọn cổng)", "checkout", panel.panel);

  const snapshot: WebOrderSnapshot = {
    orderCode,
    flow: opts.pay ? "paid" : "order",
    route: { from: route.from.code, to: route.to.code },
    departureDate,
    returnDate,
    legCount,
    plans: { baggage: `${baggageMode}: ${describePlan(baggagePlan, legCount)}`, seat: `${seatMode}: ${describePlan(seatPlan, legCount)}` },
    airline: tracking.airlineNames?.join(", "),
    passengers,
    contact,
    baggage,
    seats,
    checkin,
    addons,
    priceBeforeGateway,
    priceWithGateway: null,
    screenshots,
  };
  if (!opts.pay) return { snapshot };

  // 6. Thanh toán OnePay (ATM / Internet Banking — thẻ test nội địa).
  await checkout.atmInternetBankingOption.scrollIntoViewIfNeeded();
  await checkout.atmInternetBankingOption.click();
  await page.waitForTimeout(600);
  snapshot.priceWithGateway = await panel.read().catch(() => null);
  snapshot.gateway = "ONEPAY (ATM / Internet Banking)";
  await shot("Trang thanh toán — đã chọn ATM / Internet Banking (có phí cổng)", "checkout-gateway", panel.panel);
  await checkout.payButton.click();
  await page.waitForURL(/onepay\.vn/, { timeout: 30_000 });
  const onepay = new OnePayGateway(page);
  await onepay.selectFirstBankIfShown();
  await onepay.fillCard(data.onePayTestCard);
  await onepay.confirmPayment();
  await onepay.enterOtpAndVerify(data.onePayTestOtp);
  snapshot.paymentResponseCode = new URL(page.url()).searchParams.get("vpc_TxnResponseCode");
  snapshot.paid = snapshot.paymentResponseCode === "0";
  await page.waitForLoadState("load").catch(() => {});
  await page.waitForTimeout(2000);
  await shot("Kết quả sau thanh toán", "payment-result");
  opts.log(`thanh toán: vpc_TxnResponseCode=${snapshot.paymentResponseCode}`);
  return { snapshot };
}

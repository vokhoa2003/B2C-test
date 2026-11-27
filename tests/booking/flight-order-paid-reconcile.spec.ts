import { test, expect } from "@playwright/test";
import path from "path";
import { loadTestData } from "../helpers/testDataLoader";
import { logBookingAttempt } from "../helpers/testStateStore";
import { BookingFlowData, applyEnvOverrides, bookOnce } from "../helpers/bookingFlow";
import { PortalOrderClient } from "../helpers/portalOrderClient";
import { ReconResult, reconcileOrder, worstOf, writeReconcileReport } from "../helpers/orderReconcile";
import { DEFAULT_ABROAD_PASSENGER_NAMES, DEFAULT_FOREIGN_NATIONALITIES, DEFAULT_PASSENGER_NAMES, DEFAULT_ROUTE_AIRPORTS } from "../helpers/randomPassenger";
import { ONEPAY_TEST_CARD, ONEPAY_TEST_OTP } from "../pages/flight/OnePayGateway";

/**
 * Đối soát PORTAL — luồng 2: TẠO ORDER + THANH TOÁN.
 *   web: search → chọn vé → điền khách + liên hệ → hành lý / ghế / check-in → tạo order → trang thanh toán
 *        (đọc "Chi tiết giá" trước + sau khi chọn cổng) → OnePay ATM / Internet Banking (thẻ test + OTP)
 *   portal: POST /orders/search/flatten/detail (Super Admin trong .env) — đợi tới khi PAID và đã gọi xuất vé (IPN về trễ)
 *   đối soát: như luồng 1 + phí cổng, trạng thái thanh toán, giao dịch ONEPAY, xuất vé / số vé, mua dịch vụ với hãng.
 * Mỗi order là 1 giao dịch thanh toán thật trên dev (thẻ test OnePay).
 * Report: .test-state/booking-reconcile/<thời điểm>-paid/report.html (bảng Web ↔ Portal + ảnh từng bước).
 * Chạy: yarn booking:paid [--orders N] [--headed]
 */

type SpecData = BookingFlowData & { maxOrdersPerRun: number };
const DATA = applyEnvOverrides(loadTestData<SpecData>(__filename, {
  maxOrdersPerRun: 1,
  maxSoldOutRetries: 3,
  routes: DEFAULT_ROUTE_AIRPORTS.filter((r) => r.isDomestic),
  domesticMinDays: 20,
  internationalMinDays: 40,
  paxCounts: null,
  maxRandomAdults: 2,
  passengerNames: DEFAULT_PASSENGER_NAMES,
  abroadPassengerNames: DEFAULT_ABROAD_PASSENGER_NAMES,
  foreignNationalities: DEFAULT_FOREIGN_NATIONALITIES,
  contact: { fullName: "VO PHAM DANG KHOA", phone: "935912495", emails: ["vophamdangkhoa.010103@gmail.com"] },
  services: { baggage: true, seat: true, checkin: true },
  onePayTestCard: ONEPAY_TEST_CARD,
  onePayTestOtp: ONEPAY_TEST_OTP,
}));

const env = process.env;
const ORDERS = Number(env.BOOKING_ORDERS || DATA.maxOrdersPerRun);
const RUN_DIR = env.BOOKING_RECONCILE_RUN_DIR || path.join(__dirname, "..", "..", ".test-state", "booking-reconcile", `${new Date().toISOString().replace(/[:.]/g, "-")}-paid`);
// Web đặt vé: BOOKING_WEB_URL → META_COMPARE_WEB_URL → BASE_URL (phải cùng môi trường với API portal).
const WEB_URL = (env.BOOKING_WEB_URL || env.META_COMPARE_WEB_URL || env.BASE_URL || "").replace(/\/+$/, "");
const TITLE = "Đối soát portal — tạo order + thanh toán OnePay";
test.use({ baseURL: WEB_URL, viewport: { width: 1440, height: 900 } });
test.describe.configure({ retries: 0 });

test(TITLE, async ({ page, request }) => {
  test.setTimeout(ORDERS * 12 * 60_000);
  const portal = new PortalOrderClient(request);
  const sameEnv = /dev/.test(WEB_URL) === /dev/.test(portal.apiUrl);
  console.log(`[booking-reconcile] web ${WEB_URL} · portal ${portal.apiUrl}${sameEnv ? "" : " ⚠ KHÁC môi trường"} · ${ORDERS} order · report ${RUN_DIR}`);
  expect(sameEnv, `Web (${WEB_URL}) và portal (${portal.apiUrl}) phải cùng môi trường — kiểm tra BOOKING_WEB_URL / SUPER_ADMIN_API_URL trong .env`).toBe(true);
  await portal.login();

  const results: ReconResult[] = [];
  for (let n = 0; n < ORDERS; n++) {
    await test.step(`Order ${n + 1}/${ORDERS}`, async () => {
      let snapshot;
      for (let retry = 0; retry < DATA.maxSoldOutRetries && !snapshot; retry++) {
        const attempt = await bookOnce(page, DATA, { pay: true, shotDir: path.join(RUN_DIR, `order-${n + 1}-try-${retry + 1}`), log: (m) => console.log(`  [order ${n + 1}] ${m}`) });
        if (attempt.skipped) console.log(`  [order ${n + 1}] bỏ qua: ${attempt.skipped} → đổi điều kiện`);
        snapshot = attempt.snapshot;
      }
      if (!snapshot) return void console.log(`  [order ${n + 1}] không đặt được sau ${DATA.maxSoldOutRetries} lần thử`);

      // IPN OnePay + xuất vé về trễ → đợi tới khi PAID và mọi vé đã gọi xuất (issued khác null), tối đa 2 phút.
      const { order, waitedMs } = await portal.waitFor(snapshot.orderCode, (o) => o.paymentStatus === "PAID" && (o.ticket ?? []).every((t) => t.issued !== null), 120_000);
      const result: ReconResult = order
        ? { snapshot, portal: order, waitedMs, checks: reconcileOrder(snapshot, order) }
        : { snapshot, portal: null, waitedMs, checks: [], error: `Portal không có đơn ${snapshot.orderCode} sau ${Math.round(waitedMs / 1000)}s` };
      results.push(result);
      const st = result.error ? "FAIL" : worstOf(result.checks);
      for (const c of result.checks.filter((c) => c.status === "FAIL" || c.status === "WARN")) console.log(`    ${c.status} [${c.group}] ${c.item}: web ${c.web} · portal ${c.portal}${c.note ? ` (${c.note})` : ""}`);
      console.log(`  [order ${n + 1}] ${snapshot.orderCode}: ${st} (${result.checks.filter((c) => c.status === "PASS").length}/${result.checks.length} khớp)`);
      logBookingAttempt({ fromCode: snapshot.route.from, toCode: snapshot.route.to, departureDate: snapshot.departureDate, orderCode: snapshot.orderCode, status: snapshot.paid ? "SUCCESS" : "FAILED", note: `đối soát portal (đã thanh toán): ${st}` });
      writeReconcileReport(RUN_DIR, results, TITLE);
    });
  }
  const file = writeReconcileReport(RUN_DIR, results, TITLE);
  console.log(`[booking-reconcile] Báo cáo: ${file}`);
  expect(results.length, "không tạo được order nào").toBeGreaterThan(0);
  expect.soft(results.filter((r) => r.error || worstOf(r.checks) === "FAIL").map((r) => r.snapshot.orderCode), "đơn lệch portal — xem report.html").toEqual([]);
});

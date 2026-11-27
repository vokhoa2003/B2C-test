import fs from "fs";
import path from "path";
import type { PriceBreakdown } from "../pages/flight/PriceDetailPanel";
import type { PlannedBaggageResult, PlannedSeatResult } from "../pages/flight/BaggageSeatSelector";
import type { PassengerInput, PassengerType } from "../pages/flight/PassengerFormPage";
import type { FlatOrder, FlatPassenger } from "./portalOrderClient";

/**
 * Đối soát 1 đơn: dữ liệu WEB lúc đặt (khách nhập, dịch vụ đã chọn, panel "Chi tiết giá" ở trang thanh toán)
 * ↔ PORTAL (API flatten — tests/helpers/portalOrderClient.ts). Công thức tiền của đơn theo BE (flatten-api.md §4.1):
 *   totalAmount = Σ legs[].totalAmount (giá hãng) + serviceAmount + feeAmount + transactionFeeAmount − discountAmount
 */

export type CheckStatus = "PASS" | "FAIL" | "WARN" | "INFO";
export type ReconCheck = { group: "Giá" | "Hành khách" | "Liên hệ" | "Dịch vụ" | "Chuyến bay" | "Thanh toán"; item: string; web: unknown; portal: unknown; status: CheckStatus; note?: string };

export type WebOrderSnapshot = {
  orderCode: string;
  flow: "order" | "paid";
  route: { from: string; to: string };
  departureDate: string;
  /** Khứ hồi: ngày về; legCount = 2. */
  returnDate?: string;
  legCount?: 1 | 2;
  /** Kế hoạch mua dịch vụ đã dùng (mô tả cho report). */
  plans?: { baggage: string; seat: string };
  airline?: string;
  passengers: { type: PassengerType; input: PassengerInput }[];
  contact: { fullName: string; phone: string; email: string };
  /** Hành lý / ghế theo kế hoạch khách × chặng (tests/helpers/servicePlan.ts). */
  baggage: PlannedBaggageResult[];
  seats: PlannedSeatResult[];
  checkin: boolean;
  /** Add-on mua kèm đã chọn (Fast Track, phòng chờ, đưa đón, bảo hiểm…). */
  addons?: AddonResult;
  /** Panel "Chi tiết giá" ở trang thanh toán: trước khi chọn cổng (giá đơn) và sau khi chọn cổng sẽ dùng (có phí cổng). */
  priceBeforeGateway: PriceBreakdown | null;
  priceWithGateway: PriceBreakdown | null;
  gateway?: string;
  paid?: boolean;
  paymentResponseCode?: string | null;
  screenshots: { label: string; file: string }[];
};

import type { AddonResult } from "../pages/flight/AddonProductsSelector";

export type ReconResult = { snapshot: WebOrderSnapshot; portal: FlatOrder | null; waitedMs: number; checks: ReconCheck[]; error?: string };

const near = (a: number | null | undefined, b: number | null | undefined, tol = 1) => a != null && b != null && Math.abs(a - b) <= tol;
const money = (v: unknown) => (typeof v === "number" ? Math.round(v).toLocaleString("vi-VN") : v == null || v === "" ? "—" : String(v));
const norm = (s: unknown) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/gi, "d").toUpperCase().replace(/\s+/g, " ").trim();
const digits = (s: unknown) => String(s ?? "").replace(/\D/g, "");
const sum = (xs: (number | null | undefined)[]) => xs.reduce<number>((t, x) => t + (Number(x) || 0), 0);

export function reconcileOrder(snap: WebOrderSnapshot, o: FlatOrder): ReconCheck[] {
  const out: ReconCheck[] = [];
  const add = (c: ReconCheck) => out.push(c);
  const eq = (group: ReconCheck["group"], item: string, web: unknown, portal: unknown, ok: boolean, note?: string, failStatus: CheckStatus = "FAIL") =>
    add({ group, item, web, portal, status: ok ? "PASS" : failStatus, note });

  // ---- Chuyến bay (chiều đi + chiều về nếu khứ hồi) ----
  const leg0 = o.legs[0];
  const legCount = snap.legCount ?? 1;
  eq("Chuyến bay", "số chặng", legCount === 2 ? "2 (khứ hồi)" : "1 (một chiều)", o.legs.length, o.legs.length === legCount);
  const expectLegs = [
    { from: snap.route.from, to: snap.route.to, date: snap.departureDate, label: "chiều đi" },
    ...(legCount === 2 && snap.returnDate ? [{ from: snap.route.to, to: snap.route.from, date: snap.returnDate, label: "chiều về" }] : []),
  ];
  expectLegs.forEach((e, i) => {
    const l = o.legs.find((x) => x.leg === i) ?? o.legs[i];
    eq("Chuyến bay", `${e.label}: chặng`, `${e.from}-${e.to}`, l ? `${l.startPoint}-${l.endPoint}` : null, !!l && l.startPoint === e.from && l.endPoint === e.to);
    eq("Chuyến bay", `${e.label}: ngày bay`, e.date, l?.flightDate ?? null, l?.flightDate === e.date);
  });
  add({ group: "Chuyến bay", item: "chuyến / hãng / PNR", web: snap.airline ?? "—", portal: o.legs.map((l) => `${l.flightNumber} (${l.system}) PNR ${l.pnrNumber ?? "—"}`).join(" · "), status: "INFO" });

  // ---- Giá (panel web trước khi chọn cổng ↔ portal) ----
  const p = snap.priceBeforeGateway;
  const airlineTotal = sum(o.legs.map((l) => l.totalAmount));
  const fareBy = (t: string) => sum(o.legs.flatMap((l) => l.passengers.filter((x) => x.paxType === t).map((x) => x.totalFare)));
  const totalTax = sum(o.legs.map((l) => l.totalTax));
  if (p) {
    for (const [label, web, type] of [["vé người lớn", p.adultTicket, "ADULT"], ["vé trẻ em", p.childTicket, "CHILD"], ["vé em bé", p.infantTicket, "INFANT"]] as const) {
      const portal = fareBy(type);
      if (web == null && !portal) continue;
      eq("Giá", label, money(web), money(portal), near(web, portal));
    }
    // "Thuế và phí" trên web: thuế hãng (+ phí xuất vé hệ thống nếu FE gộp vào dòng này).
    const taxOk = near(p.taxAndFee, totalTax) ? "thuế hãng" : near(p.taxAndFee, totalTax + o.feeAmount) ? "thuế hãng + phí hệ thống (feeAmount)" : null;
    eq("Giá", "thuế và phí", money(p.taxAndFee), `${money(totalTax)} thuế${o.feeAmount ? ` (+ ${money(o.feeAmount)} phí)` : ""}`, !!taxOk, taxOk ? `web = ${taxOk}` : undefined);
    eq("Giá", "hành lý ký gửi", money(p.baggageFee ?? 0), money(o.totalBaggage), near(p.baggageFee ?? 0, o.totalBaggage));
    eq("Giá", "chỗ ngồi", money(p.seatFee ?? 0), money(o.totalSeat), near(p.seatFee ?? 0, o.totalSeat));
    // totalCheckin của flatten tính 49.000 / khách / chặng (BE flatten-api.md §4.1) — đã gặp tính cả EM BÉ, trong khi
    // tiền thu thật (service CHECKIN, serviceAmount) chỉ NL + TE → so thêm với service[] để chỉ rõ bên nào sai.
    const checkinCharged = sum((o.service ?? []).filter((s) => s.serviceType === "CHECKIN").map((s) => s.serviceAmount));
    const checkinNote =
      near(p.checkinFee ?? 0, o.totalCheckin) ? undefined
      : o.service && near(p.checkinFee ?? 0, checkinCharged)
        ? `portal totalCheckin ≠ tiền thu thật: dịch vụ CHECKIN đã mua ${money(checkinCharged)} = web; totalCheckin = ${money(o.totalCheckin)} (49.000 × ${Math.round(o.totalCheckin / 49000)} khách — tính cả em bé?)`
        : undefined;
    eq("Giá", "check-in online", money(p.checkinFee ?? 0), money(o.totalCheckin), near(p.checkinFee ?? 0, o.totalCheckin), checkinNote);
    // Add-on: panel web "Dịch vụ mua kèm" ↔ Σ (đơn giá × số lượng) đã chọn trong popup; portal không có trường riêng → chỉ nằm trong serviceAmount.
    const addonPicked = sum((snap.addons?.picks ?? []).map((a) => a.amount));
    if (snap.addons?.picks.length || p.addonFee)
      eq("Giá", "add-on mua kèm (panel ↔ đã chọn)", money(p.addonFee ?? 0), `${money(addonPicked)} đã chọn`, near(p.addonFee ?? 0, addonPicked), "portal không có trường add-on riêng — kiểm qua serviceAmount bên dưới");
    const webServices = (p.baggageFee ?? 0) + (p.seatFee ?? 0) + (p.checkinFee ?? 0) + (p.addonFee ?? 0);
    const portalNoAddon = !!p.addonFee && near(webServices - (p.addonFee ?? 0), o.serviceAmount);
    eq("Giá", "tổng dịch vụ (serviceAmount = hành lý + ghế + check-in + add-on)", money(webServices), money(o.serviceAmount), near(webServices, o.serviceAmount),
      portalNoAddon ? `portal thiếu đúng phần add-on ${money(p.addonFee)} — đơn không ghi tiền add-on` : webServices === o.serviceAmount ? undefined : "lệch serviceAmount");
  }
  // Voucher tự áp (AUTO_APPLY): web hiện số giảm ước tính ngay ở trang thanh toán, nhưng đơn chỉ ghi voucher /
  // discountAmount khi THANH TOÁN → đơn chưa thanh toán: portal discount = 0 là đúng, so tổng web TRƯỚC voucher.
  const pendingVoucher = snap.flow === "order" && !!p?.discount && !o.discountAmount;
  if (p) {
    if (pendingVoucher) add({ group: "Giá", item: "giảm giá (voucher tự áp)", web: money(p.discount), portal: money(0), status: "INFO", note: "web ước tính voucher tự áp; đơn chỉ ghi voucher khi thanh toán" });
    else eq("Giá", "giảm giá", money(p.discount ?? 0), `${money(o.discountAmount)}${o.voucherCode ? ` (${o.voucherCode})` : ""}`, near(p.discount ?? 0, o.discountAmount));
  } else add({ group: "Giá", item: "panel giá web", web: "không đọc được", portal: "—", status: "WARN" });

  // Tổng tiền: web (có phí cổng nếu đã chọn cổng) ↔ portal totalAmount; công thức BE của portal.
  const webTotal = snap.flow === "paid" ? snap.priceWithGateway?.total ?? null : p?.total == null ? null : p.total + (pendingVoucher ? p.discount ?? 0 : 0);
  if (snap.flow === "paid") eq("Giá", "phí cổng thanh toán", money(snap.priceWithGateway?.paymentGatewayFee ?? 0), money(o.transactionFeeAmount), near(snap.priceWithGateway?.paymentGatewayFee ?? 0, o.transactionFeeAmount));
  eq("Giá", `tổng tiền${snap.flow === "paid" ? " (gồm phí cổng)" : pendingVoucher ? " (web trước voucher)" : ""}`, pendingVoucher ? `${money(p!.total)} + ${money(p!.discount)} = ${money(webTotal)}` : money(webTotal), money(o.totalAmount), near(webTotal, Math.round(o.totalAmount)));
  const formula = airlineTotal + o.serviceAmount + o.feeAmount + o.transactionFeeAmount - o.discountAmount;
  eq("Giá", "công thức portal: giá hãng + dịch vụ + phí + phí cổng − giảm", `${money(airlineTotal)} + ${money(o.serviceAmount)} + ${money(o.feeAmount)} + ${money(o.transactionFeeAmount)} − ${money(o.discountAmount)} = ${money(formula)}`, money(o.totalAmount), near(formula, o.totalAmount));

  // ---- Hành khách (theo thứ tự form: NL → TE → EB) ----
  const paxes: FlatPassenger[] = leg0?.passengers ?? [];
  eq("Hành khách", "số khách", snap.passengers.length, paxes.length, snap.passengers.length === paxes.length);
  snap.passengers.forEach(({ type, input }, i) => {
    const x = paxes.find((q) => q.paxIndex === i) ?? paxes[i];
    const who = `khách ${i + 1} (${type})`;
    if (!x) return eq("Hành khách", who, `${input.lastName} ${input.firstName}`, "không có", false);
    eq("Hành khách", `${who}: họ tên`, `${input.lastName} ${input.firstName}`, x.paxName, norm(x.paxName) === norm(`${input.lastName} ${input.firstName}`));
    eq("Hành khách", `${who}: loại khách`, type, x.paxType, x.paxType === type);
    const dob = `${input.dob.year}-${input.dob.month}-${input.dob.day}`;
    eq("Hành khách", `${who}: ngày sinh`, dob, x.birthday, String(x.birthday ?? "").slice(0, 10) === dob);
    eq("Hành khách", `${who}: danh xưng`, type === "ADULT" ? "Ông" : "Bé trai", x.gender === true ? "nam" : x.gender === false ? "nữ" : "—", x.gender === true);
    if (input.documentNumber) {
      const doc = x.documentInfo?.[0]?.documentCode;
      if (!doc) add({ group: "Hành khách", item: `${who}: giấy tờ`, web: input.documentNumber, portal: "—", status: "INFO", note: "web không hiện ô giấy tờ cho hãng này (không gửi lên)" });
      else eq("Hành khách", `${who}: số giấy tờ (${x.documentInfo[0].documentType ?? ""})`, input.documentNumber, doc, doc === input.documentNumber);
      if (doc && input.documentExpiry && x.documentInfo[0].documentExpiry) {
        const exp = `${input.documentExpiry.year}-${input.documentExpiry.month}-${input.documentExpiry.day}`;
        eq("Hành khách", `${who}: hạn giấy tờ`, exp, x.documentInfo[0].documentExpiry, String(x.documentInfo[0].documentExpiry).slice(0, 10) === exp);
      }
    }
    if (input.nationality) add({ group: "Hành khách", item: `${who}: quốc tịch`, web: input.nationality, portal: x.nationality ?? x.documentInfo?.[0]?.nationality ?? "—", status: "INFO", note: "web chọn theo tên nước, portal lưu mã ISO" });
    // Giá khách ở mọi chặng.
    const fare = sum(o.legs.map((l) => (l.passengers.find((q) => q.paxIndex === x.paxIndex) ?? l.passengers[i])?.totalFare));
    const tax = sum(o.legs.map((l) => (l.passengers.find((q) => q.paxIndex === x.paxIndex) ?? l.passengers[i])?.totalTax));
    add({ group: "Hành khách", item: `${who}: giá vé + thuế (portal)`, web: "—", portal: `${money(fare)} + ${money(tax)} = ${money(fare + tax)}`, status: "INFO" });
  });

  // ---- Liên hệ ----
  const c = o.contact;
  eq("Liên hệ", "họ tên", snap.contact.fullName, c ? `${c.lastName} ${c.firstName}` : null, !!c && norm(`${c.lastName} ${c.firstName}`) === norm(snap.contact.fullName));
  eq("Liên hệ", "số điện thoại", snap.contact.phone, c ? `${c.area ?? ""} ${c.phone}` : null, !!c && digits(c.phone).replace(/^0+/, "").endsWith(digits(snap.contact.phone).replace(/^0+/, "")));
  eq("Liên hệ", "email", snap.contact.email, c?.email ?? null, !!c && c.email?.toLowerCase() === snap.contact.email.toLowerCase());

  // ---- Dịch vụ: từng khách × từng chặng (kế hoạch web ↔ legs[chặng].passengers[khách] của portal) ----
  if (snap.plans) add({ group: "Dịch vụ", item: "kế hoạch mua", web: `hành lý ${snap.plans.baggage} · ghế ${snap.plans.seat}`, portal: "—", status: "INFO" });
  const legName = (leg: number) => (leg ? "chiều về" : "chiều đi");
  const portalPax = (leg: number, name: string) => {
    const l = o.legs.find((x) => x.leg === leg) ?? o.legs[leg];
    return l?.passengers.find((x) => norm(x.paxName) === norm(name));
  };
  const kg = (v: unknown) => (String(v ?? "").match(/(\d+)\s*kg/i) ?? [])[1] ?? (String(v ?? "").match(/^\s*(\d+)\s*$/) ?? [])[1];
  const portalBagKeys = new Set<string>();
  for (const b of snap.baggage) {
    const x = portalPax(b.leg, b.name);
    const items = x?.baggage ?? [];
    const who = `hành lý · ${b.name} · ${legName(b.leg)}`;
    if (!b.selected) {
      add({ group: "Dịch vụ", item: who, web: `không mua được (${b.baggageInfo})`, portal: items.length ? items.map((i) => `${i.detail} ${money(i.price)}`).join(", ") : "không có", status: items.length ? "FAIL" : "INFO" });
      continue;
    }
    items.forEach((_, k) => portalBagKeys.add(`${b.leg}|${norm(b.name)}|${k}`));
    eq("Dịch vụ", who, b.baggageInfo, items.length ? items.map((i) => `${i.detail} ${money(i.price)}`).join(", ") : "không có", items.length === 1 && kg(items[0].detail) === kg(b.baggageInfo));
  }
  // Portal có hành lý mà web không mua (ngoài kế hoạch) → lệch.
  for (const l of o.legs)
    for (const x of l.passengers)
      (x.baggage ?? []).forEach((i, k) => {
        if (!snap.baggage.some((b) => b.selected && b.leg === l.leg && norm(b.name) === norm(x.paxName)))
          add({ group: "Dịch vụ", item: `hành lý ngoài kế hoạch · ${x.paxName} · ${legName(l.leg)}`, web: "không mua", portal: `${i.detail} ${money(i.price)}`, status: "FAIL" });
      });
  for (const st of snap.seats) {
    const x = portalPax(st.leg, st.name);
    const items = x?.seats ?? [];
    const who = `ghế · ${st.name} · ${legName(st.leg)}`;
    if (!st.selected) {
      add({ group: "Dịch vụ", item: who, web: `không chọn được (${st.seatNumber})`, portal: items.length ? items.map((i) => i.detail).join(", ") : "không có", status: items.length ? "WARN" : "INFO" });
      continue;
    }
    const got = items.map((i) => String(i.detail ?? "").toUpperCase());
    eq("Dịch vụ", who, st.seatNumber, got.join(", ") || "không có", got.length === 1 && got[0] === st.seatNumber.toUpperCase(), got.length ? undefined : "web báo đã chọn nhưng đơn không có ghế (web không giữ ghế này?)", got.length ? "FAIL" : "WARN");
  }
  for (const l of o.legs)
    for (const x of l.passengers)
      for (const i of x.seats ?? [])
        if (!snap.seats.some((st) => st.selected && st.leg === l.leg && norm(st.name) === norm(x.paxName)))
          add({ group: "Dịch vụ", item: `ghế ngoài kế hoạch · ${x.paxName} · ${legName(l.leg)}`, web: "không chọn", portal: String(i.detail), status: "FAIL" });
  if (snap.addons) {
    const portalAddon = (o.service ?? []).filter((s) => /ADDON/i.test(`${s.serviceType} ${s.serviceCode}`));
    add({ group: "Dịch vụ", item: "add-on mua kèm (web)", web: snap.addons.picks.length ? snap.addons.picks.map((a) => `${a.product} · ${a.packageName} × ${a.quantity} = ${money(a.amount)}`).join("; ") : "không mua", portal: portalAddon.length ? portalAddon.map((s) => `${s.value ?? s.serviceCode} ${money(s.serviceAmount)} ${s.status ?? ""}`).join("; ") : "service[] không có dòng ADDON", status: snap.addons.picks.length && !portalAddon.length ? "WARN" : "INFO", note: snap.addons.picks.length && !portalAddon.length ? "đơn không lưu chi tiết add-on (README addon cms: tích hợp order làm sau) — chỉ đối được tổng qua serviceAmount" : snap.addons.errors.length ? `lỗi chọn: ${snap.addons.errors.join(" | ")}` : undefined });
  }
  eq("Dịch vụ", "check-in online", snap.checkin ? "có" : "không", o.isCheckin ? `có (${money(o.totalCheckin)})` : "không", snap.checkin === o.isCheckin);
  for (const s of o.service ?? []) {
    const st: CheckStatus = s.status === "CONFIRM" ? "PASS" : s.status === "FAIL" ? "FAIL" : snap.flow === "paid" ? "WARN" : "INFO";
    add({ group: "Dịch vụ", item: `mua với hãng: ${s.serviceType} ${s.value ?? s.serviceCode ?? ""} · ${s.paxName ?? ""} ${s.route ?? ""}`, web: "—", portal: `${s.status ?? "—"} · ${money(s.serviceAmount)}${s.serviceFee ? ` (phí ${money(s.serviceFee)})` : ""}`, status: st, note: s.status === "PENDING" ? (snap.flow === "paid" ? "đã thanh toán nhưng dịch vụ chưa mua xong với hãng" : "chưa thanh toán → chưa mua với hãng") : undefined });
  }

  // ---- Thanh toán ----
  if (snap.flow === "paid") {
    eq("Thanh toán", "kết quả OnePay", "Approved (vpc_TxnResponseCode=0)", snap.paymentResponseCode ?? "—", snap.paymentResponseCode === "0");
    eq("Thanh toán", "trạng thái thanh toán", "PAID", o.paymentStatus, o.paymentStatus === "PAID");
    const t = o.transaction?.[0];
    eq("Thanh toán", "giao dịch", `${snap.gateway ?? "ONEPAY"}`, t ? `${t.paymentGateway} · ${t.paymentMethod} · ${t.txnStatus}` : "—", !!t && t.paymentGateway === "ONEPAY" && t.txnStatus === "PAID");
    for (const tk of o.ticket ?? []) {
      eq("Thanh toán", `vé ${tk.pnrNumber ?? tk.ticketCode}`, "đã xuất", `${tk.ticketStatus ?? "—"} · issued=${tk.issued}${tk.error ? ` · lỗi ${JSON.stringify(tk.error)}` : ""}`, tk.issued === true && !tk.error, tk.issued === null ? "chưa gọi xuất vé (có thể đang xử lý)" : undefined, tk.error ? "FAIL" : "WARN");
    }
    const noNumber = paxes.filter((x) => !x.ticketNumber).length;
    eq("Thanh toán", "số vé từng khách", `${paxes.length} khách`, `${paxes.length - noNumber}/${paxes.length} có số vé`, noNumber === 0, noNumber ? "chưa có số vé (xuất vé trễ / lỗi)" : undefined, "WARN");
  } else {
    add({ group: "Thanh toán", item: "trạng thái (chưa thanh toán)", web: "chưa thanh toán", portal: `${o.paymentStatus} · ${o.orderStatus} · ${o.bookingStatus}`, status: o.paymentStatus === "PAID" ? "FAIL" : "PASS" });
  }
  return out;
}

const esc = (v: unknown) => String(v ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]!);
const RANK: Record<CheckStatus, number> = { FAIL: 3, WARN: 2, INFO: 1, PASS: 0 };
export const worstOf = (cs: { status: CheckStatus }[]): CheckStatus => cs.reduce<CheckStatus>((w, c) => (RANK[c.status] > RANK[w] ? c.status : w), "PASS");

export function writeReconcileReport(dir: string, results: ReconResult[], title: string): string {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(results, null, 1));
  const rel = (f: string) => path.relative(dir, f).split(path.sep).join("/");
  const sections = results
    .map((r) => {
      const s = r.snapshot;
      const st = r.error ? "FAIL" : worstOf(r.checks);
      const groups = [...new Set(r.checks.map((c) => c.group))];
      const tables = groups
        .map((g) => {
          const rows = r.checks
            .filter((c) => c.group === g)
            .map((c) => `<tr class="${c.status}"><td>${esc(c.item)}</td><td>${esc(c.web)}</td><td>${esc(c.portal)}</td><td><span class="b ${c.status}">${c.status}</span>${c.note ? ` <span class="muted">${esc(c.note)}</span>` : ""}</td></tr>`)
            .join("");
          return `<h3>${g}</h3><div class="wrap"><table><tr><th>Hạng mục</th><th>Web (lúc đặt)</th><th>Portal (flatten)</th><th>Kết quả</th></tr>${rows}</table></div>`;
        })
        .join("");
      const shots = s.screenshots.length ? `<h3>Ảnh màn hình</h3><div class="shots">${s.screenshots.map((x) => `<figure><figcaption>${esc(x.label)}</figcaption><img src="${esc(rel(x.file))}" alt="${esc(x.label)}" loading="lazy"></figure>`).join("")}</div>` : "";
      const pax = s.passengers.map((p) => `${p.type} ${p.input.lastName} ${p.input.firstName}`).join(" · ");
      return `<details ${st === "PASS" || st === "INFO" ? "" : "open"}><summary><span class="b ${st}">${st}</span> ${esc(s.orderCode)} · ${esc(s.route.from)}${s.returnDate ? "⇄" : "→"}${esc(s.route.to)} ${esc(s.departureDate)}${s.returnDate ? ` / ${esc(s.returnDate)}` : ""} · ${esc(s.airline ?? "")} · ${s.flow === "paid" ? "đã thanh toán" : "chưa thanh toán"} <span class="muted">· ${esc(pax)}${r.portal ? ` · portal: ${esc(r.portal.paymentStatus)} / ${esc(r.portal.orderStatus)} / ${esc(r.portal.bookingStatus)} (đợi ${Math.round(r.waitedMs / 1000)}s)` : ""}</span></summary>${r.error ? `<p class="FAIL">${esc(r.error)}</p>` : ""}${tables}${shots}</details>`;
    })
    .join("");
  const count = (st: CheckStatus) => results.filter((r) => (r.error ? "FAIL" : worstOf(r.checks)) === st).length;
  const html = `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>
:root{--bg:#f6f7f9;--card:#fff;--fg:#1d2433;--muted:#667085;--line:#e4e7ec;--pass:#067647;--fail:#b42318;--warn:#b54708;--info:#475467;--failbg:#fdecec;--warnbg:#fff4e5}
@media (prefers-color-scheme:dark){:root{--bg:#111418;--card:#1a1f26;--fg:#e6e8ee;--muted:#98a2b3;--line:#2c333d;--pass:#47cd89;--fail:#f97066;--warn:#fdb022;--info:#98a2b3;--failbg:#2d1517;--warnbg:#2b2112}}
*{box-sizing:border-box}body{background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;padding:16px}
h1{font-size:20px;margin:0 0 4px}h3{font-size:14px;margin:12px 0 4px}.muted{color:var(--muted);font-weight:normal}
details{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:8px 12px;margin:10px 0}summary{cursor:pointer;font-weight:600}
.wrap{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:13px}th,td{border-bottom:1px solid var(--line);padding:4px 8px;text-align:left;vertical-align:top}th{color:var(--muted);font-size:12px}
tr.FAIL{background:var(--failbg)}tr.WARN{background:var(--warnbg)}.b{display:inline-block;font-size:11px;font-weight:700;border-radius:4px;padding:0 6px;border:1px solid currentColor}
.PASS{color:var(--pass)}.FAIL{color:var(--fail)}.WARN{color:var(--warn)}.INFO{color:var(--info)}
.shots{display:flex;flex-wrap:wrap;gap:10px}figure{margin:0;max-width:min(100%,720px)}figcaption{font-size:12px;color:var(--muted)}img{display:block;max-width:100%;border:1px solid var(--line);border-radius:6px}
</style></head><body><h1>${esc(title)}</h1><p class="muted">${new Date().toLocaleString("vi-VN")} · ${results.length} đơn · <span class="PASS">${count("PASS") + count("INFO")} khớp</span> · <span class="WARN">${count("WARN")} cảnh báo</span> · <span class="FAIL">${count("FAIL")} lệch</span> — Web = dữ liệu nhập / panel "Chi tiết giá" lúc đặt; Portal = POST /orders/search/flatten/detail</p>${sections}</body></html>`;
  const file = path.join(dir, "report.html");
  fs.writeFileSync(file, html);
  return file;
}

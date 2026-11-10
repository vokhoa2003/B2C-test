import { createDecipheriv, createHash } from "crypto";
import { APIRequestContext } from "@playwright/test";
import { fmt, type HotelRoom, type PriceStep } from "./hotelPricing";

/**
 * Kiểm tra phí system HOTEL mà CMS cộng vào giá trước khi trả cho đối tác (traveleasy-cms, nhánh main):
 *   src/modules/hotel/hotel.service.ts            — getSystemHotelFeeConfigs, applyHotelFeesToSearchDetail,
 *                                                    calculateSystemFeePerRoomNight, applyHotelFees
 *   src/modules/hotel/hotel-price-token.service.ts — priceToken AES-256-GCM
 *
 * - Phí nằm trong policy HOTEL ACTIVE của clientId `system`; mỗi dòng feeConfig có `clientId` của đối tác.
 *   Search của đối tác chỉ cộng các dòng khớp clientId và `isActive !== false`.
 * - Detail: phí tính 1 lần / hạng phòng trên `rate.exclusive` của NCC, cộng vào cả exclusive lẫn inclusive của
 *   rate, perRoomPerNightRate, dailyRate (× phòng), totalPayment (× phòng × đêm). Mỗi phòng có `priceToken`
 *   chứa giá gốc NCC (`orig` = rate.inclusive) và phí 1 phòng 1 đêm (`fee`).
 * - List không có priceToken nên không lấy lại được giá gốc NCC → chỉ kiểm ở detail.
 *
 * Tool dùng token super admin đọc policy system, lấy secret giải mã priceToken, rồi tự tính lại phí từ feeConfig
 * để so với phí trong token và giá BE trả.
 */

const SYSTEM_CLIENT_ID = "system";
const CANCELLATION_METHOD = "ORIGINAL_CANCELLATION_FEE";
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
/** Phí có thể lẻ (PERCENT không làm tròn) → so sánh với sai số nhỏ. */
const EPSILON = 0.01;

export type SystemFeeLine = {
  clientId?: string;
  unitType: string;
  amount: number;
  calculationMethod?: string;
  operation?: string;
  currency?: string;
  minFee?: number;
  maxFee?: number;
  roundUp?: boolean;
  roundDown?: boolean;
  isActive?: boolean;
  priceTokenSecret?: string;
  priceTokenTtlSeconds?: number;
  /** Tool gắn thêm: tên policy system chứa dòng này. */
  policyName?: string;
};

export type PriceTokenPayload = { v: number; cid: string; sid: string; hid: string; bid: string; rooms: number; nights: number; orig: number; fee: number; exp: number };

export type SystemFeeStatus = "KHỚP" | "LỆCH" | "KHÔNG ÁP" | "THIẾU DỮ LIỆU";

export type SystemFeeCheck = {
  status: SystemFeeStatus;
  note: string;
  clientId?: string;
  rooms?: number;
  nights?: number;
  /** Giá NCC 1 phòng 1 đêm (rate, trước phí system). */
  supplier?: { exclusive: number; inclusive: number };
  tokenFee?: number;
  expectedFee?: number;
  /** rate.inclusive BE trả cho đối tác. */
  beInclusive?: number;
  tokenExpired?: boolean;
  lines: string[];
  steps: PriceStep[];
};

/** Bản sao dòng phí bỏ secret — để in báo cáo / ghi raw.json. */
export const sanitizeLine = ({ priceTokenSecret, ...line }: SystemFeeLine) => ({ ...line, hasPriceTokenSecret: !!priceTokenSecret?.trim() });

export function describeLine(l: SystemFeeLine): string {
  const value = l.unitType === "PERCENT" ? `${l.amount}%` : fmt(l.amount);
  const extra = [
    l.minFee ? `min ${fmt(l.minFee)}` : "",
    l.maxFee ? `max ${fmt(l.maxFee)}` : "",
    l.roundUp ? "làm tròn lên" : "",
    l.roundDown ? "làm tròn xuống" : "",
    l.isActive === false ? "TẮT" : "",
  ].filter(Boolean);
  return `${l.unitType} ${value} ${l.calculationMethod ?? "(không có method)"}${l.operation && l.operation !== "ADD" ? ` ${l.operation}` : ""}${extra.length ? ` (${extra.join(", ")})` : ""}`;
}

/** Mọi dòng phí trong các policy HOTEL ACTIVE của `system` (POST /pricing/markup-rules/list, cần quyền markup_rule:view). */
export async function fetchSystemHotelFeeLines(request: APIRequestContext, baseUrl: string, adminToken: string, timeout: number): Promise<SystemFeeLine[]> {
  // Cùng tham số CMS dùng khi search (getFeePolicies): ACTIVE, HOTEL, desc theo createdAt, tối đa 50.
  const res = await request.post(`${baseUrl}/pricing/markup-rules/list`, {
    data: { clientId: SYSTEM_CLIENT_ID, productType: "HOTEL", status: "ACTIVE", sortOrder: "desc", limit: 50, page: 1 },
    headers: { Authorization: `Bearer ${adminToken}`, accept: "application/json" },
    timeout,
  });
  const json = await res.json().catch(() => ({}));
  const policies = json?.markupRules ?? json?.data?.markupRules ?? json?.data ?? json?.records;
  if (res.status() >= 400 || !Array.isArray(policies)) {
    throw new Error(`Đọc policy system thất bại (HTTP ${res.status()}): ${json?.message ?? JSON.stringify(json).slice(0, 200)}`);
  }
  return policies
    .filter((p: { productType?: string }) => p?.productType === "HOTEL")
    .flatMap((p: { name?: string; feeConfigs?: unknown }) =>
      (Array.isArray(p.feeConfigs) ? p.feeConfigs.flat() : []).map((c: SystemFeeLine) => ({ ...c, policyName: p.name }))
    );
}

/** clientId trong JWT của đối tác (không xác thực chữ ký — chỉ để biết đối tác nào). */
export function jwtClientId(token: string): string | undefined {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    // Cùng thứ tự claim với tms_user extractClientIdFromJwt.
    return payload?.clientId ?? payload?.client_id ?? payload?.companyCode ?? payload?.company_code ?? payload?.cid ?? undefined;
  } catch {
    return undefined;
  }
}

export function peekTokenClientId(token: string): string {
  return Buffer.from(String(token).split(".")[0] ?? "", "base64url").toString("utf8");
}

/** HotelPriceTokenService.read (bỏ kiểm hạn — tool chỉ đọc). Sai secret / token hỏng → throw. */
export function readPriceToken(token: string, secret: string): PriceTokenPayload {
  const [prefix, body] = String(token).split(".");
  const cid = Buffer.from(prefix ?? "", "base64url").toString("utf8");
  const raw = Buffer.from(body ?? "", "base64url");
  if (!cid || raw.length <= IV_LENGTH + AUTH_TAG_LENGTH) throw new Error("priceToken sai định dạng");
  const decipher = createDecipheriv("aes-256-gcm", createHash("sha256").update(secret).digest(), raw.subarray(0, IV_LENGTH), { authTagLength: AUTH_TAG_LENGTH });
  decipher.setAAD(Buffer.from(cid, "utf8"));
  decipher.setAuthTag(raw.subarray(IV_LENGTH, IV_LENGTH + AUTH_TAG_LENGTH));
  const content = JSON.parse(Buffer.concat([decipher.update(raw.subarray(IV_LENGTH + AUTH_TAG_LENGTH)), decipher.final()]).toString("utf8"));
  if (content?.v !== 1 || content.cid !== cid) throw new Error("priceToken không đúng phiên bản / clientId");
  return content;
}

/** HotelService.resolveRoomStay: đêm = số dailyRate, phòng suy từ totalPayment ≈ rate × phòng × đêm. */
export function resolveRoomStay(room: HotelRoom, requestedRooms: number): { rooms: number; nights: number } {
  const nights = Array.isArray(room.dailyRate) && room.dailyRate.length > 0 ? room.dailyRate.length : 1;
  const total = Number(room.totalPayment?.inclusive);
  const unit = Number(room.rate?.inclusive);
  const derived = Number.isFinite(total) && Number.isFinite(unit) && unit > 0 ? Math.round(total / (unit * nights)) : NaN;
  return { rooms: Number.isFinite(derived) && derived >= 1 ? derived : Math.max(1, requestedRooms || 1), nights };
}

/** HotelService.roundHotelPrice. */
function roundHotelPrice(value: number, line: SystemFeeLine): number {
  const up = line.roundUp === true;
  const down = line.roundDown === true;
  if (up && !down) return Math.ceil(value - 1e-9);
  if (down && !up) return Math.floor(value + 1e-9);
  return value;
}

/** HotelService.applyHotelFees: cộng dồn từng dòng (PERCENT tính trên giá đang cộng dồn), kẹp min/max, làm tròn. */
function applyHotelFees(value: number, lines: SystemFeeLine[]): number {
  let result = value;
  for (const line of lines) {
    const amount = Number(line.amount);
    if (!Number.isFinite(amount) || amount < 0) throw new Error(`amount không hợp lệ: ${line.amount}`);
    let fee: number;
    if (line.unitType === "PERCENT") fee = result * (amount / 100);
    else if (line.unitType === "FIXED") fee = amount;
    else throw new Error(`unitType không hỗ trợ: ${line.unitType}`);
    const minFee = Number(line.minFee);
    if (Number.isFinite(minFee) && minFee > 0) fee = Math.max(fee, minFee);
    const maxFee = Number(line.maxFee);
    if (Number.isFinite(maxFee) && maxFee > 0) fee = Math.min(fee, maxFee);
    switch (line.operation) {
      case "ADD":
        result += fee;
        break;
      case "SUBTRACT":
        result -= fee;
        break;
      case "MULTIPLY":
        result *= fee;
        break;
      case "DIVIDE":
        if (fee === 0) throw new Error("chia cho 0");
        result /= fee;
        break;
      default:
        // CMS throw → search lỗi; tool báo lại thay vì đoán.
        throw new Error(`operation không hỗ trợ: ${line.operation}`);
    }
    result = roundHotelPrice(result, line);
    if (result < 0) return value;
  }
  return result;
}

/** HotelService.calculateSystemFeePerRoomNight: đổi FIXED / min / max về 1 phòng 1 đêm theo calculationMethod. */
export function calcSystemFeePerRoomNight(unitBase: number, lines: SystemFeeLine[], rooms: number, nights: number): number {
  const R = Math.max(1, rooms || 1);
  const N = Math.max(1, nights || 1);
  const scaled = lines
    .filter((l) => l.calculationMethod !== CANCELLATION_METHOD)
    .map((l) => {
      const divisor = l.calculationMethod === "PER_BOOKING" ? R * N : l.calculationMethod === "PER_ROOM" ? N : 1;
      if (divisor === 1) return l;
      return {
        ...l,
        amount: l.unitType === "FIXED" ? Number(l.amount) / divisor : l.amount,
        minFee: Number(l.minFee) > 0 ? Number(l.minFee) / divisor : l.minFee,
        maxFee: Number(l.maxFee) > 0 ? Number(l.maxFee) / divisor : l.maxFee,
      };
    });
  if (!scaled.length) return 0;
  return applyHotelFees(unitBase, scaled) - unitBase;
}

/** Bản sao phòng có giá cộng thêm `delta` / phòng / đêm vào rate & perRoomPerNightRate (như CMS addToRatePrice). */
export function shiftRoomPrice(room: HotelRoom, delta: number, rooms: number, nights: number): HotelRoom {
  const add = <T extends { exclusive: number; inclusive: number } | undefined>(r: T, amount: number): T =>
    r ? { ...r, exclusive: Number(r.exclusive) + amount, inclusive: Number(r.inclusive) + amount } : r;
  return {
    ...room,
    rate: add(room.rate, delta),
    perRoomPerNightRate: add(room.perRoomPerNightRate, delta),
    totalPayment: add(room.totalPayment, delta * rooms * nights),
  };
}

const same = (a: number, b: number) => Math.abs(a - b) < EPSILON;

// ───────────────────── So với root (giá gốc, không cấu hình phí) ─────────────────────

/**
 * Root = search BE bằng token không có dòng phí system (giá NCC thô), gọi cùng lúc với token đối tác.
 * Kỳ vọng của đối tác = root + phí system tính từ feeConfig. Hai lần gọi là 2 lần search NCC riêng nên giá sống
 * có thể đổi giữa chúng; ở detail, priceToken (giá NCC đối tác thực nhận) cho biết lệch do giá sống hay do phí.
 */
export type RootCheck = {
  status: SystemFeeStatus;
  note: string;
  rootPrice?: number;
  expectedFee?: number;
  expectedPrice?: number;
  partnerPrice?: number;
  /** Đối tác − root: phí BE thực cộng (nếu giá NCC 2 lần gọi như nhau). */
  actualDelta?: number;
  /** Phòng / record root đã cộng phí kỳ vọng — để tính giá FE kỳ vọng. */
  expected?: unknown;
};

const roomKey = (r: HotelRoom & { ratePlanId?: unknown; paymentModel?: unknown }) => `${r.roomId}|${r.ratePlanId ?? ""}|${r.paymentModel ?? ""}`;

/** Phòng root tương ứng: cùng blockId (ổn định giữa các lần gọi detail), không có thì cùng roomId + ratePlanId + paymentModel. */
export function matchRootRoom(room: HotelRoom, rootRooms: HotelRoom[]): HotelRoom | undefined {
  return rootRooms.find((r) => r.blockId && r.blockId === room.blockId) ?? rootRooms.find((r) => roomKey(r) === roomKey(room));
}

/** List: CMS cộng phí (tính trên basePrice NCC, phòng/đêm theo request) vào basePrice, setTotalPrice, basePriceBeforePromo. */
export function checkListAgainstRoot(
  partner: { basePrice?: number | null; setTotalPrice?: number | null; basePriceBeforePromo?: number | null },
  root: { basePrice?: number | null; setTotalPrice?: number | null; basePriceBeforePromo?: number | null } | undefined,
  lines: SystemFeeLine[] | null,
  rooms: number,
  nights: number
): RootCheck {
  if (!root) return { status: "THIẾU DỮ LIỆU", note: "Root không trả khách sạn này" };
  const rootBase = Number(root.basePrice ?? root.setTotalPrice);
  const partnerBase = Number(partner.basePrice ?? partner.setTotalPrice);
  if (!Number.isFinite(rootBase) || !Number.isFinite(partnerBase)) return { status: "THIẾU DỮ LIỆU", note: "Thiếu basePrice ở root hoặc đối tác" };
  const actualDelta = partnerBase - rootBase;
  const base = { rootPrice: rootBase, partnerPrice: partnerBase, actualDelta };
  if (lines === null) return { ...base, status: "THIẾU DỮ LIỆU", note: `Đối tác − root = ${fmt(actualDelta)}; thiếu token super admin nên chưa biết phí kỳ vọng` };
  let expectedFee: number;
  try {
    expectedFee = lines.length ? calcSystemFeePerRoomNight(rootBase, lines, rooms, nights) : 0;
  } catch (err) {
    return { ...base, status: "LỆCH", note: `Không tính được phí từ feeConfig: ${(err as Error).message}` };
  }
  const shift = (v: number | null | undefined) => (v != null && Number.isFinite(Number(v)) ? Number(v) + expectedFee : v);
  const expected = { ...root, basePrice: shift(root.basePrice), setTotalPrice: shift(root.setTotalPrice), basePriceBeforePromo: shift(root.basePriceBeforePromo) };
  const expectedPrice = rootBase + expectedFee;
  const ok = same(partnerBase, expectedPrice) && same(Number(partner.setTotalPrice ?? 0), Number(expected.setTotalPrice ?? 0));
  return {
    ...base,
    expectedFee,
    expectedPrice,
    expected,
    status: ok ? (lines.length ? "KHỚP" : "KHÔNG ÁP") : "LỆCH",
    note: ok
      ? lines.length
        ? `basePrice = root ${fmt(rootBase)} + phí ${fmt(expectedFee)}`
        : "Không có phí system, đối tác = root"
      : `basePrice đối tác ${fmt(partnerBase)} ≠ root ${fmt(rootBase)} + phí ${fmt(expectedFee)} = ${fmt(expectedPrice)} (đối tác − root = ${fmt(actualDelta)}; có thể do giá sống đổi giữa 2 lần gọi)`,
  };
}

/** Detail 1 phòng: phí tính trên rate.exclusive root, kỳ vọng rate.inclusive / perRoomPerNightRate / totalPayment của đối tác. */
export function checkRoomAgainstRoot(room: HotelRoom, rootRoom: HotelRoom | undefined, lines: SystemFeeLine[] | null, requestedRooms: number, tokenOrig?: number): RootCheck {
  if (!rootRoom) return { status: "THIẾU DỮ LIỆU", note: "Root không có phòng này (khác blockId / roomId)" };
  const rootIncl = Number(rootRoom.rate?.inclusive);
  const rootExcl = Number(rootRoom.rate?.exclusive);
  const partnerIncl = Number(room.rate?.inclusive);
  const actualDelta = partnerIncl - rootIncl;
  const base = { rootPrice: rootIncl, partnerPrice: partnerIncl, actualDelta };
  // priceToken = giá NCC đối tác thực nhận: khác root nghĩa là giá sống đã đổi giữa 2 lần gọi.
  const liveGap = tokenOrig != null && !same(tokenOrig, rootIncl) ? ` · giá NCC đổi giữa 2 lần gọi: token ${fmt(tokenOrig)} ≠ root ${fmt(rootIncl)}` : "";
  const rootHasToken = rootRoom.priceToken ? " · ⚠ phòng root có priceToken — token root đang bị cộng phí system, không phải giá gốc" : "";
  if (lines === null) return { ...base, status: "THIẾU DỮ LIỆU", note: `Đối tác − root = ${fmt(actualDelta)}/phòng/đêm; thiếu token super admin nên chưa biết phí kỳ vọng${liveGap}${rootHasToken}` };
  const { rooms, nights } = resolveRoomStay(rootRoom, requestedRooms);
  let expectedFee: number;
  try {
    expectedFee = lines.length ? calcSystemFeePerRoomNight(rootExcl > 0 ? rootExcl : rootIncl, lines, rooms, nights) : 0;
  } catch (err) {
    return { ...base, status: "LỆCH", note: `Không tính được phí từ feeConfig: ${(err as Error).message}${rootHasToken}` };
  }
  const expected = shiftRoomPrice(rootRoom, expectedFee, rooms, nights);
  const gaps = [
    !same(partnerIncl, Number(expected.rate?.inclusive)) ? `rate.inclusive ${fmt(partnerIncl)} ≠ ${fmt(Number(expected.rate?.inclusive))}` : "",
    !same(Number(room.perRoomPerNightRate?.exclusive), Number(expected.perRoomPerNightRate?.exclusive))
      ? `perRoomPerNightRate.exclusive ${fmt(Number(room.perRoomPerNightRate?.exclusive))} ≠ ${fmt(Number(expected.perRoomPerNightRate?.exclusive))}`
      : "",
    !same(Number(room.totalPayment?.inclusive), Number(expected.totalPayment?.inclusive))
      ? `totalPayment ${fmt(Number(room.totalPayment?.inclusive))} ≠ ${fmt(Number(expected.totalPayment?.inclusive))}`
      : "",
  ].filter(Boolean);
  return {
    ...base,
    expectedFee,
    expectedPrice: rootIncl + expectedFee,
    expected,
    status: gaps.length ? "LỆCH" : lines.length ? "KHỚP" : "KHÔNG ÁP",
    note: (gaps.length ? `${gaps.join(" · ")} (root + phí ${fmt(expectedFee)}, ${rooms} phòng × ${nights} đêm)` : lines.length ? `= root ${fmt(rootIncl)} + phí ${fmt(expectedFee)}` : "Không có phí system, đối tác = root") + liveGap + rootHasToken,
  };
}

export type SystemFeeContext = {
  /** clientId đối tác (từ JWT; priceToken có thì lấy theo token). */
  clientId?: string;
  /** null = không có token super admin → không đọc được cấu hình. */
  lines: SystemFeeLine[] | null;
  /** HOTEL_PRICE_TOKEN_SECRET của tool, dùng khi server đặt secret bằng env thay vì trên dòng phí. */
  envSecret?: string;
  requestedRooms: number;
};

/**
 * So phí system của 1 phòng detail: phí trong priceToken (BE đã cộng) ↔ phí tool tính lại từ feeConfig system,
 * và giá BE trả ↔ giá NCC + phí. Trả kèm `supplierRoom` (giá NCC) để tính lại giá FE.
 */
export function checkRoomSystemFee(room: HotelRoom, ctx: SystemFeeContext): SystemFeeCheck & { supplierRoom?: HotelRoom; expectedRoom?: HotelRoom } {
  const token = room.priceToken;
  const clientId = token ? peekTokenClientId(token) : ctx.clientId;
  const allLines = ctx.lines?.filter((l) => l.clientId && l.clientId === clientId) ?? [];
  const activeLines = allLines.filter((l) => l.isActive !== false);
  const lines = activeLines.map((l) => `${describeLine(l)}${l.policyName ? ` · ${l.policyName}` : ""}`);
  const base = { clientId, lines, steps: [] as PriceStep[] };

  if (!token) {
    if (ctx.lines === null) return { ...base, status: "THIẾU DỮ LIỆU", note: "Phòng không có priceToken; thiếu token super admin nên không biết đối tác có cấu hình phí system không" };
    if (!activeLines.length) return { ...base, status: "KHÔNG ÁP", note: `Không có dòng phí system đang bật cho ${clientId ?? "đối tác (không đọc được clientId)"}` };
    const hasSecret = !!ctx.envSecret || allLines.some((l) => l.priceTokenSecret?.trim());
    return hasSecret
      ? { ...base, status: "LỆCH", note: "Có dòng phí system đang bật nhưng phòng không có priceToken — BE chưa cộng phí (CMS dev chưa có bản mới?)" }
      : { ...base, status: "KHÔNG ÁP", note: "Có dòng phí system nhưng không thấy priceTokenSecret — CMS bỏ phí khi không có secret (trừ khi server đặt HOTEL_PRICE_TOKEN_SECRET; khi đó đặt cùng giá trị trong .env của tool)" };
  }

  const secrets = [ctx.envSecret, ...allLines.map((l) => l.priceTokenSecret?.trim())].filter((s): s is string => !!s);
  if (!secrets.length) {
    return { ...base, status: "THIẾU DỮ LIỆU", note: ctx.lines === null ? "Có priceToken nhưng thiếu token super admin để lấy secret" : `Có priceToken nhưng dòng phí của ${clientId} không có priceTokenSecret — server dùng env HOTEL_PRICE_TOKEN_SECRET? Đặt cùng giá trị trong .env của tool` };
  }
  let payload: PriceTokenPayload | undefined;
  for (const secret of [...new Set(secrets)]) {
    try {
      payload = readPriceToken(token, secret);
      break;
    } catch {
      // thử secret tiếp theo
    }
  }
  if (!payload) return { ...base, status: "LỆCH", note: "Không giải mã được priceToken với secret đang cấu hình (secret đã đổi, hoặc server dùng env khác)" };

  const { rooms, nights } = resolveRoomStay(room, ctx.requestedRooms);
  const beInclusive = Number(room.rate?.inclusive);
  const supplier = { exclusive: Number(room.rate?.exclusive) - payload.fee, inclusive: payload.orig };
  const supplierRoom = shiftRoomPrice(room, -payload.fee, rooms, nights);
  const tokenExpired = payload.exp < Math.floor(Date.now() / 1000);
  const steps: PriceStep[] = [
    { op: "", value: supplier.exclusive, label: "exclusive NCC/phòng/đêm (rate)" },
    { op: "", value: payload.orig, label: "inclusive NCC (token.orig)" },
    { op: "+", value: payload.fee, label: "phí system trong token (token.fee)" },
    { op: "=", value: payload.orig + payload.fee, label: "inclusive kỳ vọng" },
    { op: "", value: beInclusive, label: "rate.inclusive BE trả" },
  ];

  if (ctx.lines === null) {
    const beOk = same(beInclusive, payload.orig + payload.fee);
    return { ...base, status: beOk ? "THIẾU DỮ LIỆU" : "LỆCH", note: `Giải mã bằng HOTEL_PRICE_TOKEN_SECRET; thiếu token super admin nên không tính lại được phí từ feeConfig${beOk ? "" : " · giá BE ≠ orig + fee"}`, rooms, nights, supplier, tokenFee: payload.fee, beInclusive, tokenExpired, steps, supplierRoom };
  }

  let expectedFee: number;
  try {
    expectedFee = calcSystemFeePerRoomNight(supplier.exclusive > 0 ? supplier.exclusive : supplier.inclusive, activeLines, rooms, nights);
  } catch (err) {
    return { ...base, status: "LỆCH", note: `Không tính lại được phí từ feeConfig: ${(err as Error).message}`, rooms, nights, supplier, tokenFee: payload.fee, beInclusive, tokenExpired, steps, supplierRoom };
  }
  steps.push({ op: "", value: expectedFee, label: `phí system tool tính lại (${rooms} phòng × ${nights} đêm)` });
  const expectedRoom = shiftRoomPrice(supplierRoom, expectedFee, rooms, nights);

  const problems = [
    !same(payload.fee, expectedFee) ? `phí trong token ${fmt(payload.fee)} ≠ tính lại ${fmt(expectedFee)}` : "",
    !same(beInclusive, payload.orig + payload.fee) ? `rate.inclusive BE ${fmt(beInclusive)} ≠ orig + fee ${fmt(payload.orig + payload.fee)}` : "",
    payload.cid !== clientId ? `clientId token ${payload.cid}` : "",
  ].filter(Boolean);
  return {
    ...base,
    status: problems.length ? "LỆCH" : "KHỚP",
    note: problems.length ? problems.join(" · ") : `Phí system ${fmt(expectedFee)}/phòng/đêm khớp token và giá BE`,
    rooms,
    nights,
    supplier,
    tokenFee: payload.fee,
    expectedFee,
    beInclusive,
    tokenExpired,
    steps,
    supplierRoom,
    expectedRoom,
  };
}

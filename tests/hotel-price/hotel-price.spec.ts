import { test } from "@playwright/test";
import fs from "fs";
import path from "path";
import { loginWebApi } from "../helpers/webSearchClient";
import { loginUserApi, resolvePartnerServiceToken } from "../helpers/partnerAuth";
import { HotelApiClient, locationName, mapLimit, type HotelDetailResult, type HotelLocation, type HotelSearchResult } from "../helpers/hotelApiClient";
import {
  cheapestRoom,
  fmt,
  policyWarnings,
  selectHotelMarkupPolicy,
  selectTmsMarkupPolicy,
  stepsToText,
  tmsLocationType,
  tmsDetailPerNight,
  tmsListPrice,
  tmsStayTotal,
  webBooking,
  webDetailPerNight,
  webListPrice,
  type HotelFeePolicy,
  type HotelRecord,
  type HotelRoom,
  type MarkupContext,
} from "../helpers/hotelPricing";
import {
  listDetailGap,
  rerunCommand,
  writeHotelPriceReport,
  type HotelCondition,
  type HotelRow,
  type RootCheckResult,
  type SystemFeeResult,
  type SystemHotelCalc,
  type SystemSearchInfo,
} from "../helpers/hotelPriceReport";
import {
  checkListAgainstRoot,
  checkRoomAgainstRoot,
  checkRoomSystemFee,
  describeLine,
  matchRootRoom,
  peekTokenClientId,
  fetchSystemHotelFeeLines,
  jwtClientId,
  sanitizeLine,
  type RootCheck,
  type SystemFeeContext,
  type SystemFeeLine,
} from "../helpers/hotelSystemFee";

/**
 * Hiển thị giá khách sạn theo công thức của WEB (traveleasy-web-user) và TMS (tms_user) — KHÔNG so sánh,
 * chỉ show từng bước: giá gốc API → markup policy → giá hiển thị (list, detail, booking).
 *
 * Mỗi điều kiện: 1 template (số phòng/khách/đêm) + 1 địa điểm ngẫu nhiên → search lấy 1–30 khách sạn
 * → mở detail từng khách sạn → tính lại giá. Chạy qua `yarn hotel:price` (scripts/hotel-price.js đổi cờ
 * thành biến môi trường HOTEL_*). Kết quả: .test-state/hotel-price/<thời gian chạy>/report.html.
 *
 * Token: WEB dùng chung token tool flight — WEB_API_TOKEN (hoặc WEB_API_CLIENT_ID/USERNAME/PASSWORD).
 * TMS dùng TMS_API_TOKEN (hoặc TMS_API_CLIENT_ID + TMS_API_EMAIL/PASSWORD qua /auth/user/login, hoặc
 * TMS_API_CLIENT_ID + TMS_API_USERNAME/PASSWORD qua /auth/login) — client khác → feePolicies khác.
 * Không có token TMS: dùng chung token WEB/flight (cùng dữ liệu + feePolicies, report ghi rõ).
 *
 * Phí system HOTEL (helpers/hotelSystemFee.ts): SUPER_ADMIN_TOKEN (hoặc SUPER_ADMIN_CLIENT_ID/EMAIL/PASSWORD qua /auth/user/login)
 * đọc policy của clientId `system` → giải mã priceToken ở detail → tính lại phí, so với giá BE trả và giá FE.
 *
 * So 3 lớp với root (ROOT_API_TOKEN — token không có dòng phí system, search cùng lúc với đối tác):
 * root + phí system (feeConfig) = giá BE trả cho đối tác? (list + detail) → giá FE trên giá đối tác = giá FE trên giá kỳ vọng?
 */

type Template = {
  id: string;
  description: string;
  rooms: number;
  adults: number;
  children: number;
  childrenAges?: number[];
  nights: [number, number];
  daysAhead: [number, number];
  region?: "domestic" | "international";
};
type Config = {
  conditionsPerRun: number;
  hotelsPerCondition: number;
  minHotels: number;
  maxHotels: number;
  fetchDetail: boolean;
  detailConcurrency: number;
  timeoutMs: number;
  locations: { domestic: string[]; international: string[] };
  templates: Template[];
};

const DATA: Config = JSON.parse(fs.readFileSync(path.join(__dirname, "hotel-price.json"), "utf-8"));
const env = process.env;
const API_URL = (env.HOTEL_API_URL || env.WEB_API_URL || "https://api-dev.triphubs.vn").replace(/\/+$/, "");
/** API hotel của TMS (tms_user: NEXT_PUBLIC_API_BASE, gọi `{url}/hotel/...`). */
const TMS_API_URL = (env.TMS_API_URL || API_URL).replace(/\/+$/, "");
/** Đăng nhập lấy token TMS (`POST {url}/auth/login`) — mặc định cùng TMS_API_URL. */
const TMS_AUTH_URL = (env.TMS_AUTH_URL || TMS_API_URL).replace(/\/+$/, "").replace(/\/auth\/login$/i, "");
/** API CMS để super admin đọc policy system (`POST {url}/pricing/markup-rules/list`) — mặc định cùng API hotel. */
const SUPER_ADMIN_API_URL = (env.SUPER_ADMIN_API_URL || API_URL).replace(/\/+$/, "");
const SUPER_ADMIN_AUTH_URL = (env.SUPER_ADMIN_AUTH_URL || SUPER_ADMIN_API_URL).replace(/\/+$/, "").replace(/\/auth\/login$/i, "");
/** API gốc không cấu hình phí (giá NCC thô) — `{url}/hotel/...`, mặc định cùng API hotel. */
const ROOT_API_URL = (env.ROOT_API_URL || API_URL).replace(/\/+$/, "");
const ROOT_AUTH_URL = (env.ROOT_AUTH_URL || ROOT_API_URL).replace(/\/+$/, "").replace(/\/auth\/login$/i, "");
const HOTELS = Math.min(DATA.maxHotels, Math.max(DATA.minHotels, Number(env.HOTEL_COUNT) || DATA.hotelsPerCondition));
const FETCH_DETAIL = env.HOTEL_NO_DETAIL === "1" ? false : DATA.fetchDetail;
const OUT_ROOT = path.join(__dirname, "..", "..", ".test-state", "hotel-price");

const randInt = (min: number, max: number) => min + Math.floor(Math.random() * (max - min + 1));
const pick = <T,>(list: T[]) => list[Math.floor(Math.random() * list.length)];
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const addDays = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00`);
  d.setDate(d.getDate() + days);
  return ymd(d);
};

/** Điều kiện sẽ chạy: cờ dòng lệnh (HOTEL_*) ghi đè từng phần của template ngẫu nhiên. */
function buildConditions() {
  const cases = env.HOTEL_CASES?.split(",").map((c) => c.trim().toUpperCase()).filter(Boolean);
  let templates = cases?.length ? DATA.templates.filter((t) => cases.some((c) => t.id === c || t.id.startsWith(c))) : DATA.templates;
  if (env.HOTEL_REGION) templates = templates.filter((t) => (t.region ?? "domestic") === env.HOTEL_REGION);
  if (!templates.length) throw new Error(`Không có template nào khớp --case ${env.HOTEL_CASES ?? ""} --region ${env.HOTEL_REGION ?? ""}`);
  const count = Number(env.HOTEL_CONDITIONS) || (env.HOTEL_NAME ? 1 : cases?.length ? Math.max(cases.length, templates.length) : DATA.conditionsPerRun);

  // Chạy lần lượt các template (xáo trộn) để mỗi lượt phủ được nhiều tình huống khác nhau.
  const order = [...templates].sort(() => Math.random() - 0.5);
  return Array.from({ length: count }, (_, i) => {
    const t = order[i % order.length];
    const region = t.region ?? "domestic";
    const rooms = Number(env.HOTEL_ROOMS) || t.rooms;
    const adults = Math.max(rooms, Number(env.HOTEL_ADT) || t.adults);
    const childrenAges = env.HOTEL_AGES ? env.HOTEL_AGES.split(",").map(Number) : t.childrenAges ?? [];
    const children = env.HOTEL_CHD != null ? Number(env.HOTEL_CHD) : t.children;
    const nights = Number(env.HOTEL_NIGHTS) || randInt(t.nights[0], t.nights[1]);
    const checkIn = env.HOTEL_IN || ymd(new Date(Date.now() + randInt(t.daysAhead[0], t.daysAhead[1]) * 86_400_000));
    return {
      id: `cond-${i + 1}-${t.id}`,
      template: t,
      term: env.HOTEL_NAME || env.HOTEL_LOC || pick(DATA.locations[region]),
      rooms,
      adults,
      children,
      childrenAges: Array.from({ length: children }, (_, k) => childrenAges[k] ?? 8),
      nights,
      checkIn,
      checkOut: addDays(checkIn, nights),
    };
  });
}

/**
 * Cách lấy token khi không có token sẵn:
 *  - "service": POST /auth/login (clientId + username) — tài khoản dịch vụ;
 *  - "user":    POST /auth/user/login (clientId + email) — token user (VD super admin gọi thẳng API admin);
 *  - "partner": như tms_user — token user → /apps/settings/resolved → /auth/login bằng tài khoản API trong settings
 *               → token dịch vụ dùng để search (helpers/partnerAuth.ts).
 */
type LoginMode = "service" | "user" | "partner";

async function resolveToken(
  request: Parameters<typeof loginWebApi>[0],
  baseUrl: string,
  token: string | undefined,
  clientId?: string,
  username?: string,
  password?: string,
  label = "WEB",
  mode: LoginMode = "service"
): Promise<string> {
  const t = (token || "").replace(/^Bearer\s+/i, "").trim();
  if (t) return t;
  if (!clientId || !username || !password) return "";
  const prefix = ({ WEB: "WEB_API", TMS: "TMS_API", SUPER_ADMIN: "SUPER_ADMIN", ROOT: "ROOT_API" } as Record<string, string>)[label] ?? label;
  const authUrlVar = ({ TMS: " và TMS_AUTH_URL", SUPER_ADMIN: " và SUPER_ADMIN_AUTH_URL", ROOT: " và ROOT_AUTH_URL" } as Record<string, string>)[label] ?? "";
  const check = `kiểm tra ${prefix}_CLIENT_ID / ${prefix}_${mode === "service" ? "USERNAME" : "EMAIL"} / ${prefix}_PASSWORD${authUrlVar}`;
  if (mode === "service") {
    try {
      return await loginWebApi(request, baseUrl, { clientId, username, password });
    } catch (err) {
      throw new Error(`Đăng nhập ${label} thất bại tại ${baseUrl}/auth/login: ${(err as Error).message.replace(/^Đăng nhập API web thất bại /, "").replace(/ — kiểm tra .*$/, "")} — ${check}`);
    }
  }
  let userToken: string;
  try {
    userToken = await loginUserApi(request, baseUrl, { clientId, email: username, password });
  } catch (err) {
    throw new Error(`Đăng nhập ${label} thất bại tại ${baseUrl}${(err as Error).message} — ${check}`);
  }
  if (mode === "user") return userToken;
  try {
    return (await resolvePartnerServiceToken(request, baseUrl, userToken, clientId)).token;
  } catch (err) {
    throw new Error(`${label}: đăng nhập user được nhưng không lấy được token search — ${(err as Error).message}`);
  }
}

/** TMS chọn policy theo countryId (list: của record, detail: của response detail) → condition hiện policy của record đầu. */
function searchInfo(enabled: boolean, res: HotelSearchResult | undefined, note?: string, system: "web" | "tms" = "web"): SystemSearchInfo {
  const policies: HotelFeePolicy[] = res?.feePolicies ?? [];
  const policy = system === "web" ? selectHotelMarkupPolicy(policies) : selectTmsMarkupPolicy(policies, tmsLocationType(res?.records[0]?.countryId));
  return {
    enabled,
    note,
    status: res?.status,
    ms: res?.ms,
    error: res?.error,
    count: res?.records.length ?? 0,
    policies,
    policy,
    policyWarnings: policyWarnings(policies, policy, system),
  };
}

const policyName = (p: HotelFeePolicy | null) => (p ? `"${p.name ?? p.id}"` : "không có policy");

/**
 * Phí system của phòng rẻ nhất + giá FE tính trên giá BE trả so với giá FE tính trên (giá NCC + phí tool tính lại).
 * Mỗi hạng phòng chỉ ghi trạng thái để hiện ở bảng "lựa chọn phòng".
 */
function systemFeeOf(system: "web" | "tms", room: HotelRoom, policy: HotelFeePolicy | null, ctx: MarkupContext, fee: SystemFeeContext): SystemFeeResult {
  const check = checkRoomSystemFee(room, fee);
  const { supplierRoom, expectedRoom, ...result } = check;
  if (!expectedRoom) return result;
  const perNight = (r: HotelRoom) => (system === "web" ? webDetailPerNight(r, policy, ctx) : tmsDetailPerNight(r, policy, ctx)).result;
  const total = (r: HotelRoom) => (system === "web" ? webBooking(r, policy, ctx) : tmsStayTotal(r, policy, ctx)).result;
  const fe = [
    { label: `Giá/đêm ${system.toUpperCase()} FE`, be: perNight(room), expected: perNight(expectedRoom), supplier: supplierRoom ? perNight(supplierRoom) : undefined },
    { label: `Tổng ${system.toUpperCase()} FE`, be: total(room), expected: total(expectedRoom), supplier: supplierRoom ? total(supplierRoom) : undefined },
  ];
  const feGaps = fe.filter((x) => x.be !== x.expected).map((x) => `${x.label} ${fmt(x.be)} ≠ ${fmt(x.expected)}`);
  if (!feGaps.length) return { ...result, fe };
  return { ...result, fe, status: "LỆCH", note: result.status === "KHỚP" ? feGaps.join(" · ") : `${result.note} · ${feGaps.join(" · ")}` };
}

/** Dòng phí system đang bật của 1 clientId; null khi chưa đọc được cấu hình (thiếu token super admin). */
const activeLinesFor = (fee: SystemFeeContext, clientId?: string) =>
  fee.lines === null ? null : fee.lines.filter((l) => l.clientId && l.clientId === clientId && l.isActive !== false);

/** Gắn so sánh giá FE: FE trên giá đối tác ↔ FE trên giá kỳ vọng (root + phí); lệch → LỆCH. */
function withFe(check: RootCheck, fe: { label: string; be: number; expected: number }[]): RootCheckResult {
  const gaps = fe.filter((x) => x.be !== x.expected).map((x) => `${x.label} ${fmt(x.be)} ≠ ${fmt(x.expected)}`);
  if (!gaps.length) return { ...check, fe };
  return { ...check, fe, status: "LỆCH", note: `${check.note} · FE: ${gaps.join(" · ")}` };
}

type RootData = { record?: HotelRecord; detail?: HotelDetailResult } | undefined;

/** List + detail của 1 hệ cho 1 khách sạn. `system` quyết định công thức; TMS chọn policy riêng cho list và detail. */
function computeSystem(
  system: "web" | "tms",
  record: HotelRecord,
  info: SystemSearchInfo,
  ctx: MarkupContext,
  fee: SystemFeeContext,
  detail?: HotelDetailResult,
  root?: RootData
): SystemHotelCalc {
  const listPolicy = system === "web" ? info.policy : selectTmsMarkupPolicy(info.policies, tmsLocationType(record.countryId));
  const listPrice = (r: HotelRecord) => (system === "web" ? webListPrice(r, listPolicy, ctx) : tmsListPrice(r, listPolicy, ctx));
  const list = listPrice(record);
  if (listPolicy !== info.policy) list.warnings.push(`TMS chọn policy ${policyName(listPolicy)} cho khách sạn này (countryId ${record.countryId ?? "không có"})`);
  let rootList: RootCheckResult | undefined;
  if (root) {
    const check = checkListAgainstRoot(record, root.record, activeLinesFor(fee, fee.clientId), ctx.roomsNum, ctx.nights);
    rootList = check.expected
      ? withFe(check, [{ label: `Giá list ${system.toUpperCase()} FE`, be: list.result, expected: listPrice(check.expected as HotelRecord).result }])
      : check;
  }
  if (!detail) return { record, list, rootList };
  if (detail.error) return { record, list, rootList, detail: { error: detail.error, ms: detail.ms, roomCount: 0, rooms: [] } };
  const policy = system === "web" ? info.policy : selectTmsMarkupPolicy(info.policies, tmsLocationType(detail.countryId));
  const policyNote =
    policy !== listPolicy ? `TMS detail chọn policy ${policyName(policy)} (countryId ${detail.countryId ?? "không có"}), khác list ${policyName(listPolicy)}` : null;
  const perNightOf = (r: HotelRoom) => (system === "web" ? webDetailPerNight(r, policy, ctx) : tmsDetailPerNight(r, policy, ctx)).result;
  const totalOf = (r: HotelRoom) => (system === "web" ? webBooking(r, policy, ctx) : tmsStayTotal(r, policy, ctx)).result;
  const rootRooms = root?.detail && !root.detail.error ? root.detail.rooms : undefined;
  /** Phòng đối tác ↔ phòng root cùng blockId: giá BE = root + phí? giá FE trên 2 giá có bằng nhau? */
  const rootCheckOf = (room: HotelRoom, tokenOrig?: number): RootCheckResult | undefined => {
    if (!root) return undefined;
    if (!rootRooms) return { status: "THIẾU DỮ LIỆU", note: root.detail?.error ? `Detail root lỗi: ${root.detail.error}` : "Không có detail root" };
    const clientId = room.priceToken ? peekTokenClientId(room.priceToken) : fee.clientId;
    const check = checkRoomAgainstRoot(room, matchRootRoom(room, rootRooms), activeLinesFor(fee, clientId), fee.requestedRooms, tokenOrig);
    if (!check.expected) return check;
    const expected = check.expected as HotelRoom;
    return withFe(check, [
      { label: `Giá/đêm ${system.toUpperCase()} FE`, be: perNightOf(room), expected: perNightOf(expected) },
      { label: `Tổng ${system.toUpperCase()} FE`, be: totalOf(room), expected: totalOf(expected) },
    ]);
  };
  const rooms = detail.rooms.filter((r) => r.perRoomPerNightRate).map((room) => ({
    room,
    perNight: perNightOf(room),
    total: totalOf(room),
    systemFee: checkRoomSystemFee(room, fee).status,
    root: rootCheckOf(room)?.status,
  }));
  const room = cheapestRoom(detail.rooms);
  if (!room) return { record, list, rootList, detail: { ms: detail.ms, roomCount: detail.rooms.length, rooms } };
  const systemFee = systemFeeOf(system, room, policy, ctx, fee);
  const rootDetail = rootCheckOf(room, systemFee.supplier?.inclusive);
  if (system === "web") {
    const booking = webBooking(room, policy, ctx);
    return {
      record,
      list,
      rootList,
      detail: { ms: detail.ms, roomCount: detail.rooms.length, room, perNight: webDetailPerNight(room, policy, ctx), total: booking, bookingLines: booking.lines, rooms, systemFee, root: rootDetail },
    };
  }
  const perNight = tmsDetailPerNight(room, policy, ctx);
  if (policyNote) perNight.warnings.push(policyNote);
  return { record, list, rootList, detail: { ms: detail.ms, roomCount: detail.rooms.length, room, perNight, total: tmsStayTotal(room, policy, ctx), rooms, systemFee, root: rootDetail } };
}

test.describe("Giá khách sạn — web vs TMS (chỉ hiển thị)", () => {
  test.describe.configure({ retries: 0 });

  test(`search và tính giá ${HOTELS} khách sạn mỗi điều kiện`, async ({ request }) => {
    const conditionsPlan = buildConditions();
    test.setTimeout(conditionsPlan.length * (2 * DATA.timeoutMs + Math.ceil(HOTELS / DATA.detailConcurrency) * DATA.timeoutMs) + 60_000);

    // Token WEB = token tool flight (WEB_API_*). Token TMS = TMS_API_* nếu có, không thì dùng chung token WEB.
    const webToken = await resolveToken(request, API_URL, env.WEB_API_TOKEN, env.WEB_API_CLIENT_ID, env.WEB_API_USERNAME, env.WEB_API_PASSWORD);
    if (!webToken) throw new Error("Thiếu token web (dùng chung với tool flight): đặt WEB_API_TOKEN hoặc WEB_API_CLIENT_ID / WEB_API_USERNAME / WEB_API_PASSWORD trong .env");
    // TMS_API_EMAIL → như trang TMS: user → /apps/settings/resolved → token dịch vụ để search;
    // không có thì TMS_API_USERNAME → thẳng tài khoản dịch vụ (/auth/login).
    const tmsUserLogin = !!env.TMS_API_EMAIL;
    const tmsOwnToken = await resolveToken(
      request,
      TMS_AUTH_URL,
      env.TMS_API_TOKEN,
      env.TMS_API_CLIENT_ID,
      tmsUserLogin ? env.TMS_API_EMAIL : env.TMS_API_USERNAME,
      env.TMS_API_PASSWORD,
      "TMS",
      tmsUserLogin ? "partner" : "service"
    );
    const tmsToken = tmsOwnToken || webToken;
    // Cùng token + cùng API thì request TMS y hệt WEB → dùng lại kết quả WEB, không gọi API 2 lần.
    const tmsSharesWeb = tmsToken === webToken && TMS_API_URL === API_URL;
    const tmsNote = tmsOwnToken ? undefined : "TMS dùng chung token WEB/flight (chưa đặt TMS_API_TOKEN / TMS_API_CLIENT_ID…) → cùng dữ liệu và feePolicies với WEB, chỉ khác công thức";
    console.log(`WEB: ${API_URL} · token ${env.WEB_API_TOKEN ? "WEB_API_TOKEN" : "đăng nhập WEB_API_CLIENT_ID"}`);
    console.log(
      `TMS: ${TMS_API_URL} · token ${tmsOwnToken ? (env.TMS_API_TOKEN ? "TMS_API_TOKEN" : `đăng nhập TMS_API_CLIENT_ID tại ${TMS_AUTH_URL}${tmsUserLogin ? "/auth/user/login → /apps/settings/resolved → /auth/login" : "/auth/login"}`) : "dùng chung token WEB/flight"}`
    );

    // Super admin: đọc policy HOTEL của `system` 1 lần / lần chạy (dòng phí của mọi đối tác + priceTokenSecret).
    const adminToken = await resolveToken(
      request,
      SUPER_ADMIN_AUTH_URL,
      env.SUPER_ADMIN_TOKEN,
      env.SUPER_ADMIN_CLIENT_ID,
      env.SUPER_ADMIN_EMAIL,
      env.SUPER_ADMIN_PASSWORD,
      "SUPER_ADMIN",
      "user"
    );
    let systemFeeLines: SystemFeeLine[] | null = null;
    let systemFeeNote: string;
    if (!adminToken) {
      systemFeeNote = "Chưa đặt SUPER_ADMIN_TOKEN / SUPER_ADMIN_CLIENT_ID… → không đọc được cấu hình phí system, chỉ ghi phòng có priceToken hay không";
    } else {
      try {
        systemFeeLines = await fetchSystemHotelFeeLines(request, SUPER_ADMIN_API_URL, adminToken, DATA.timeoutMs);
        systemFeeNote = `${systemFeeLines.length} dòng phí trong policy HOTEL ACTIVE của system (${SUPER_ADMIN_API_URL}/pricing/markup-rules/list)`;
      } catch (err) {
        systemFeeNote = `⚠ ${(err as Error).message}`;
      }
    }
    const feeContext = (token: string): SystemFeeContext => ({
      clientId: jwtClientId(token),
      lines: systemFeeLines,
      envSecret: env.HOTEL_PRICE_TOKEN_SECRET || undefined,
      requestedRooms: 1,
    });
    const webFee = feeContext(webToken);
    const tmsFee = feeContext(tmsToken);
    const linesOf = (clientId?: string) =>
      systemFeeLines ? systemFeeLines.filter((l) => l.clientId === clientId).map(describeLine) : ["chưa đọc được (thiếu token super admin)"];
    console.log(`Phí system: ${systemFeeNote}`);
    console.log(`  WEB ${webFee.clientId ?? "(không đọc được clientId)"}: ${linesOf(webFee.clientId).join(" + ") || "không có dòng phí"}`);
    if (!tmsSharesWeb) console.log(`  TMS ${tmsFee.clientId ?? "(không đọc được clientId)"}: ${linesOf(tmsFee.clientId).join(" + ") || "không có dòng phí"}`);

    // Root: token không có dòng phí system → giá NCC thô làm mốc. Không đặt thì bỏ qua so sánh 3 lớp.
    const rootToken = await resolveToken(request, ROOT_AUTH_URL, env.ROOT_API_TOKEN, env.ROOT_API_CLIENT_ID, env.ROOT_API_EMAIL, env.ROOT_API_PASSWORD, "ROOT", "partner");
    const rootClientId = rootToken ? jwtClientId(rootToken) : undefined;
    const root = rootToken ? new HotelApiClient(request, ROOT_API_URL, rootToken, DATA.timeoutMs) : null;
    if (!root) console.log("Root: chưa đặt ROOT_API_TOKEN / ROOT_API_CLIENT_ID… → bỏ qua so sánh root + phí system với giá đối tác");
    else {
      const rootLines = systemFeeLines?.filter((l) => l.clientId === rootClientId && l.isActive !== false) ?? [];
      console.log(`Root: ${ROOT_API_URL} · ${rootClientId ?? "(không đọc được clientId)"}${rootLines.length ? ` · ⚠ có ${rootLines.length} dòng phí system — không phải giá gốc` : ""}`);
      if (rootToken === webToken || rootToken === tmsToken) console.log("  ⚠ ROOT_API_TOKEN trùng token đối tác — so sánh root vô nghĩa");
    }

    const web = new HotelApiClient(request, API_URL, webToken, DATA.timeoutMs);
    const tms = tmsSharesWeb ? null : new HotelApiClient(request, TMS_API_URL, tmsToken, DATA.timeoutMs);
    const startedAt = new Date();
    const outDir = path.join(OUT_ROOT, startedAt.toISOString().replace(/[:.]/g, "-").slice(0, 19));
    const locationCache = new Map<string, HotelLocation | null>();
    const conditions: HotelCondition[] = [];
    const raw: unknown[] = [];
    const findPlace = async (term: string) => {
      if (!env.HOTEL_NAME) return web.findLocation(term);
      const [first, ...others] = await web.findHotels(term);
      if (others.length) console.log(`  Tên khớp ${others.length + 1} khách sạn, chọn "${locationName(first)}" — còn lại: ${others.slice(0, 5).map(locationName).join(", ")}${others.length > 5 ? ", …" : ""}`);
      return first ?? null;
    };

    for (const plan of conditionsPlan) {
      const ctx: MarkupContext = { roomsNum: plan.rooms, nights: plan.nights };
      if (!locationCache.has(plan.term)) locationCache.set(plan.term, await findPlace(plan.term).catch(() => null));
      const location = locationCache.get(plan.term) ?? null;
      const condition: HotelCondition = {
        id: plan.id,
        description: plan.template.description,
        location: {
          term: plan.term,
          id: location?.id,
          name: location ? location.textTranslate || location.displayName || location.text || location.cityName || plan.term : plan.term,
          searchType: location?.searchType,
          isDomestic: location?.isDomestic,
        },
        checkIn: plan.checkIn,
        checkOut: plan.checkOut,
        nights: plan.nights,
        rooms: plan.rooms,
        adults: plan.adults,
        children: plan.children,
        childrenAges: plan.childrenAges,
        searchedAt: new Date().toLocaleString("vi-VN"),
        web: searchInfo(true, undefined),
        tms: searchInfo(true, undefined, tmsNote),
        hotels: [],
      };
      conditions.push(condition);
      console.log(`\n▶ ${plan.id} ${condition.location.name} — ${plan.checkIn}→${plan.checkOut} (${plan.nights} đêm), ${plan.rooms} phòng, ${plan.adults} NL${plan.children ? ` + ${plan.children} TE` : ""}`);
      if (!location) {
        const candidates = await web.searchLocations(plan.term).catch(() => []);
        condition.error = `Không tìm thấy ${env.HOTEL_NAME ? "khách sạn" : "thành phố/khu vực"} "${plan.term}" (GET /hotel/location/search trả: ${
          candidates.slice(0, 5).map((l) => `${locationName(l)} [${l.searchType}]`).join(", ") || "rỗng"
        })`;
        console.log(`  ⚠ ${condition.error}`);
        continue;
      }

      const body = {
        locationId: location.id,
        searchType: location.searchType || "CITY",
        checkInDate: plan.checkIn,
        checkOutDate: plan.checkOut,
        roomsNum: plan.rooms,
        adults: plan.adults,
        children: plan.children,
        childrenAges: plan.childrenAges,
        page: 0,
        // API từ chối pageSize < 10 → xin tối thiểu 10, rồi chỉ giữ HOTELS khách sạn đầu.
        pageSize: Math.max(10, HOTELS),
        locale: "vn" as const,
        searchMode: "OTA",
        filter: [],
      };
      // Gọi cùng lúc để giá NCC của root và đối tác gần nhau nhất có thể.
      const [webRes, tmsRes, rootRes] = await Promise.all([
        web.search(body),
        tms ? tms.search(body) : Promise.resolve(undefined),
        root ? root.search(body) : Promise.resolve(undefined),
      ]);
      const tmsData = tmsRes ?? webRes;
      const rootById = new Map((rootRes?.records ?? []).map((r) => [r.hotelId, r]));
      if (rootRes) console.log(`  ROOT: ${rootRes.records.length} KS, ${rootRes.ms} ms${rootRes.error ? ` ⚠ ${rootRes.error}` : ""}`);
      condition.web = searchInfo(true, webRes);
      condition.tms = searchInfo(true, tmsData, tmsNote, "tms");
      console.log(`  WEB: ${webRes.records.length} KS, ${webRes.ms} ms${webRes.error ? ` ⚠ ${webRes.error}` : ""} · policy: ${condition.web.policy?.name ?? "không có"}`);
      console.log(`  TMS: ${tmsData.records.length} KS${tmsRes ? `, ${tmsRes.ms} ms` : " (chung token WEB)"}${tmsRes?.error ? ` ⚠ ${tmsRes.error}` : ""} · policy: ${condition.tms.policy?.name ?? "không có"}`);

      const webRecords = webRes.records.slice(0, HOTELS);
      const tmsRecords = tmsData.records.slice(0, HOTELS);
      const tmsById = new Map(tmsRecords.map((r) => [r.hotelId, r]));
      const webIds = new Set(webRecords.map((r) => r.hotelId));
      const ordered = [...webRecords.map((r) => ({ webRec: r as HotelRecord | undefined, tmsRec: tmsById.get(r.hotelId) })), ...tmsRecords.filter((r) => !webIds.has(r.hotelId)).map((r) => ({ webRec: undefined, tmsRec: r as HotelRecord | undefined }))];

      condition.hotels = await mapLimit(ordered, FETCH_DETAIL ? DATA.detailConcurrency : ordered.length || 1, async ({ webRec, tmsRec }) => {
        const rec = (webRec ?? tmsRec)!;
        const rootRec = root ? rootById.get(rec.hotelId) : undefined;
        const [webDetail, tmsOwnDetail, rootDetail] = FETCH_DETAIL
          ? await Promise.all([
              webRec?.searchId != null ? web.detail(webRec.hotelId, webRec.searchId) : undefined,
              tms && tmsRec?.searchId != null ? tms.detail(tmsRec.hotelId, tmsRec.searchId) : undefined,
              root && rootRec?.searchId != null ? root.detail(rootRec.hotelId, rootRec.searchId) : undefined,
            ])
          : [undefined, undefined, undefined];
        const tmsDetail = tms ? tmsOwnDetail : webDetail;
        raw.push({
          condition: plan.id,
          hotelId: rec.hotelId,
          webRecord: webRec,
          tmsRecord: tms ? tmsRec : undefined,
          rootRecord: rootRec,
          webDetail,
          tmsDetail: tms ? tmsDetail : undefined,
          rootDetail,
        });
        const rootData: RootData = root ? { record: rootRec, detail: rootDetail } : undefined;
        const row: HotelRow = {
          hotelId: rec.hotelId,
          name: rec.translatedName || rec.hotelName || String(rec.hotelId),
          web: webRec ? computeSystem("web", webRec, condition.web, ctx, { ...webFee, requestedRooms: plan.rooms }, webDetail, rootData) : undefined,
          tms: tmsRec ? computeSystem("tms", tmsRec, condition.tms, ctx, { ...tmsFee, requestedRooms: plan.rooms }, tmsDetail, rootData) : undefined,
        };
        return row;
      });

      for (const [i, h] of condition.hotels.entries()) {
        console.log(`  ${String(i + 1).padStart(2)}. ${h.name} #${h.hotelId}`);
        if (h.web) console.log(`      WEB list   ${fmt(h.web.list.result)} = ${stepsToText(h.web.list.steps)}`);
        if (h.web?.detail?.perNight) console.log(`      WEB detail ${fmt(h.web.detail.perNight.result)}/đêm · booking ${fmt(h.web.detail.total!.result)}`);
        if (h.tms) console.log(`      TMS list   ${fmt(h.tms.list.result)} = ${stepsToText(h.tms.list.steps)}`);
        if (h.tms?.detail?.perNight) console.log(`      TMS detail ${fmt(h.tms.detail.perNight.result)}/đêm · tổng ${fmt(h.tms.detail.total!.result)}`);
        for (const [label, calc] of [["WEB", h.web], ["TMS", tms ? h.tms : undefined]] as const) {
          const f = calc?.detail?.systemFee;
          if (f) console.log(`      ${label} phí system: ${f.status} — ${f.note}`);
          if (calc?.rootList) console.log(`      ${label} list vs root: ${calc.rootList.status} — ${calc.rootList.note}`);
          if (calc?.detail?.root) console.log(`      ${label} detail vs root: ${calc.detail.root.status} — ${calc.detail.root.note}`);
        }
        const gap = h.web ? listDetailGap(h.web.record, h.web.detail?.room) : null;
        if (gap) console.log(`      ⚠ ${gap}`);
        const detailError = h.web?.detail?.error ?? h.tms?.detail?.error;
        if (detailError) console.log(`      ⚠ detail: ${detailError}`);
      }
      console.log(`  ↻ Chạy lại: ${rerunCommand(condition, { hotels: HOTELS, noDetail: !FETCH_DETAIL })}`);
    }

    fs.mkdirSync(outDir, { recursive: true });
    // Dòng phí system ghi KHÔNG kèm priceTokenSecret.
    const systemFeeLinesSafe = systemFeeLines?.map(sanitizeLine) ?? null;
    fs.writeFileSync(
      path.join(outDir, "raw.json"),
      JSON.stringify({ systemFeeLines: systemFeeLinesSafe, conditions: conditions.map((c) => ({ ...c, hotels: undefined })), responses: raw }, null, 2),
      "utf-8"
    );
    const report = writeHotelPriceReport(outDir, conditions, {
      startedAt: startedAt.toLocaleString("vi-VN"),
      apiUrl: API_URL,
      hotels: HOTELS,
      noDetail: !FETCH_DETAIL,
      systemFee: {
        note: systemFeeNote,
        clients: [...new Set([webFee.clientId, tms ? tmsFee.clientId : undefined])].map((clientId) => ({ clientId, lines: linesOf(clientId) })),
      },
    });
    console.log(`\n📄 Báo cáo: ${report}`);
  });
});

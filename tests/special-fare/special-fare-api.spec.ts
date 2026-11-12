import { test, expect } from "@playwright/test";
import fs from "fs";
import path from "path";
import { loadTestData } from "../helpers/testDataLoader";
import { loginWebApi } from "../helpers/webSearchClient";
import { SPECIAL_SOURCES, SpecialInventoryAdmin, SpecialRule, SpecialSource } from "../helpers/specialInventoryAdmin";
import { buildCases, SpecialCase } from "./lib/cases";
import { evaluateSearch, EvaluateResult } from "./lib/expectations";
import { Pax, toSaleClock } from "./lib/rules";
import { writeApiReport } from "./lib/report";

/**
 * Special Flight Inventory — BE search đã merge dòng DB chưa (doc traveleasy-cms
 * src/modules/flight/docs/special-flight-inventory.md).
 *
 *   1. Super Admin đọc mọi dòng `special_flight_inventory` + config `specialFlightInventory` (chỉ đọc).
 *   2. Sinh case từ dòng DB: hãng + chặng + ngày bay (SERIES/CHARTER: ngày của dòng; SKYJOY: mẫu trong khoảng).
 *   3. Search web (client TE) đúng system của hãng → mỗi dòng của chặng/ngày: đã merge? offer khớp giá trị DB?
 *
 * Chạy: yarn special-fare [--source SERIES,CHARTER] [--route HAN-SGN] [--date YYYY-MM-DD] [--adt 1 --chd 0 --inf 0]
 */

type TestData = {
  clientId: string;
  sources: SpecialSource[];
  paxVariants: Pax[];
  skyjoyMaxCases: number;
  skyjoyMinDays: number;
  maxCases: number;
  searchTimeoutMs: number;
};

const DATA = loadTestData<TestData>(__filename, {
  clientId: "TE",
  sources: [...SPECIAL_SOURCES],
  paxVariants: [{ adt: 1, chd: 0, inf: 0 }],
  skyjoyMaxCases: 3,
  skyjoyMinDays: 7,
  maxCases: 40,
  searchTimeoutMs: 3 * 60_000,
});

const env = process.env;
const trim = (u?: string) => (u ?? "").replace(/\/+$/, "");
const WEB_API_URL = trim(env.WEB_API_URL);
const ADMIN_API_URL = trim(env.SUPER_ADMIN_API_URL || env.WEB_API_URL);
const ADMIN_AUTH_URL = trim(env.SUPER_ADMIN_AUTH_URL || ADMIN_API_URL).replace(/\/auth\/login$/i, "");
const RUN_DIR = env.SPECIAL_FARE_RUN_DIR || path.join(__dirname, "..", "..", ".test-state", "special-fare", new Date().toISOString().replace(/[:.]/g, "-"));

const TRIPS = (env.SPECIAL_FARE_TRIP === "ROUNDTRIP" ? ["RT"] : env.SPECIAL_FARE_TRIP === "BOTH" ? ["OW", "RT"] : ["OW"]) as ("OW" | "RT")[];
const SOURCES = (env.SPECIAL_FARE_SOURCES?.split(",").map((s) => s.trim().toUpperCase()) as SpecialSource[]) || DATA.sources;
const PAX: Pax[] = env.SPECIAL_FARE_ADT
  ? [{ adt: Number(env.SPECIAL_FARE_ADT), chd: Number(env.SPECIAL_FARE_CHD || 0), inf: Number(env.SPECIAL_FARE_INF || 0) }]
  : DATA.paxVariants;

export type CaseResult = { case: SpecialCase; status: number; ms: number; error?: string; fareDataCount: number; session?: string; result?: EvaluateResult };

test.describe.configure({ mode: "serial", retries: 0 });

test("Special fare — BE search merge dòng DB", async ({ request }) => {
  test.setTimeout(60 * 60_000);
  fs.mkdirSync(RUN_DIR, { recursive: true });

  const admin = new SpecialInventoryAdmin(request, ADMIN_API_URL, ADMIN_AUTH_URL, {
    clientId: env.SUPER_ADMIN_CLIENT_ID ?? "",
    email: env.SUPER_ADMIN_EMAIL ?? "",
    password: env.SUPER_ADMIN_PASSWORD ?? "",
  }, env.SUPER_ADMIN_TOKEN);
  const [rules, config] = await Promise.all([admin.listAll(), admin.getConfig()]);
  fs.writeFileSync(path.join(RUN_DIR, "db-rules.json"), JSON.stringify(rules, null, 1));
  fs.writeFileSync(path.join(RUN_DIR, "config.json"), JSON.stringify(config, null, 1));
  console.log(`DB: ${rules.length} dòng · config: ${JSON.stringify(config)} · giờ VN ${JSON.stringify(toSaleClock(new Date()))}`);

  const cases = buildCases(rules, {
    sources: SOURCES,
    paxVariants: PAX,
    skyjoyMaxCases: DATA.skyjoyMaxCases,
    skyjoyMinDays: DATA.skyjoyMinDays,
    maxCases: env.SPECIAL_FARE_DATE_FROM ? 500 : DATA.maxCases, // đã chọn khoảng ngày → search đủ
    route: env.SPECIAL_FARE_ROUTE,
    date: env.SPECIAL_FARE_DATE,
    dateFrom: env.SPECIAL_FARE_DATE_FROM,
    dateTo: env.SPECIAL_FARE_DATE_TO,
    trips: TRIPS,
    returnDays: Number(env.SPECIAL_FARE_RETURN_DAYS || 3),
    airlines: env.SPECIAL_FARE_AIRLINES?.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean),
    flightType: env.SPECIAL_FARE_FLIGHT_TYPE,
  });
  console.log(`${cases.length} lượt search:\n${cases.map((c) => `  ${c.id} [${c.sources.join(",")}] ${c.ruleIds.length} dòng`).join("\n")}`);
  expect(cases.length, "không có dòng DB nào để kiểm (ngày bay đã qua hoặc bộ lọc quá hẹp)").toBeGreaterThan(0);
  if (env.SPECIAL_FARE_DRY_RUN) return;

  const webToken = env.WEB_API_TOKEN?.trim() ||
    (await loginWebApi(request, WEB_API_URL, { clientId: env.WEB_API_CLIENT_ID ?? "", username: env.WEB_API_USERNAME ?? "", password: env.WEB_API_PASSWORD ?? "" }));

  const results: CaseResult[] = [];
  for (const c of cases) {
    await test.step(c.id, async () => {
      const body = searchBody(c);
      const t0 = Date.now();
      const res = await request.post(`${WEB_API_URL}/flights/search/`, {
        data: body,
        headers: { Authorization: `Bearer ${webToken}`, "accept-language": "vi-VN" },
        timeout: DATA.searchTimeoutMs,
      }).catch((e: Error) => e);
      const ms = Date.now() - t0;
      if (res instanceof Error) {
        results.push({ case: c, status: 0, ms, error: res.message.split("\n")[0], fareDataCount: 0 });
        return;
      }
      const json = await res.json().catch(() => ({}));
      const fareData: any[] = Array.isArray(json?.fareData) ? json.fareData : [];
      const file = `search-${c.id.replace(/[^\w-]+/g, "_")}.json`;
      fs.writeFileSync(path.join(RUN_DIR, file), JSON.stringify({ body, response: json }));
      if (!res.ok()) {
        results.push({ case: c, status: res.status(), ms, error: json?.message ?? "lỗi search", fareDataCount: 0 });
        return;
      }
      const result = evaluateSearch({
        fareData,
        rules: rules as SpecialRule[],
        config,
        clientId: DATA.clientId,
        now: new Date(),
        pax: c.pax,
        system: c.airline,
        origin: c.origin,
        destination: c.destination,
        departureDate: c.departureDate,
        itinerary: c.itinerary,
      });
      results.push({ case: c, status: res.status(), ms, fareDataCount: fareData.length, session: json?.session, result });
      const count = (s: string) => result.checks.filter((x) => x.status === s).length;
      console.log(`${c.id}: ${fareData.length} fareData · ${result.offers.length} offer đặc biệt · PASS ${count("PASS")} FAIL ${count("FAIL")} WARN ${count("WARN")} (${ms} ms)`);
      for (const x of result.checks.filter((x) => x.status === "FAIL" || x.status === "WARN"))
        console.log(`   ${x.status} [${x.source}] ${x.flight ?? ""} ${x.item}${x.expected !== undefined ? ` · cần ${JSON.stringify(x.expected)}` : ""}${x.actual !== undefined ? ` · có ${JSON.stringify(x.actual)}` : ""}${x.note ? ` · ${x.note}` : ""}`);
    });
  }

  const report = writeApiReport(RUN_DIR, { rules, config, results });
  console.log(`\nBáo cáo: ${report}`);
  const failed = results.filter((r) => r.error || r.result?.checks.some((x) => x.status === "FAIL"));
  expect.soft(failed.map((r) => r.case.id), "lượt search có lỗi / FAIL — xem báo cáo").toEqual([]);
});

function searchBody(c: SpecialCase) {
  return {
    adt: c.pax.adt,
    chd: c.pax.chd,
    inf: c.pax.inf,
    itinerary: c.itinerary,
    currency: "VND",
    language: "VI",
    flightType: c.flightType,
    viewMode: "1",
    flights: [
      { startPoint: c.origin, endPoint: c.destination, departDate: c.departureDate, airline: c.airline },
      ...(c.itinerary === 1 && c.returnDate ? [{ startPoint: c.destination, endPoint: c.origin, departDate: c.returnDate, airline: c.airline }] : []),
    ],
  };
}

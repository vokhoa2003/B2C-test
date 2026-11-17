import { SpecialRule, SpecialSource } from "../../helpers/specialInventoryAdmin";
import type { SpecialFareConfig } from "./config";
import { Pax, isWithinDepartureRange, toSaleClock } from "./rules";

/** 1 lượt search: hãng + chặng + ngày bay + số khách (+ hành trình); gom mọi dòng DB rơi vào lượt đó. */
export type SpecialCase = {
  id: string;
  sources: SpecialSource[];
  airline: string;
  flightType: "DOMESTIC" | "INTERNATIONAL";
  origin: string;
  destination: string;
  departureDate: string;
  /** 0 = một chiều, 1 = khứ hồi (chiều về = returnDate, ngược chặng). */
  itinerary: 0 | 1;
  returnDate?: string;
  pax: Pax;
  ruleIds: string[];
  /** Lượt chỉ có SkyJoy (bị giới hạn bởi special-fare.json → skyjoy). */
  skyjoyOnly: boolean;
};

export type CaseOptions = {
  sources: SpecialSource[];
  paxVariants: Pax[];
  maxCases: number;
  skyjoy: SpecialFareConfig["skyjoy"];
  /** Lọc chặng 'HAN-SGN' — có lọc chặng thì SkyJoy không bị giới hạn số chặng / số lượt. */
  route?: string;
  /** 1 ngày bay (= dateFrom = dateTo). */
  date?: string;
  /** Khoảng ngày bay [dateFrom, dateTo]. */
  dateFrom?: string;
  dateTo?: string;
  airlines?: string[];
  flightType?: string;
  /** OW = một chiều (mặc định), RT = khứ hồi — special fare chỉ áp một chiều → RT không được có offer. */
  trips?: ("OW" | "RT")[];
  returnDays?: number;
};

export const addDays = (ymd: string, days: number) => {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

const routeOf = (r: { origin: string; destination: string }) => `${r.origin}-${r.destination}`;

export function buildCases(rules: SpecialRule[], opts: CaseOptions, now = new Date()): SpecialCase[] {
  const today = toSaleClock(now).date;
  const from = opts.date ?? opts.dateFrom;
  const to = opts.date ?? opts.dateTo;
  const hasRange = !!(from || to);
  const inRange = (d: string) => d >= today && (!from || d >= from) && (!to || d <= to);

  const usable = rules.filter(
    (r) =>
      opts.sources.includes(r.sourceId) &&
      (!opts.route || routeOf(r) === opts.route.toUpperCase()) &&
      (!opts.airlines?.length || opts.airlines.includes(String(r.airlineCode).toUpperCase())) &&
      (!opts.flightType || String(r.flightType).toUpperCase() === opts.flightType.toUpperCase())
  );

  type Group = Omit<SpecialCase, "id" | "pax" | "itinerary" | "returnDate">;
  const groups = new Map<string, Group>();
  const keyOf = (airline: string, route: string, date: string) => `${airline}|${route}|${date}`;
  const attach = (rule: SpecialRule, date: string, skyjoyOnly: boolean) => {
    const key = keyOf(rule.airlineCode, routeOf(rule), date);
    const g = groups.get(key) ?? { sources: [], airline: rule.airlineCode, flightType: rule.flightType, origin: rule.origin, destination: rule.destination, departureDate: date, ruleIds: [], skyjoyOnly };
    if (!g.sources.includes(rule.sourceId)) g.sources.push(rule.sourceId);
    if (!g.ruleIds.includes(rule.id)) g.ruleIds.push(rule.id);
    if (rule.sourceId !== "SKYJOY") g.skyjoyOnly = false;
    groups.set(key, g);
  };

  // 1. SERIES / CHARTER: mỗi ngày bay của dòng (trong khoảng truyền vào, ≥ hôm nay) = 1 lượt.
  for (const rule of usable.filter((r) => r.sourceId !== "SKYJOY")) {
    const start = [today, from, rule.departureStartDate].filter(Boolean).sort().pop()!;
    const end = [to, rule.departureEndDate].filter(Boolean).sort()[0] ?? start;
    for (let d = start, n = 0; d <= end && n < 366; d = addDays(d, 1), n++) if (inRange(d)) attach(rule, d, false);
  }

  // 2. SKYJOY: ngày = khoảng truyền vào, không thì hôm nay + daysAhead … (maxDays ngày). Chặng đã có lượt → kiểm kèm;
  //    chặng mới chỉ cho SkyJoy → tối đa maxRoutesPerDay / ngày, maxSearches / lần chạy (ưu tiên preferRoutes).
  const skyjoyRules = usable.filter((r) => r.sourceId === "SKYJOY");
  if (skyjoyRules.length) {
    const unlimited = !!opts.route;
    const dates: string[] = [];
    if (hasRange) {
      const start = [today, from].filter(Boolean).sort().pop()!;
      const end = to ?? start;
      for (let d = start; d <= end && dates.length < 366; d = addDays(d, 1)) dates.push(d);
    } else {
      for (let i = 0; i < Math.max(1, opts.skyjoy.maxDays); i++) dates.push(addDays(today, opts.skyjoy.daysAhead + i));
    }
    const prefer = opts.skyjoy.preferRoutes.map((r) => r.toUpperCase());
    const rank = (route: string) => (prefer.includes(route) ? prefer.indexOf(route) : prefer.length);
    let skyjoySearches = 0;
    for (const date of dates) {
      const active = skyjoyRules.filter((r) => isWithinDepartureRange(r, date));
      const routes = [...new Set(active.map((r) => `${r.airlineCode}|${routeOf(r)}`))];
      const shared = routes.filter((k) => groups.has(`${k}|${date}`));
      const fresh = routes.filter((k) => !shared.includes(k)).sort((a, b) => rank(a.split("|")[1]) - rank(b.split("|")[1]) || a.localeCompare(b));
      const pickedFresh = unlimited ? fresh : fresh.slice(0, Math.max(0, Math.min(opts.skyjoy.maxRoutesPerDay, opts.skyjoy.maxSearches - skyjoySearches)));
      skyjoySearches += pickedFresh.length;
      for (const k of [...shared, ...pickedFresh]) for (const rule of active.filter((r) => `${r.airlineCode}|${routeOf(r)}` === k)) attach(rule, date, !shared.includes(k));
    }
  }

  const cases: SpecialCase[] = [];
  const ordered = [...groups.values()].sort((a, b) => a.departureDate.localeCompare(b.departureDate) || routeOf(a).localeCompare(routeOf(b)));
  for (const g of ordered) {
    for (const trip of opts.trips?.length ? opts.trips : ["OW"]) {
      for (const pax of opts.paxVariants) {
        const base = `${g.airline} ${g.origin}-${g.destination} ${g.departureDate} ${pax.adt}A${pax.chd}C${pax.inf}I`;
        if (trip === "OW") cases.push({ ...g, pax, itinerary: 0, id: base });
        else {
          const returnDate = addDays(g.departureDate, opts.returnDays ?? 3);
          cases.push({ ...g, pax, itinerary: 1, returnDate, id: `${base} KH-${returnDate}` });
        }
      }
    }
  }
  return cases.slice(0, opts.maxCases);
}

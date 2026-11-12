import { SpecialRule, SpecialSource } from "../../helpers/specialInventoryAdmin";
import { Pax, toSaleClock } from "./rules";

/** 1 lượt search: hãng + chặng + ngày bay + số khách; gom mọi dòng DB rơi vào lượt đó. */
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
};

export type CaseOptions = {
  sources: SpecialSource[];
  paxVariants: Pax[];
  /** SKYJOY dòng là khoảng ngày → lấy tối đa N lượt (ngày gần nhất trong khoảng, ≥ hôm nay + skyjoyMinDays). */
  skyjoyMaxCases: number;
  skyjoyMinDays: number;
  maxCases: number;
  /** Lọc chặng 'HAN-SGN' (tuỳ chọn). */
  route?: string;
  /** 1 ngày bay (= dateFrom = dateTo). */
  date?: string;
  /** Khoảng ngày bay [dateFrom, dateTo] (YYYY-MM-DD, có thể thiếu 1 đầu): mỗi ngày trong khoảng giao với dòng DB = 1 lượt search. */
  dateFrom?: string;
  dateTo?: string;
  /** Lọc hãng, vd ['VJ'] hoặc ['VJ','VN'] (tuỳ chọn). */
  airlines?: string[];
  /** Lọc DOMESTIC / INTERNATIONAL (tuỳ chọn). */
  flightType?: string;
  /** Hành trình: OW = một chiều (mặc định), RT = khứ hồi — doc §1: special fare chỉ áp một chiều → RT không được có offer. */
  trips?: ("OW" | "RT")[];
  /** Khứ hồi: ngày về = ngày đi + N (mặc định 3). */
  returnDays?: number;
};

const addDays = (ymd: string, days: number) => {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

/** Ngày bay đại diện của dòng: SERIES/CHARTER = ngày duy nhất; SKYJOY = ngày sớm nhất ≥ hôm nay + minDays trong khoảng. */
function sampleDate(rule: SpecialRule, today: string, minDays: number): string | null {
  const earliest = rule.sourceId === "SKYJOY" ? addDays(today, minDays) : today;
  const date = rule.departureStartDate && rule.departureStartDate > earliest ? rule.departureStartDate : earliest;
  if (rule.departureEndDate && date > rule.departureEndDate) return null;
  return date;
}

export function buildCases(rules: SpecialRule[], opts: CaseOptions, now = new Date()): SpecialCase[] {
  const today = toSaleClock(now).date;
  const groups = new Map<string, Omit<SpecialCase, "id" | "pax" | "itinerary" | "returnDate">>();
  const skyjoyKeys = new Set<string>();
  const sorted = [...rules].sort((a, b) => String(a.departureStartDate ?? "").localeCompare(String(b.departureStartDate ?? "")));

  const from = opts.date ?? opts.dateFrom;
  const to = opts.date ?? opts.dateTo;
  const hasRange = !!(from || to);

  /** Ngày cần search cho 1 dòng: có khoảng ngày → mọi ngày giao [dòng] ∩ [from, to] ∩ [hôm nay, …); không → 1 ngày đại diện. */
  const datesFor = (rule: SpecialRule): string[] => {
    if (!hasRange) {
      const d = sampleDate(rule, today, opts.skyjoyMinDays);
      return d && d >= today ? [d] : [];
    }
    const start = [today, from, rule.departureStartDate].filter(Boolean).sort().pop()!;
    const end = [to, rule.departureEndDate].filter(Boolean).sort()[0] ?? start; // thiếu cả 2 đầu cuối → chỉ ngày bắt đầu
    const out: string[] = [];
    for (let d = start; d <= end && out.length < 366; d = addDays(d, 1)) out.push(d);
    return out;
  };

  for (const rule of sorted) {
    if (!opts.sources.includes(rule.sourceId)) continue;
    if (opts.route && `${rule.origin}-${rule.destination}` !== opts.route.toUpperCase()) continue;
    if (opts.airlines?.length && !opts.airlines.includes(String(rule.airlineCode).toUpperCase())) continue;
    if (opts.flightType && String(rule.flightType).toUpperCase() !== opts.flightType.toUpperCase()) continue;
    for (const date of datesFor(rule)) {
      const key = `${rule.airlineCode}|${rule.origin}|${rule.destination}|${date}`;
      // Giới hạn số lượt SKYJOY chỉ khi lấy mẫu; đã truyền khoảng ngày thì search đủ từng ngày.
      if (rule.sourceId === "SKYJOY" && !groups.has(key) && !hasRange) {
        if (skyjoyKeys.size >= opts.skyjoyMaxCases) continue;
        skyjoyKeys.add(key);
      }
      const g = groups.get(key) ?? { sources: [], airline: rule.airlineCode, flightType: rule.flightType, origin: rule.origin, destination: rule.destination, departureDate: date, ruleIds: [] };
      if (!g.sources.includes(rule.sourceId)) g.sources.push(rule.sourceId);
      g.ruleIds.push(rule.id);
      groups.set(key, g);
    }
  }

  const cases: SpecialCase[] = [];
  const ordered = [...groups.values()].sort((a, b) => a.departureDate.localeCompare(b.departureDate) || `${a.origin}${a.destination}`.localeCompare(`${b.origin}${b.destination}`));
  for (const g of hasRange ? ordered : groups.values()) {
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

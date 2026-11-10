import fs from "fs";
import path from "path";
import {
  describeConfig,
  flattenFeeConfigs,
  fmt,
  type HotelFeePolicy,
  type HotelRecord,
  type HotelRoom,
  type PriceCalc,
  type PriceStep,
} from "./hotelPricing";
import type { RootCheck, SystemFeeCheck, SystemFeeStatus } from "./hotelSystemFee";

/** Phí system của phòng rẻ nhất + giá FE tính trên giá BE ↔ trên (giá NCC + phí tool tính lại). */
export type SystemFeeResult = SystemFeeCheck & { fe?: { label: string; be: number; expected: number; supplier?: number }[] };

/** Giá đối tác ↔ root + phí system, và giá FE trên 2 giá đó. */
export type RootCheckResult = Omit<RootCheck, "expected"> & { expected?: unknown; fe?: { label: string; be: number; expected: number }[] };

/** Kết quả tính của 1 hệ (web hoặc TMS) cho 1 khách sạn. */
export type SystemHotelCalc = {
  record: HotelRecord;
  list: PriceCalc;
  detail?: {
    error?: string;
    ms?: number;
    roomCount: number;
    room?: HotelRoom;
    perNight?: PriceCalc;
    total?: PriceCalc;
    bookingLines?: { label: string; value: number }[];
    /** Mọi hạng phòng: giá/đêm và tổng theo công thức của hệ này. */
    rooms: { room: HotelRoom; perNight: number; total: number; systemFee?: SystemFeeStatus; root?: SystemFeeStatus }[];
    systemFee?: SystemFeeResult;
    root?: RootCheckResult;
  };
  rootList?: RootCheckResult;
};

export type HotelRow = { hotelId: number; name: string; web?: SystemHotelCalc; tms?: SystemHotelCalc };

export type SystemSearchInfo = {
  enabled: boolean;
  note?: string;
  status?: number;
  ms?: number;
  error?: string;
  count: number;
  policies: HotelFeePolicy[];
  policy: HotelFeePolicy | null;
  policyWarnings: string[];
};

export type HotelCondition = {
  id: string;
  description: string;
  location: { term: string; id?: number; name?: string; searchType?: string; isDomestic?: boolean };
  checkIn: string;
  checkOut: string;
  nights: number;
  rooms: number;
  adults: number;
  children: number;
  childrenAges: number[];
  searchedAt: string;
  error?: string;
  web: SystemSearchInfo;
  tms: SystemSearchInfo;
  hotels: HotelRow[];
};

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function renderSteps(steps: PriceStep[]): string {
  return `<div class="steps">${steps
    .map(
      (s) =>
        `<span class="step${s.op === "=" ? " eq" : ""}">${s.op ? `<i>${esc(s.op)}</i>` : ""}<b>${fmt(s.value)}</b><small>${esc(s.label)}${
          s.note ? ` · ${esc(s.note)}` : ""
        }</small></span>`
    )
    .join("")}</div>`;
}

function renderCalc(title: string, calc: PriceCalc | undefined): string {
  if (!calc) return "";
  const original = calc.originalPrice ? ` <s title="giá gạch = giá + savingAmount">${fmt(calc.originalPrice)}</s>` : "";
  const warn = calc.warnings.map((w) => `<div class="warn">⚠ ${esc(w)}</div>`).join("");
  return `<div class="calc"><div class="calc-h"><span>${esc(title)}</span><strong>${fmt(calc.result)}</strong>${original}</div>${renderSteps(calc.steps)}${warn}</div>`;
}

function rateText(r: HotelRoom["perRoomPerNightRate"]): string {
  if (!r) return "—";
  return `excl ${fmt(r.exclusive)} · tax ${fmt(r.tax)} · fees ${fmt(r.fees)} · incl ${fmt(r.inclusive)}`;
}

/**
 * List trả giá của phòng rẻ nhất (basePrice = exclusive, setTotalPrice = inclusive). Detail gọi sau đó
 * có thể ra giá khác (giá sống, đổi giữa 2 lần gọi) → cảnh báo để biết giá list và detail không cùng gốc.
 */
export function listDetailGap(r: HotelRecord, room: HotelRoom | undefined): string | null {
  const p = room?.perRoomPerNightRate;
  if (!p || r.basePrice == null || r.basePrice === p.exclusive) return null;
  const incl = r.setTotalPrice != null && r.setTotalPrice !== p.inclusive ? `, setTotalPrice ${fmt(r.setTotalPrice)} ≠ inclusive ${fmt(p.inclusive)}` : "";
  return `Giá gốc list ≠ phòng rẻ nhất ở detail: basePrice ${fmt(r.basePrice)} ≠ exclusive ${fmt(p.exclusive)}${incl}`;
}

function renderRawRecord(r: HotelRecord): string {
  const cpn = r.costPerNight;
  const parts = [
    `basePrice (exclusive) <b>${r.basePrice == null ? "—" : fmt(r.basePrice)}</b>`,
    r.taxAndServiceFree != null && `taxAndServiceFree ${fmt(r.taxAndServiceFree)}`,
    r.setTotalPrice != null && `setTotalPrice (inclusive) ${fmt(r.setTotalPrice)}`,
    cpn && `costPerNight: ${rateText(cpn)}`,
    r.basePriceBeforePromo != null && `basePriceBeforePromo ${fmt(r.basePriceBeforePromo)}`,
    r.promotionDetails?.savingAmount && `savingAmount ${fmt(r.promotionDetails.savingAmount)}`,
    r.supplier && `supplier ${esc(r.supplier)}`,
  ].filter(Boolean);
  return `<div class="raw">${parts.join(" · ")}</div>`;
}

const FEE_CLASS: Record<SystemFeeStatus, string> = { KHỚP: "ok", LỆCH: "bad", "KHÔNG ÁP": "muted", "THIẾU DỮ LIỆU": "warnc" };

/** Khối "Phí hệ thống": phí trong priceToken ↔ tool tính lại, giá BE ↔ NCC + phí, giá FE trên giá BE ↔ trên giá kỳ vọng. */
function renderSystemFee(f: SystemFeeResult | undefined): string {
  if (!f) return "";
  const rows = [
    f.supplier && ["Giá NCC/phòng/đêm (rate)", `excl ${fmt(f.supplier.exclusive)} · incl ${fmt(f.supplier.inclusive)}`],
    f.tokenFee != null && ["Phí system trong priceToken", fmt(f.tokenFee)],
    f.expectedFee != null && ["Phí system tool tính lại", fmt(f.expectedFee)],
    f.beInclusive != null && ["rate.inclusive BE trả", fmt(f.beInclusive)],
    f.rooms != null && ["Phòng × đêm (CMS suy từ response)", `${f.rooms} × ${f.nights}`],
    ...(f.fe ?? []).map((x) => [x.label, `${fmt(x.be)} (trên giá BE) · ${fmt(x.expected)} (NCC + phí tính lại)${x.supplier != null ? ` · ${fmt(x.supplier)} (nếu không có phí system)` : ""}`]),
  ].filter((r): r is string[] => !!r);
  return `<div class="sub fee"><b>Phí hệ thống</b> <span class="tag ${FEE_CLASS[f.status]}">${esc(f.status)}</span> ${f.clientId ? `<span class="muted">${esc(f.clientId)}</span>` : ""}${
    f.tokenExpired ? ' <span class="tag">token hết hạn</span>' : ""
  }<div class="muted">${esc(f.note)}</div>${f.lines.length ? `<div class="muted">Dòng phí: ${esc(f.lines.join(" + "))}</div>` : ""}${
    rows.length ? `<table class="lines">${rows.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join("")}</table>` : ""
  }</div>`;
}

/** Khối "So với root": giá đối tác ↔ root + phí system (feeConfig) ↔ giá FE trên 2 giá. */
function renderRootCheck(title: string, r: RootCheckResult | undefined): string {
  if (!r) return "";
  const rows = [
    r.rootPrice != null && ["Root (giá gốc)", fmt(r.rootPrice)],
    r.expectedFee != null && ["+ Phí system từ feeConfig", fmt(r.expectedFee)],
    r.expectedPrice != null && ["= Kỳ vọng cho đối tác", fmt(r.expectedPrice)],
    r.partnerPrice != null && ["BE trả cho đối tác", fmt(r.partnerPrice)],
    r.actualDelta != null && ["Đối tác − root", fmt(r.actualDelta)],
    ...(r.fe ?? []).map((x) => [x.label, `${fmt(x.be)} (trên giá đối tác) · ${fmt(x.expected)} (trên giá kỳ vọng)`]),
  ].filter((x): x is string[] => !!x);
  return `<div class="sub fee"><b>${esc(title)}</b> <span class="tag ${FEE_CLASS[r.status]}">${esc(r.status)}</span><div class="muted">${esc(r.note)}</div>${
    rows.length ? `<table class="lines">${rows.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join("")}</table>` : ""
  }</div>`;
}

function renderSystem(label: string, calc: SystemHotelCalc | undefined, info: SystemSearchInfo): string {
  if (!info.enabled) return `<div class="sys off"><h4>${label}</h4><div class="muted">${esc(info.note ?? "không chạy")}</div></div>`;
  if (!calc) return `<div class="sys off"><h4>${label}</h4><div class="muted">Không có trong kết quả search của ${label}</div></div>`;
  const d = calc.detail;
  let detailHtml = "";
  if (d) {
    if (d.error) detailHtml = `<div class="warn">⚠ Detail lỗi: ${esc(d.error)}</div>`;
    else if (!d.room) detailHtml = `<div class="muted">Detail không có phòng (${d.roomCount})</div>`;
    else {
      const roomName = d.room.translatedRoomName || d.room.roomName || d.room.roomId;
      const booking = d.bookingLines?.length
        ? `<table class="lines">${d.bookingLines.map((l) => `<tr><td>${esc(l.label)}</td><td>${fmt(l.value)}</td></tr>`).join("")}</table>`
        : "";
      const roomsTable = `<details><summary>${d.rooms.length} lựa chọn phòng (${d.ms ?? "?"} ms)</summary><table class="rooms"><thead><tr><th>Phòng</th><th>perRoomPerNightRate</th><th>Phí hệ thống</th><th>Root + phí</th><th>Giá/đêm ${label}</th><th>Tổng ${label}</th></tr></thead><tbody>${d.rooms
        .map(
          (x) =>
            `<tr${x.room === d.room ? ' class="pick"' : ""}><td>${esc(x.room.translatedRoomName || x.room.roomName || x.room.roomId)}${
              x.room.promotionDetail?.savingAmount ? ` <span class="tag">-${fmt(x.room.promotionDetail.savingAmount)}</span>` : ""
            }</td><td>${rateText(x.room.perRoomPerNightRate)}</td><td>${x.systemFee ? `<span class="tag ${FEE_CLASS[x.systemFee]}">${esc(x.systemFee)}</span>` : "—"}</td><td>${
              x.root ? `<span class="tag ${FEE_CLASS[x.root]}">${esc(x.root)}</span>` : "—"
            }</td><td>${fmt(x.perNight)}</td><td>${fmt(x.total)}</td></tr>`
        )
        .join("")}</tbody></table></details>`;
      const gap = listDetailGap(calc.record, d.room);
      detailHtml = `<div class="sub">Detail — phòng rẻ nhất: <b>${esc(roomName)}</b> <span class="muted">(${rateText(d.room.perRoomPerNightRate)})</span></div>${
        gap ? `<div class="warn">⚠ ${esc(gap)}</div>` : ""
      }${renderCalc(
        "Giá/phòng/đêm ở detail",
        d.perNight
      )}${renderCalc(label === "WEB" ? "Booking — tổng tiền" : "Tổng cả kỳ ở (đặt phòng)", d.total)}${booking}${renderSystemFee(d.systemFee)}${renderRootCheck("Detail so với root + phí system", d.root)}${roomsTable}`;
    }
  }
  return `<div class="sys"><h4>${label}</h4>${renderCalc("List — giá trên thẻ khách sạn", calc.list)}${renderRootCheck("List so với root + phí system", calc.rootList)}${detailHtml}</div>`;
}

function renderPolicy(label: string, info: SystemSearchInfo): string {
  if (!info.enabled) return `<div class="pol"><b>${label}</b>: ${esc(info.note ?? "không chạy")}</div>`;
  const hotel = info.policies.filter((p) => p.productType === "HOTEL");
  const chosen = info.policy
    ? `<b>${esc(info.policy.name ?? info.policy.id)}</b> (priority ${info.policy.priority}): ${flattenFeeConfigs(info.policy.feeConfigs)
        .map((c) => esc(describeConfig(c)))
        .join(" + ")}`
    : "<b>không có policy markup</b> → giá hiển thị = giá gốc";
  const others = hotel
    .filter((p) => p !== info.policy)
    .map((p) => `${esc(p.name ?? p.id)} [${esc(p.status)}, priority ${p.priority}]`)
    .join("; ");
  const warn = info.policyWarnings.map((w) => `<div class="warn">⚠ ${esc(w)}</div>`).join("");
  const err = info.error ? `<div class="warn">⚠ Search lỗi: ${esc(info.error)}</div>` : "";
  return `<div class="pol"><b>${label}</b> — ${info.count} khách sạn, ${info.ms ?? "?"} ms. Policy áp dụng: ${chosen}${
    others ? `<div class="muted">Policy HOTEL khác: ${others}</div>` : ""
  }${warn}${err}</div>`;
}

export type RunOptions = { hotels: number; noDetail: boolean };

/**
 * Lệnh chạy lại đúng điều kiện này 1 lần: cùng case, địa điểm (từ khoá đã search), ngày nhận phòng,
 * số đêm, phòng, khách, tuổi trẻ em, số khách sạn. Giá là giá sống nên kết quả có thể khác lần trước.
 */
export function rerunCommand(c: HotelCondition, opts: RunOptions): string {
  const caseId = c.id.replace(/^cond-\d+-/, "");
  return [
    "yarn hotel:price --count 1",
    `--case ${caseId}`,
    `--${c.location.searchType === "HOTEL" ? "hotel" : "loc"} "${c.location.term.replace(/"/g, "")}"`,
    `--in ${c.checkIn}`,
    `--nights ${c.nights}`,
    `--rooms ${c.rooms}`,
    `--adt ${c.adults}`,
    `--chd ${c.children}`,
    c.children ? `--ages ${c.childrenAges.join(",")}` : "",
    `--hotels ${opts.hotels}`,
    opts.noDetail ? "--no-detail" : "",
  ]
    .filter(Boolean)
    .join(" ");
}

function renderCondition(c: HotelCondition, opts: RunOptions): string {
  const guests = `${c.rooms} phòng · ${c.adults} NL${c.children ? ` · ${c.children} TE (${c.childrenAges.join(", ")} tuổi)` : ""}`;
  const loc = `${esc(c.location.name ?? c.location.term)}${c.location.id ? ` <span class="muted">#${c.location.id} ${esc(c.location.searchType ?? "")}${c.location.isDomestic === false ? " · quốc tế" : c.location.isDomestic ? " · nội địa" : ""}</span>` : ""}`;
  const hotels = c.hotels
    .map(
      (h, i) => `<section class="hotel"><h3>${i + 1}. ${esc(h.name)} <span class="muted">#${h.hotelId}${
        (h.web ?? h.tms)?.record.starRating ? ` · ${esc((h.web ?? h.tms)!.record.starRating)}★` : ""
      }</span></h3>${renderRawRecord((h.web ?? h.tms)!.record)}<div class="cols">${renderSystem("WEB", h.web, c.web)}${renderSystem("TMS", h.tms, c.tms)}</div></section>`
    )
    .join("");
  return `<article class="cond" id="${esc(c.id)}"><h2>${esc(c.id)} · ${loc}</h2><div class="meta">${esc(c.description)} — ${c.checkIn} → ${c.checkOut} (${c.nights} đêm) · ${guests} · search lúc ${esc(
    c.searchedAt
  )}</div><div class="rerun"><span class="muted">Chạy lại điều kiện này:</span> <code>${esc(rerunCommand(c, opts))}</code> <button type="button" class="copy">Copy</button></div>${
    c.error ? `<div class="warn">⚠ ${esc(c.error)}</div>` : ""
  }${renderPolicy("WEB", c.web)}${renderPolicy("TMS", c.tms)}${hotels}</article>`;
}

const CSS = `
:root{--bg:#f6f7f9;--card:#fff;--fg:#1d2430;--muted:#6b7380;--line:#e3e6eb;--accent:#1f6feb;--eq:#e8f1ff;--warn:#b54708;--warnbg:#fff4e5;--pick:#f0f7ff;--ok:#1a7f37;--bad:#cf222e}
@media (prefers-color-scheme:dark){:root{--bg:#111418;--card:#1a1f26;--fg:#e6e9ee;--muted:#9aa3ae;--line:#2c333d;--accent:#58a6ff;--eq:#16263d;--warn:#f0b35a;--warnbg:#2b2112;--pick:#16263d;--ok:#3fb950;--bad:#f85149}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;padding:16px}
h1{font-size:20px;margin:0 0 4px}h2{font-size:17px;margin:0 0 4px}h3{font-size:15px;margin:0 0 4px}h4{margin:0 0 6px;font-size:13px;letter-spacing:.05em;color:var(--accent)}
.muted{color:var(--muted);font-weight:normal}.meta{color:var(--muted);margin-bottom:8px}
nav a{margin-right:12px;color:var(--accent)}
.cond{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px;margin:16px 0}
.pol{border-left:3px solid var(--accent);padding:4px 10px;margin:6px 0}
.hotel{border-top:1px solid var(--line);padding-top:12px;margin-top:12px}
.raw{font-size:12px;color:var(--muted);margin-bottom:8px}
.cols{display:grid;grid-template-columns:1fr 1fr;gap:12px}@media (max-width:900px){.cols{grid-template-columns:1fr}}
.sys{border:1px solid var(--line);border-radius:8px;padding:10px;min-width:0}.sys.off{opacity:.7}
.calc{margin:6px 0 10px}.calc-h{display:flex;gap:8px;align-items:baseline}.calc-h strong{font-size:16px}.calc-h s{color:var(--muted)}
.steps{display:flex;flex-wrap:wrap;gap:4px;margin-top:4px}
.step{display:inline-flex;align-items:baseline;gap:4px;border:1px solid var(--line);border-radius:6px;padding:2px 6px;font-size:12px}
.step i{font-style:normal;font-weight:700;color:var(--accent)}.step small{color:var(--muted)}.step.eq{background:var(--eq)}
.sub{margin-top:8px}.warn{color:var(--warn);background:var(--warnbg);border-radius:4px;padding:2px 6px;margin:4px 0;font-size:12px}
table{border-collapse:collapse;width:100%;font-size:12px;margin:6px 0}td,th{border-bottom:1px solid var(--line);padding:3px 6px;text-align:left;vertical-align:top}td:last-child,th:last-child{text-align:right}
.rooms td:nth-child(5),.rooms th:nth-child(5){text-align:right}.rooms tr.pick{background:var(--pick)}
.tag{font-size:11px;border:1px solid var(--line);border-radius:4px;padding:0 4px}
.tag.ok{color:var(--ok);border-color:var(--ok)}.tag.bad{color:var(--bad);border-color:var(--bad)}.tag.warnc{color:var(--warn);border-color:var(--warn)}
.fee{border-left:3px solid var(--line);padding-left:8px}
details{margin-top:6px}summary{cursor:pointer;color:var(--accent)}
.rerun{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:4px 0 8px;font-size:12px}
.rerun code{background:var(--bg);border:1px solid var(--line);border-radius:4px;padding:2px 6px;overflow-wrap:anywhere;user-select:all}
.copy{font:inherit;font-size:12px;padding:2px 10px;border:1px solid var(--line);border-radius:4px;background:var(--card);color:var(--accent);cursor:pointer}
`;

/** Nút Copy cạnh lệnh chạy lại (dùng chung cho report.html và trang tổng quan). */
export const COPY_SCRIPT = `<script>document.addEventListener("click",function(e){var b=e.target.closest&&e.target.closest(".copy");if(!b)return;var t=b.parentNode.querySelector("code").textContent;function done(){b.textContent="Đã copy";setTimeout(function(){b.textContent="Copy"},1500)}if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(t).then(done,fallback)}else fallback();function fallback(){var r=document.createRange();r.selectNodeContents(b.parentNode.querySelector("code"));var s=getSelection();s.removeAllRanges();s.addRange(r);try{document.execCommand("copy");done()}catch(_){b.textContent="Ctrl+C"}}})</script>`;

/** Ghi report.html + summary.csv + raw.json vào thư mục kết quả, trả đường dẫn report.html. */
export type SystemFeeMeta = { note: string; clients: { clientId?: string; lines: string[] }[] };

export function writeHotelPriceReport(
  outDir: string,
  conditions: HotelCondition[],
  meta: { startedAt: string; apiUrl: string; systemFee?: SystemFeeMeta } & RunOptions
): string {
  fs.mkdirSync(outDir, { recursive: true });
  const nav = conditions.map((c) => `<a href="#${esc(c.id)}">${esc(c.id)} ${esc(c.location.name ?? c.location.term)} (${c.hotels.length})</a>`).join("");
  const html = `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Giá khách sạn</title><style>${CSS}</style></head><body>
<h1>Giá khách sạn — web vs TMS (chỉ hiển thị, không so sánh)</h1>
<div class="meta">Chạy lúc ${esc(meta.startedAt)} · API ${esc(meta.apiUrl)} · ${conditions.length} điều kiện. Mỗi khách sạn: giá gốc API trả → từng bước FE cộng markup → giá hiển thị. Công thức xem tests/hotel-price/README.md.</div>
${
    meta.systemFee
      ? `<div class="pol"><b>Phí hệ thống (policy HOTEL của system)</b> — ${esc(meta.systemFee.note)}${meta.systemFee.clients
          .map((c) => `<div class="muted">${esc(c.clientId ?? "(không đọc được clientId)")}: ${esc(c.lines.join(" + ") || "không có dòng phí")}</div>`)
          .join("")}</div>`
      : ""
  }<nav>${nav}</nav>${conditions.map((c) => renderCondition(c, meta)).join("")}${COPY_SCRIPT}</body></html>`;
  const file = path.join(outDir, "report.html");
  fs.writeFileSync(file, html, "utf-8");

  const csvRows = [
    ["condition", "location", "checkIn", "nights", "rooms", "adults", "children", "hotelId", "hotelName", "basePrice", "excl", "tax", "fees", "incl", "webList", "webDetailPerNight", "webBookingTotal", "tmsList", "tmsDetailPerNight", "tmsStayTotal",
     "webSystemFeeStatus", "webSystemFeeToken", "webSystemFeeExpected", "tmsSystemFeeStatus", "tmsSystemFeeToken", "tmsSystemFeeExpected",
     "webRootListStatus", "webRootDetailStatus", "tmsRootListStatus", "tmsRootDetailStatus"],
  ];
  const feeCols = (f: SystemFeeResult | undefined) => [f?.status ?? "", String(f?.tokenFee ?? ""), String(f?.expectedFee ?? "")];
  const rootCols = (c: SystemHotelCalc | undefined) => [c?.rootList?.status ?? "", c?.detail?.root?.status ?? ""];
  for (const c of conditions) {
    for (const h of c.hotels) {
      const rec = (h.web ?? h.tms)!.record;
      const cpn = rec.costPerNight;
      csvRows.push([
        c.id, c.location.name ?? c.location.term, c.checkIn, String(c.nights), String(c.rooms), String(c.adults), String(c.children),
        String(h.hotelId), h.name, String(rec.basePrice ?? ""), String(cpn?.exclusive ?? ""), String(cpn?.tax ?? ""), String(cpn?.fees ?? ""), String(cpn?.inclusive ?? ""),
        String(h.web?.list.result ?? ""), String(h.web?.detail?.perNight?.result ?? ""), String(h.web?.detail?.total?.result ?? ""),
        String(h.tms?.list.result ?? ""), String(h.tms?.detail?.perNight?.result ?? ""), String(h.tms?.detail?.total?.result ?? ""),
        ...feeCols(h.web?.detail?.systemFee), ...feeCols(h.tms?.detail?.systemFee),
        ...rootCols(h.web), ...rootCols(h.tms),
      ]);
    }
  }
  const csv = csvRows.map((r) => r.map((v) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)).join(",")).join("\n");
  fs.writeFileSync(path.join(outDir, "summary.csv"), "﻿" + csv, "utf-8");

  // Số liệu từng điều kiện cho trang tổng quan (scripts/hotel-price-reports.js).
  const overview = conditions.map((c) => ({
    id: c.id,
    description: c.description,
    location: c.location.name ?? c.location.term,
    isDomestic: c.location.isDomestic,
    checkIn: c.checkIn,
    nights: c.nights,
    rooms: c.rooms,
    adults: c.adults,
    children: c.children,
    error: c.error ?? c.web.error ?? null,
    webCount: c.web.count,
    webMs: c.web.ms ?? null,
    webPolicy: c.web.policy?.name ?? null,
    tmsCount: c.tms.count,
    tmsMs: c.tms.note ? null : c.tms.ms ?? null,
    tmsPolicy: c.tms.policy?.name ?? null,
    tmsUsesWebData: !!c.tms.note,
    policyWarnings: [...new Set([...c.web.policyWarnings, ...c.tms.policyWarnings])],
    hotels: c.hotels.length,
    listDetailGaps: c.hotels.filter((h) => h.web && listDetailGap(h.web.record, h.web.detail?.room)).length,
    detailErrors: c.hotels.filter((h) => h.web?.detail?.error || h.tms?.detail?.error).length,
    systemFeeMismatches: c.hotels.filter((h) => h.web?.detail?.systemFee?.status === "LỆCH" || h.tms?.detail?.systemFee?.status === "LỆCH").length,
    rootMismatches: c.hotels.filter((h) => [h.web, h.tms].some((s) => s?.rootList?.status === "LỆCH" || s?.detail?.root?.status === "LỆCH")).length,
    rerun: rerunCommand(c, meta),
  }));
  fs.writeFileSync(path.join(outDir, "overview.json"), JSON.stringify({ startedAt: meta.startedAt, apiUrl: meta.apiUrl, conditions: overview }, null, 2), "utf-8");
  return file;
}

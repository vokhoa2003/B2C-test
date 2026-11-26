import fs from "fs";
import path from "path";
import type { SpecialConfig } from "../../helpers/specialInventoryAdmin";
import type { SpecialCase } from "./cases";
import type { CheckStatus, FlightRow } from "./expectations";
import { worst } from "./expectations";
import type { FeOfferResult } from "./feCheck";
import type { MetaRow } from "./metaCheck";

/** Kết quả 1 lượt search: API ↔ DB, Meta, FE (stage nào không chạy thì `skipped`). */
export type CaseResult = {
  case: SpecialCase;
  api: { status: number; ms: number; error?: string; fareDataCount: number; rows: FlightRow[] };
  meta: { skipped?: string; status?: number; ms?: number; error?: string; rows: MetaRow[] };
  fe: { skipped?: string; url?: string; error?: string; cards?: number; offers: FeOfferResult[] };
};

export type StageSummary = { cases: number; rows: number; FAIL: number; WARN: number; INFO: number; PASS: number };

const esc = (v: unknown) => String(typeof v === "string" ? v : v === undefined || v === null ? "" : JSON.stringify(v)).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const money = (v: number | null | undefined) => (v === null || v === undefined ? "—" : Math.round(v).toLocaleString("vi-VN"));
const badge = (s: CheckStatus) => `<span class="b ${s}">${s}</span>`;

export const apiStatus = (r: CaseResult): CheckStatus => (r.api.error ? "FAIL" : worst(r.api.rows));
export const metaStatus = (r: CaseResult): CheckStatus | null => (r.meta.skipped ? null : r.meta.error ? "FAIL" : worst(r.meta.rows));
export const feStatus = (r: CaseResult): CheckStatus | null =>
  r.fe.skipped ? null : r.fe.error ? "FAIL" : worst(r.fe.offers.map((o) => ({ status: worst(o.checks) })));

export function summarize(results: CaseResult[]) {
  const sum = (rows: { status: CheckStatus }[], ran: number): StageSummary => {
    const s: StageSummary = { cases: ran, rows: rows.length, FAIL: 0, WARN: 0, INFO: 0, PASS: 0 };
    for (const r of rows) s[r.status]++;
    return s;
  };
  const metaRan = results.filter((r) => !r.meta.skipped);
  const feRan = results.filter((r) => !r.fe.skipped);
  return {
    api: sum([...results.flatMap((r) => r.api.rows), ...results.filter((r) => r.api.error).map(() => ({ status: "FAIL" as const }))], results.length),
    meta: sum([...metaRan.flatMap((r) => r.meta.rows), ...metaRan.filter((r) => r.meta.error).map(() => ({ status: "FAIL" as const }))], metaRan.length),
    fe: sum([...feRan.flatMap((r) => r.fe.offers.map((o) => ({ status: worst(o.checks) }))), ...feRan.filter((r) => r.fe.error).map(() => ({ status: "FAIL" as const }))], feRan.length),
  };
}

/** Bản gọn để ghi result.json (bỏ fareData / flight thô). */
function slimRow(r: FlightRow) {
  const { offer, rule, ...rest } = r;
  return {
    ...rest,
    rule: rule && { id: rule.id, sourceId: rule.sourceId, flightNumber: rule.flightNumber, departureTime: rule.departureTime, totalPrice: rule.totalPrice, discountAmount: rule.discountAmount },
    offer: offer && { fareType: offer.fareType, flightValue: offer.inventory.flightValue, displayTotal: offer.displayTotal, cabinClass: offer.inventory.cabinClass },
  };
}

const STYLE = `
:root{--bg:#f6f7f9;--card:#fff;--fg:#1d2433;--muted:#667085;--line:#e4e7ec;--accent:#1f6feb;--pass:#067647;--fail:#b42318;--warn:#b54708;--info:#475467;--failbg:#fdecec;--warnbg:#fff4e5;--mis:#6941c6;--misbg:#f4f3ff;--sug:#c11574;--sugbg:#fdf2fa}
@media (prefers-color-scheme:dark){:root{--bg:#111418;--card:#1a1f26;--fg:#e6e8ee;--muted:#98a2b3;--line:#2c333d;--accent:#58a6ff;--pass:#47cd89;--fail:#f97066;--warn:#fdb022;--info:#98a2b3;--failbg:#2d1517;--warnbg:#2b2112;--mis:#b692f6;--misbg:#221a3a;--sug:#f670c7;--sugbg:#3a1530}}
*{box-sizing:border-box}body{background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;padding:16px}
h1{font-size:20px;margin:0 0 4px}.muted{color:var(--muted)}a{color:var(--accent)}code{font-size:12px;overflow-wrap:anywhere}
.tabs{display:flex;flex-wrap:wrap;gap:6px;margin:14px 0 6px;border-bottom:1px solid var(--line)}
.tab{font:inherit;border:1px solid var(--line);border-bottom:0;background:var(--bg);color:var(--fg);padding:7px 14px;border-radius:8px 8px 0 0;cursor:pointer}
.tab[aria-selected=true]{background:var(--card);font-weight:600;color:var(--accent)}.tab small{color:var(--muted);font-weight:normal}
.panel{display:none}.panel.on{display:block}
details{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:8px 12px;margin:10px 0}summary{cursor:pointer;font-weight:600}
.wrap{overflow-x:auto}table{border-collapse:collapse;width:100%;margin:8px 0;font-size:13px}th,td{border-bottom:1px solid var(--line);padding:5px 8px;text-align:left;vertical-align:top}
th{font-weight:600;color:var(--muted);font-size:12px;white-space:nowrap}.n{text-align:right;white-space:nowrap}
tr.FAIL{background:var(--failbg)}tr.WARN{background:var(--warnbg)}tr.MISMATCH{background:var(--misbg)}
.b.MISMATCH{color:var(--mis);border-color:var(--mis)}tr.MISMATCH td:first-child{box-shadow:inset 3px 0 var(--mis)}
.SUGGEST{display:inline-block;margin-top:3px;padding:1px 6px;border-radius:4px;background:var(--sugbg);color:var(--sug);font-weight:600}
.b{display:inline-block;font-size:11px;font-weight:700;border-radius:4px;padding:0 6px;border:1px solid currentColor}
.PASS{color:var(--pass)}.FAIL{color:var(--fail)}.WARN{color:var(--warn)}.INFO{color:var(--info)}
ul{margin:4px 0;padding-left:18px}li{margin:1px 0}.sum{display:flex;flex-wrap:wrap;gap:12px;margin:4px 0}
img{max-width:100%;border:1px solid var(--line);border-radius:6px;margin:4px 0}`;

const counts = (s: StageSummary) => `${s.FAIL ? `<span class="FAIL">${s.FAIL} FAIL</span> · ` : ""}${s.WARN ? `<span class="WARN">${s.WARN} WARN</span> · ` : ""}${s.PASS + s.INFO} ổn`;

function checkList(checks: { status: CheckStatus; item: string; expected?: unknown; actual?: unknown; note?: string }[]) {
  return `<ul>${checks.map((c) => `<li class="${c.status}">${c.status} ${esc(c.item)}${c.expected !== undefined ? ` · cần <b>${esc(c.expected)}</b>` : ""}${c.actual !== undefined ? ` · có <b>${esc(c.actual)}</b>` : ""}${c.note ? ` <span class="muted">(${esc(c.note)})</span>` : ""}</li>`).join("")}</ul>`;
}

/** SKYJOY: dư địa + giá kho tối đa / khách còn thoả; SERIES: giá bán kho rẻ hơn API bao nhiêu. */
function spreadCell(x: FlightRow) {
  const s = x.spread;
  if (!s) return "—";
  const sign = (v: number) => (v > 0 ? "+" : "") + money(v);
  if (x.fareType === "ISSK")
    return (s.margin ?? 0) > 0
      ? `dư <b class="PASS">${sign(s.margin ?? 0)}</b><br><span class="muted">giá kho nâng được tới ${money(s.maxUnitPrice)}/khách<br>giá bán thực ${money(s.sellingTotal)}</span>`
      : `thiếu <b class="FAIL">${money(-(s.margin ?? 0))}</b><br><span class="muted">cần hạ giá kho ≤ ${money(s.maxUnitPrice)}/khách</span>`;
  const cur = s.markupPerPax ?? 0;
  const suggest =
    s.baseUnitPrice == null
      ? ""
      : s.suggestedMarkup == null
        ? `<br><span class="SUGGEST">không markup nào thoả — giá gốc + discount ≥ API</span>`
        : `<br><span class="SUGGEST">đề xuất markup ${money(s.suggestedMarkup)}/khách${s.suggestedMarkup < cur ? ` (giảm ${money(cur - s.suggestedMarkup)} để còn bán)` : s.suggestedMarkup > cur ? ` (còn tăng được ${money(s.suggestedMarkup - cur)})` : ""}</span>`;
  const markup = s.baseUnitPrice != null
    ? `<br><span class="muted">giá gốc ${money(s.baseUnitPrice)}/khách + markup ${money(cur)}</span><br>markup tối đa còn thoả <b class="${(s.maxMarkupPerPax ?? 0) >= cur ? "PASS" : "FAIL"}">${money(s.maxMarkupPerPax)}</b>/khách${suggest}`
    : "";
  return `API − giá bán = <b class="${(s.gap ?? 0) > 0 ? "PASS" : "FAIL"}">${sign(s.gap ?? 0)}</b><br><span class="muted">bán ${money(s.sellingTotal)} · dư sau discount ${sign(s.margin ?? 0)}</span>${markup}`;
}

function apiPanel(results: CaseResult[]) {
  return results
    .map((r) => {
      const st = apiStatus(r);
      const head = `${badge(st)} ${esc(r.case.id)} <span class="muted">[${esc(r.case.sources.join(", "))}] · ${r.api.fareDataCount} fareData · ${r.api.rows.length} chuyến · ${r.api.ms} ms</span>`;
      if (r.api.error) return `<details open><summary>${head}</summary><p class="FAIL">${esc(r.api.error)}</p></details>`;
      const rows = r.api.rows
        .map((x) => {
          const db = x.rule ? `<code>${esc(x.rule.id.slice(0, 8))}</code> ${esc(x.dbTime ?? "giờ: —")}<br>kho ${money(x.rule.totalPrice)} · disc ${money(x.rule.discountAmount ?? 0)}` : "—";
          const actual = x.offer ? `<b>${money(x.offer.displayTotal)}</b> <span class="muted">${esc(x.offer.inventory.cabinClass)}</span>` : "không có";
          return `<tr class="${x.mismatch ? "MISMATCH" : x.status}"><td><b>${esc(x.flightNumber)}</b></td><td>${x.fareType}</td><td>${db}</td><td>${esc(x.apiTime ?? "—")}</td><td class="n">${x.vendor ? `${money(x.vendor.total)}<br><span class="muted">${esc(x.vendor.cabin)}</span>` : "—"}</td><td class="n">${money(x.reference)}${x.conditionOk === null ? "" : x.conditionOk ? ' <span class="PASS">&lt;</span>' : ' <span class="muted">≥</span>'}</td><td>${spreadCell(x)}</td><td>${x.expected}${x.expectedTotal !== null ? `<br><b>${money(x.expectedTotal)}</b>` : ""}</td><td>${actual}</td><td>${x.mismatch ? `<span class="b MISMATCH">LỆCH TT</span> ` : badge(x.status)} ${esc(x.note)}<details><summary class="muted">${x.checks.length} kiểm tra</summary>${checkList(x.checks)}</details></td></tr>`;
        })
        .join("");
      return `<details ${st === "FAIL" || st === "WARN" ? "open" : ""}><summary>${head}</summary><div class="wrap"><table><tr><th>Số hiệu</th><th>Loại</th><th>Dòng DB</th><th>Giờ API</th><th class="n">API rẻ nhất (gồm markup)</th><th class="n">Kho + discount</th><th>Khoảng lệch</th><th>Kỳ vọng</th><th>API trả</th><th>Kết quả</th></tr>${rows || '<tr><td colspan="10" class="muted">Không có dòng DB nào áp vào lượt này</td></tr>'}</table></div></details>`;
    })
    .join("");
}

function metaPanel(results: CaseResult[]) {
  return results
    .map((r) => {
      if (r.meta.skipped) return `<details><summary><span class="muted">${esc(r.case.id)} — bỏ qua: ${esc(r.meta.skipped)}</span></summary></details>`;
      const st = metaStatus(r)!;
      const head = `${badge(st)} ${esc(r.case.id)} <span class="muted">· ${r.meta.rows.length} chuyến có vé đặc biệt · ${r.meta.ms ?? "—"} ms</span>`;
      if (r.meta.error) return `<details open><summary>${head}</summary><p class="FAIL">${esc(r.meta.error)}</p></details>`;
      const rows = r.meta.rows
        .map((m) => `<tr class="${m.status}"><td><b>${esc(m.flightNumber)}</b></td><td>${esc(m.fareType)}</td><td class="n">${money(m.teTotal)}</td><td class="n">${m.meta ? `<b>${money(m.meta.total)}</b>${m.meta.serviceFee ? `<br><span class="muted">phí ${money(m.meta.serviceFee)}</span>` : ""}${m.meta.voucher ? `<br><span class="WARN">voucher ${money(m.meta.voucher)}</span>` : ""}` : "—"}</td><td>${m.others.map((o) => `${esc(o.cabin)}${o.fareType ? ` ${o.fareType}` : ""}: ${money(o.total)}`).join("<br>") || "—"}</td><td>${badge(m.status)} ${esc(m.note)}</td></tr>`)
        .join("");
      return `<details ${st === "FAIL" || st === "WARN" ? "open" : ""}><summary>${head}</summary><div class="wrap"><table><tr><th>Số hiệu</th><th>Loại</th><th class="n">TE (cả đoàn)</th><th class="n">Meta</th><th>Item khác của chuyến trên meta</th><th>Kết quả</th></tr>${rows || '<tr><td colspan="6" class="muted">TE không có offer đặc biệt nào ở lượt này</td></tr>'}</table></div></details>`;
    })
    .join("");
}

function fePanel(results: CaseResult[], runDir: string) {
  return results
    .map((r) => {
      if (r.fe.skipped) return `<details><summary><span class="muted">${esc(r.case.id)} — bỏ qua: ${esc(r.fe.skipped)}</span></summary></details>`;
      const st = feStatus(r)!;
      const head = `${badge(st)} ${esc(r.case.id)} <span class="muted">· ${r.fe.cards ?? 0} card · ${r.fe.offers.length} offer đặc biệt</span>`;
      const link = r.fe.url ? `<p class="muted"><a href="${esc(r.fe.url)}">${esc(r.fe.url)}</a></p>` : "";
      if (r.fe.error) return `<details open><summary>${head}</summary>${link}<p class="FAIL">${esc(r.fe.error)}</p></details>`;
      const rows = r.fe.offers
        .map((o) => {
          const s = worst(o.checks);
          const drawer = (o.drawer ?? []).map((f) => `${esc(f.className)}: ${money(f.price)}${f.oldPrice ? ` <s class="muted">${money(f.oldPrice)}</s>` : ""}`).join("<br>");
          const img = o.screenshot ? `<br><img src="${esc(o.screenshot.replace(/\\/g, "/"))}" alt="card ${esc(o.flightKey)}" loading="lazy">` : "";
          return `<tr class="${s}"><td><b>${esc(o.flightKey.split("|")[0])}</b> ${esc(o.depTime)}</td><td>${o.fareType}</td><td class="n"><b>${money(o.expectedPerPax)}</b>${o.excludeFees ? '<br><span class="muted">không markup</span>' : `<br><span class="muted">gồm markup ${money(o.fees)}</span>`}</td><td class="n">${o.card ? money(o.card.priceMain) : '<span class="FAIL">không có card</span>'}${o.card?.voucherBadge ? `<br><span class="WARN">voucher ${money(o.card.voucherBadge)}</span>` : ""}</td><td>${drawer || "—"}</td><td>${badge(s)}${checkList(o.checks)}${img}</td></tr>`;
        })
        .join("");
      return `<details ${st === "FAIL" || st === "WARN" ? "open" : ""}><summary>${head}</summary>${link}<div class="wrap"><table><tr><th>Số hiệu</th><th>Loại</th><th class="n">Giá cần hiện / khách</th><th class="n">Card</th><th>Drawer (hạng: giá)</th><th>Kết quả</th></tr>${rows || '<tr><td colspan="6" class="muted">Response trang không có offer đặc biệt</td></tr>'}</table></div></details>`;
    })
    .join("");
}

export function writeReport(dir: string, data: { results: CaseResult[]; dbConfig: SpecialConfig; command?: string; rulesCount: number }): string {
  const s = summarize(data.results);
  fs.writeFileSync(
    path.join(dir, "result.json"),
    JSON.stringify(
      {
        version: 2,
        summary: s,
        cases: data.results.map((r) => ({
          case: r.case,
          api: { ...r.api, rows: r.api.rows.map(slimRow) },
          meta: r.meta,
          fe: { ...r.fe, offers: r.fe.offers.map(({ card, ...o }) => ({ ...o, card: card && { priceMain: card.priceMain, voucherBadge: card.voucherBadge } })) },
        })),
      },
      null,
      1
    )
  );

  const tab = (id: string, label: string, sum: StageSummary, ran: boolean) =>
    `<button class="tab" role="tab" data-tab="${id}" aria-selected="false">${label} <small>${ran ? counts(sum) : "không chạy"}</small></button>`;
  const html = `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Special fare</title><style>${STYLE}</style></head><body>
<h1>Special Flight Inventory — ISSK / ISSV / ISCH</h1>
<p class="muted">${new Date().toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" })} · ${data.results.length} lượt search · ${data.rulesCount} dòng DB${data.command ? ` · <code>${esc(data.command)}</code>` : ""}</p>
<p class="muted">Gốc so sánh: <b>số hiệu chuyến + ngày</b> (mỗi ngày 1 số hiệu = 1 chuyến). SERIES/SKYJOY: giá kho × khách + discount &lt; giá API rẻ nhất (SERIES: Eco; SKYJOY: mọi hạng; gồm markup, trước voucher). Giá bán SERIES/CHARTER = giá kho; SKYJOY = API rẻ nhất − discount. Config: <code>${esc(JSON.stringify(data.dbConfig))}</code></p>
<div class="tabs" role="tablist">${tab("api", "API ↔ DB", s.api, true)}${tab("meta", "Meta ↔ API", s.meta, s.meta.cases > 0)}${tab("fe", "FE hiển thị", s.fe, s.fe.cases > 0)}</div>
<section class="panel" id="p-api">${apiPanel(data.results)}</section>
<section class="panel" id="p-meta">${metaPanel(data.results)}</section>
<section class="panel" id="p-fe">${fePanel(data.results, dir)}</section>
<script>(function(){var tabs=[].slice.call(document.querySelectorAll(".tab"));function show(id){tabs.forEach(function(t){t.setAttribute("aria-selected",t.dataset.tab===id)});[].forEach.call(document.querySelectorAll(".panel"),function(p){p.classList.toggle("on",p.id==="p-"+id)});try{localStorage.setItem("sf-tab",id)}catch(e){}}tabs.forEach(function(t){t.addEventListener("click",function(){show(t.dataset.tab)})});var saved;try{saved=localStorage.getItem("sf-tab")}catch(e){}show(location.hash.slice(1)||saved||"api")})()</script>
</body></html>`;
  const file = path.join(dir, "report.html");
  fs.writeFileSync(file, html);
  return file;
}

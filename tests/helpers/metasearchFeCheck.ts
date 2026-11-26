import fs from "fs";
import path from "path";
import { Page } from "@playwright/test";
import { openResultAndCapture, saveResponses } from "../fe-flight/lib/searchCapture";
import { readCards, loadAllCards, CARD_SELECTOR, UiCard } from "../fe-flight/lib/resultReader";
import { buildExpectedCards, legKey } from "../fe-flight/lib/expectedCards";
import { compareCards, CardResult, CompareSummary } from "../fe-flight/lib/compareCards";
import { FeRtResult, feRtSection } from "./metasearchFeRoundTrip";

/**
 * FE (danh sách web hiển thị) ↔ API ↔ Meta, cho 1 điều kiện MỘT CHIỀU của compare:metasearch:v2 (cờ --fe).
 *   - FE ↔ API: card web so với response `/flights/search/` CHÍNH trang nhận (logic fe:flight — tests/fe-flight).
 *   - FE ↔ Meta: mỗi chuyến meta có → card web cùng số hiệu + giờ đi/đến; giá / khách của card (giá gốc, chưa trừ
 *     voucher) = giá meta rẻ nhất của chuyến (totalAmount + estimatedVoucherDiscount) ÷ số khách.
 *     Meta trả 1 item / hạng còn card hiện hạng rẻ nhất → so với item meta rẻ nhất của chuyến.
 */

export type FeMetaStatus = "KHỚP" | "Lệch giá dưới 1k" | "LỆCH GIÁ" | "KHÔNG CÓ TRÊN FE";
export type FeMetaRow = {
  key: string;
  system: string;
  cabin: string;
  metaPerPax: number;
  cardIndex: number | null;
  cardGross: number | null;
  cardShown: number | null;
  status: FeMetaStatus;
  note: string;
};

export type FeCheckResult = {
  url: string;
  ms: number;
  error: string;
  loadedAll: boolean;
  uiCards: number;
  api: { rows: CardResult[]; summary: CompareSummary; skipped: Record<string, number> } | null;
  meta: { rows: FeMetaRow[]; ok: number; small: number; diff: number; missing: number; feOnly: number } | null;
  shots: string[];
};

const hhmm = (t: unknown) => String(t ?? "").slice(11, 16);
const fmt = (n: number | null | undefined) => (n == null ? "—" : Math.round(n).toLocaleString("vi-VN"));
const cardKey = (ui: UiCard) => ui.legs.map((l) => legKey(l.flightCodes, l.depTime, l.arrTime)).join(" + ");
/** Giá gốc trên card (trước voucher): có badge voucher + giá gạch → giá gạch; không thì giá chính. */
const cardGross = (ui: UiCard) => (ui.voucherBadge && ui.priceStrike != null ? ui.priceStrike : ui.priceMain);

/** URL trang kết quả 1 chiều — bỏ `class=economy` (FE lọc hết chuyến khi có tham số này). */
export function feResultUrl(webUrl: string): string {
  const u = new URL(webUrl);
  u.searchParams.delete("class");
  return u.toString();
}

export async function runFeCheck(
  page: Page,
  input: { webUrl: string; from: string; to: string; adults: number; children: number; infants: number; metaItems: any[]; dir: string; maxShots?: number }
): Promise<FeCheckResult> {
  const url = feResultUrl(input.webUrl);
  fs.mkdirSync(input.dir, { recursive: true });
  const cap = await openResultAndCapture(page, url);
  saveResponses(path.join(input.dir, "responses"), cap.responses);
  const out: FeCheckResult = { url, ms: cap.ms, error: cap.error, loadedAll: false, uiCards: 0, api: null, meta: null, shots: [] };
  if (cap.error) {
    await page.screenshot({ path: path.join(input.dir, "page.png") }).catch(() => {});
    await page.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
    return out;
  }
  out.loadedAll = await loadAllCards(page);
  const ui = await readCards(page);
  out.uiCards = ui.length;

  // FE ↔ API (response chính trang nhận).
  const { cards: expected, skipped } = buildExpectedCards(cap.responses, { from: input.from, to: input.to });
  const api = compareCards(ui, expected, out.loadedAll);
  out.api = { rows: api.rows, summary: api.summary, skipped };

  // FE ↔ Meta: item meta rẻ nhất mỗi chuyến (1 chiều, đúng chặng).
  const pax = Math.max(input.adults + input.children + input.infants, 1);
  const best = new Map<string, { perPax: number; system: string; cabin: string }>();
  for (const item of input.metaItems) {
    const flight = item.flights?.[0];
    const segs = flight?.segments ?? [];
    if (item.flights?.length !== 1 || !segs.length || segs[0].startPoint !== input.from || segs[segs.length - 1].endPoint !== input.to) continue;
    // Meta có lúc ghi số hiệu thiếu mã hãng ("6002", "1955") trong khi web ghi "VN6002", "9G1955" → gắn mã hãng của segment.
    const code = (s: any) => {
      const n = String(s.flightNumber ?? "").trim();
      return /^\d+$/.test(n) ? `${String(s.airline || s.operatingAirline || "").replace(/^_+/, "")}${n}` : n;
    };
    const key = legKey(segs.map(code).join(", "), hhmm(segs[0].startTime), hhmm(segs[segs.length - 1].endTime));
    const perPax = ((Number(item.totalAmount) || 0) + (Number(item.estimatedVoucherDiscount) || 0)) / pax;
    const cur = best.get(key);
    if (!cur || perPax < cur.perPax) best.set(key, { perPax, system: String(item.system ?? ""), cabin: String(flight.inventories?.[0]?.cabinClass ?? "") });
  }
  const byKey = new Map(ui.map((c) => [cardKey(c), c]));
  const rows: FeMetaRow[] = [];
  for (const [key, m] of best) {
    const card = byKey.get(key) ?? null;
    if (!card) {
      if (out.loadedAll) rows.push({ key, system: m.system, cabin: m.cabin, metaPerPax: m.perPax, cardIndex: null, cardGross: null, cardShown: null, status: "KHÔNG CÓ TRÊN FE", note: "meta có chuyến này nhưng web không hiện card" });
      continue;
    }
    const gross = cardGross(card);
    // Card hiện giá / khách hoặc tổng cả đoàn (FE mới) → so với cách gần nhất.
    const asTotal = pax > 1 && gross != null && Math.abs(gross - m.perPax * pax) < Math.abs(gross - m.perPax);
    const target = asTotal ? m.perPax * pax : m.perPax;
    const diff = gross == null ? Infinity : Math.abs(gross - target);
    const status: FeMetaStatus = diff <= 1 ? "KHỚP" : diff < 1000 ? "Lệch giá dưới 1k" : "LỆCH GIÁ";
    const note = (asTotal ? `card hiện tổng ${pax} khách (meta ${fmt(m.perPax)} × ${pax} = ${fmt(target)})` : "") + (status === "KHỚP" ? "" : `${asTotal ? " · " : ""}card ${fmt(gross)} − meta ${fmt(target)} = ${fmt((gross ?? 0) - target)}`);
    rows.push({ key, system: m.system, cabin: m.cabin, metaPerPax: m.perPax, cardIndex: card.index, cardGross: gross, cardShown: card.priceMain, status, note });
  }
  const feOnly = ui.filter((c) => !best.has(cardKey(c))).length;
  out.meta = {
    rows: rows.sort((a, b) => (a.status === "KHỚP" ? 1 : 0) - (b.status === "KHỚP" ? 1 : 0) || a.key.localeCompare(b.key)),
    ok: rows.filter((r) => r.status === "KHỚP").length,
    small: rows.filter((r) => r.status === "Lệch giá dưới 1k").length,
    diff: rows.filter((r) => r.status === "LỆCH GIÁ").length,
    missing: rows.filter((r) => r.status === "KHÔNG CÓ TRÊN FE").length,
    feOnly,
  };

  // Ảnh card có vấn đề (API hoặc meta).
  const bad = new Set<number>([...api.rows.filter((r) => r.status !== "KHỚP").map((r) => r.ui.index), ...rows.filter((r) => r.status === "LỆCH GIÁ" && r.cardIndex != null).map((r) => r.cardIndex!)]);
  for (const idx of [...bad].slice(0, input.maxShots ?? 8)) {
    const file = path.join(input.dir, `card-${idx + 1}.png`);
    const ok = await page.locator(CARD_SELECTOR).nth(idx).screenshot({ path: file, timeout: 10_000 }).then(() => true, () => false);
    if (ok) out.shots.push(file);
  }
  await page.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
  fs.writeFileSync(path.join(input.dir, "fe-result.json"), JSON.stringify({ ...out, api: out.api && { summary: out.api.summary, skipped: out.api.skipped, rows: out.api.rows.map(({ expected, ...r }) => ({ ...r, expected: expected && { key: expected.key, system: expected.system, perPax: expected.price.perPax } })) } }, null, 1));
  return out;
}

/** Tóm tắt 1 dòng cho console / verdict. */
export function feVerdict(fe: FeCheckResult | undefined): string {
  if (!fe) return "";
  if (fe.error) return `FE lỗi: ${fe.error}`;
  const a = fe.api!.summary;
  const m = fe.meta!;
  const apiBad = a.mismatched + a.notInApi + a.missingOnUi.length;
  const metaBad = m.diff + m.missing;
  return `FE ${fe.uiCards} card · ↔API ${apiBad ? `lệch ${a.mismatched}, không có trong API ${a.notInApi}, UI thiếu ${a.missingOnUi.length}` : "khớp"} · ↔Meta ${metaBad || m.small ? `lệch giá ${m.diff}, <1k ${m.small}, không có trên FE ${m.missing}` : `khớp ${m.ok}`}`;
}

const esc = (v: unknown) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export type FeEntry = { id: string; route: string; dates: string; pax: string; fe?: FeCheckResult; rt?: FeRtResult; skipped?: string };

/** CSS phần FE, gói trong `.fe-block` để nhúng vào report.html của meta v2 mà không đụng style cũ. */
export const FE_BLOCK_STYLE = `<style>
.fe-block{--fe-muted:#667085;--fe-line:#e4e7ec;--fe-pass:#067647;--fe-fail:#b42318;--fe-warn:#b54708;--fe-failbg:#fdecec;--fe-warnbg:#fff4e5;--fe-card:#fff}
@media (prefers-color-scheme:dark){.fe-block{--fe-muted:#98a2b3;--fe-line:#2c333d;--fe-pass:#47cd89;--fe-fail:#f97066;--fe-warn:#fdb022;--fe-failbg:#2d1517;--fe-warnbg:#2b2112;--fe-card:#1a1f26}}
.fe-block details{background:var(--fe-card);border:1px solid var(--fe-line);border-radius:10px;padding:8px 12px;margin:10px 0}.fe-block summary{cursor:pointer;font-weight:600}
.fe-block .muted{color:var(--fe-muted)}.fe-block .wrap{overflow-x:auto}.fe-block table{border-collapse:collapse;width:100%;font-size:13px}
.fe-block th,.fe-block td{border-bottom:1px solid var(--fe-line);padding:4px 8px;text-align:left;vertical-align:top}.fe-block th{color:var(--fe-muted);font-size:12px}.fe-block .n{text-align:right;white-space:nowrap}
.fe-block tr.FAIL{background:var(--fe-failbg)}.fe-block tr.WARN{background:var(--fe-warnbg)}.fe-block .b{display:inline-block;font-size:11px;font-weight:700;border-radius:4px;padding:0 6px;border:1px solid currentColor}
.fe-block .PASS{color:var(--fe-pass)}.fe-block .FAIL{color:var(--fe-fail)}.fe-block .WARN{color:var(--fe-warn)}
.fe-block img{display:block;max-width:min(100%,640px);border:1px solid var(--fe-line);border-radius:6px;margin:4px 0}
.fe-block .shots{display:flex;flex-wrap:wrap;gap:8px}.fe-block .shots figure{margin:0;max-width:min(100%,640px)}.fe-block figcaption{font-size:12px;color:var(--fe-muted)}
</style>`;

/** HTML 1 điều kiện (1 chiều hoặc khứ hồi); ảnh trỏ tương đối từ `dir` (thư mục chứa file report). */
export function feEntryHtml(e: FeEntry, dir: string, forceOpen = false): string {
  const rel = (p: string) => path.relative(dir, p).split(path.sep).join("/");
  return (() => {
      const head = `${esc(e.id)} · ${esc(e.route)} · ${esc(e.dates)} · ${esc(e.pax)}`;
      if (e.skipped) return `<details><summary class="muted">${head} — bỏ qua: ${esc(e.skipped)}</summary></details>`;
      if (e.rt) {
        const rt = e.rt;
        const link = `<a href="${esc(rt.url)}">${esc(rt.url)}</a>`;
        if (rt.error) return `<details open><summary><span class="b FAIL">LỖI</span> ${head}</summary><p>${link}</p><p class="FAIL">${esc(rt.error)}</p></details>`;
        const c = rt.counts;
        const st = c.apiDiff + c.metaDiff + c.missing ? "FAIL" : c.small || rt.rows.some((r) => r.vsApi === "KHÔNG KIỂM") ? "WARN" : "PASS";
        return `<details ${st !== "PASS" || forceOpen ? "open" : ""}><summary><span class="b ${st}">${st === "PASS" ? "KHỚP" : st === "WARN" ? "CẢNH BÁO" : "LỆCH"}</span> ${head} <span class="muted">· khứ hồi · ${c.combo} combo + ${c.split} cặp lẻ · ${(rt.ms / 1000).toFixed(0)}s</span></summary><p class="muted">${link}</p>${feRtSection(rt, dir)}</details>`;
      }
      const fe = e.fe!;
      const link = `<a href="${esc(fe.url)}">${esc(fe.url)}</a>`;
      if (fe.error) return `<details open><summary><span class="b FAIL">LỖI</span> ${head}</summary><p>${link}</p><p class="FAIL">${esc(fe.error)}</p></details>`;
      const a = fe.api!;
      const m = fe.meta!;
      const apiBad = a.summary.mismatched + a.summary.notInApi + a.summary.missingOnUi.length;
      const metaBad = m.diff + m.missing;
      const st = apiBad || metaBad ? "FAIL" : m.small ? "WARN" : "PASS";
      const apiRows = a.rows
        .filter((r) => r.status !== "KHỚP")
        .map((r) => `<tr class="FAIL"><td>${esc(cardKey(r.ui))}</td><td>${esc(r.status)}</td><td>${r.issues.map((i) => `${esc(i.field)}: web <b>${esc(i.ui)}</b> · API <b>${esc(i.api)}</b>`).join("<br>") || "—"}</td></tr>`)
        .concat(a.summary.missingOnUi.map((x) => `<tr class="FAIL"><td>${esc(x.key)}</td><td>API có, web không hiện</td><td>${esc(x.system)} · ${fmt(x.price.perPax)}/khách</td></tr>`))
        .join("");
      const metaRows = m.rows
        .map((r) => `<tr class="${r.status === "KHỚP" ? "" : r.status === "Lệch giá dưới 1k" ? "WARN" : "FAIL"}"><td>${esc(r.key)}</td><td>${esc(r.system)} ${esc(r.cabin)}</td><td class="n">${fmt(r.metaPerPax)}</td><td class="n">${fmt(r.cardGross)}${r.cardShown != null && r.cardShown !== r.cardGross ? `<br><span class="muted">hiện ${fmt(r.cardShown)} (sau voucher)</span>` : ""}</td><td>${esc(r.status)}</td><td>${esc(r.note)}</td></tr>`)
        .join("");
      const shots = fe.shots.length ? `<h3>Ảnh card có vấn đề</h3><div class="shots">${fe.shots.map((s) => `<figure><img src="${esc(rel(s))}" alt="card" loading="lazy"><figcaption>${esc(path.basename(s))}</figcaption></figure>`).join("")}</div>` : "";
      return `<details ${st !== "PASS" || forceOpen ? "open" : ""}><summary><span class="b ${st}">${st === "PASS" ? "KHỚP" : st === "WARN" ? "CẢNH BÁO" : "LỆCH"}</span> ${head} <span class="muted">· ${fe.uiCards} card${fe.loadedAll ? "" : " (chưa cuộn hết)"} · ${(fe.ms / 1000).toFixed(0)}s</span></summary><p class="muted">${link}</p>
<h3>FE ↔ API <small class="muted">${a.summary.ok}/${a.summary.uiCards} card khớp · lệch ${a.summary.mismatched} · không có trong API ${a.summary.notInApi} · API có mà web không hiện ${a.summary.missingOnUi.length}</small></h3>
${apiRows ? `<div class="wrap"><table><tr><th>Chuyến (số hiệu | đi | đến)</th><th>Trạng thái</th><th>Khác nhau</th></tr>${apiRows}</table></div>` : '<p class="PASS">Mọi card khớp API</p>'}
<h3>FE ↔ Meta <small class="muted">${m.ok}/${m.rows.length} chuyến meta khớp · lệch ${m.diff} · &lt;1k ${m.small} · không có trên FE ${m.missing} · card chỉ web có ${m.feOnly}</small></h3>
<div class="wrap"><table><tr><th>Chuyến</th><th>System · hạng meta</th><th class="n">Meta / khách</th><th class="n">Card / khách (gốc)</th><th>Trạng thái</th><th>Ghi chú</th></tr>${metaRows || '<tr><td colspan="6" class="muted">Meta không có chuyến 1 chiều đúng chặng</td></tr>'}</table></div>${shots}</details>`;
  })();
}

export function writeFeReport(file: string, entries: FeEntry[], startedAt: Date) {
  const dir = path.dirname(file);
  const sections = entries.map((e) => feEntryHtml(e, dir)).join("");
  const html = `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>FE vs API vs Meta</title><style>
:root{--bg:#f6f7f9;--card:#fff;--fg:#1d2433;--muted:#667085;--line:#e4e7ec;--accent:#1f6feb;--pass:#067647;--fail:#b42318;--warn:#b54708;--failbg:#fdecec;--warnbg:#fff4e5}
@media (prefers-color-scheme:dark){:root{--bg:#111418;--card:#1a1f26;--fg:#e6e8ee;--muted:#98a2b3;--line:#2c333d;--accent:#58a6ff;--pass:#47cd89;--fail:#f97066;--warn:#fdb022;--failbg:#2d1517;--warnbg:#2b2112}}
*{box-sizing:border-box}body{background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;padding:16px}
h1{font-size:20px;margin:0 0 4px}h3{font-size:14px;margin:12px 0 4px}.muted{color:var(--muted)}a{color:var(--accent);overflow-wrap:anywhere}
details{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:8px 12px;margin:10px 0}summary{cursor:pointer;font-weight:600}
.wrap{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:13px}th,td{border-bottom:1px solid var(--line);padding:4px 8px;text-align:left;vertical-align:top}th{color:var(--muted);font-size:12px}.n{text-align:right;white-space:nowrap}
tr.FAIL{background:var(--failbg)}tr.WARN{background:var(--warnbg)}.b{display:inline-block;font-size:11px;font-weight:700;border-radius:4px;padding:0 6px;border:1px solid currentColor}
.PASS{color:var(--pass)}.FAIL{color:var(--fail)}.WARN{color:var(--warn)}img{max-width:100%;border:1px solid var(--line);border-radius:6px;margin:4px 0}
</style>${FE_BLOCK_STYLE}</head><body class="fe-block"><h1>Danh sách web ↔ API ↔ Meta</h1><p class="muted">${startedAt.toLocaleString("vi-VN")} · ${entries.length} điều kiện · FE↔API: card web so với response chính trang nhận · FE↔Meta: giá/khách card (trước voucher) = (totalAmount + voucher meta) ÷ khách, item meta rẻ nhất mỗi chuyến</p>${sections}</body></html>`;
  fs.writeFileSync(file, html);
}

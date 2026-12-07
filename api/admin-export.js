// GET /api/admin-export            → 匯出全部訂單（CSV，Excel 可直接開啟）
// GET /api/admin-export?only=verified → 只匯出已付款且已對帳的訂單（給會計用）
// GET /api/admin-export?only=arrivals&date=2026-12-24&days=1&format=print → 列印「每日預計入客報表」（那天要進場的客人名單，days 可到 7）
// 需要先登入後台。唯讀帳號匯出的電話會遮蔽。金額為 0 的（老闆保留／免費露營鎖營位用）不會匯出。
import { getSupabaseAdmin } from "../lib/supabase.js";
import { fetchAll } from "../lib/fetchAll.js";
import { getRole, maskPhone } from "../lib/adminAuth.js";
import { stayInfo } from "../lib/stay.js";

const STATUS = { pending: "待確認", paid: "已付款", failed: "刷卡失敗", cancelled: "已取消" };
const METHOD = { bank_transfer: "銀行匯款", ecpay: "線上刷卡", linepay: "LINE Pay" };

function twTime(iso) {
  if (!iso) return "";
  return new Date(iso).toLocaleString("sv-SE", { timeZone: "Asia/Taipei" }).replace("T", " "); // 2026-11-09 12:00:04
}

// 一般文字：避免被 Excel 當成公式執行（= + - @ 開頭加單引號）
function text(v) {
  let s = v == null ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}
// 純數字字串（電話、末五碼）：用 ="..." 讓 Excel 保留開頭的 0
function digits(v) {
  const s = v == null ? "" : String(v);
  if (/^[0-9*+\- ]+$/.test(s) && s) return '="' + s + '"';
  return text(s);
}


// ---------- 每日預計入客報表 ----------
const ARR_PAY = { reported: "待對帳", verified: "已對帳", pending: "未匯款" };
function isISODate(s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || "")) && !isNaN(new Date(s + "T00:00:00Z")); }
function addDaysISO(s, n) { const d = new Date(s + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
const WD = ["日", "一", "二", "三", "四", "五", "六"];

async function arrivalsReport(req, res, role) {
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Taipei" });
  let from = String(req.query.date || today);
  if (!isISODate(from)) from = today;
  let days = parseInt(req.query.days, 10);
  if (!(days >= 1)) days = 1;
  days = Math.min(days, 7);
  const dates = Array.from({ length: days }, (_, i) => addDaysISO(from, i));
  const last = dates[dates.length - 1];
  // 夜衝的客人前一晚就進場（check_in 是隔天），所以多抓一天再用 stayInfo 判斷真正的進場日
  const lo = from, hi = addDaysISO(last, 1);
  const supabase = getSupabaseAdmin();
  const nowIso = new Date().toISOString();
  const { data, error } = await fetchAll(() => supabase.from("bookings").select("*")
    .eq("trashed", false).in("payment_status", ["paid", "pending"])
    .or(`and(check_in.gte.${lo},check_in.lte.${hi}),and(check_in.is.null,booking_date.gte.${lo},booking_date.lte.${hi})`)
    .order("customer_name", { ascending: true }).order("id", { ascending: true }));
  if (error) {
    console.error("admin-export arrivals error:", error);
    return res.status(500).send("查詢失敗，請稍後再試");
  }
  const esc = (v) => String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const byDate = Object.fromEntries(dates.map((d) => [d, new Map()]));
  for (const b of data || []) {
    if (b.payment_status === "pending" && b.hold_expires_at && b.hold_expires_at <= nowIso) continue; // 逾時已釋出
    const st = stayInfo(b);
    if (!byDate[st.start]) continue;
    const key = b.group_id || b.id;
    const m = byDate[st.start];
    if (!m.has(key)) m.set(key, { name: b.customer_name, phone: role === "admin" ? b.customer_phone : maskPhone(b.customer_phone), sites: [], end: st.end, nights: st.nights, people: 0, early: false, pay: [], notes: new Set() });
    const u = m.get(key);
    u.sites.push(b.site_id);
    u.people += Number(b.people_per_tent || 0) * Number(b.tents_count || 1);
    if (st.early) u.early = true;
    if (st.end && st.end > u.end) u.end = st.end;
    if (st.nights > u.nights) u.nights = st.nights;
    u.pay.push(b.payment_status === "paid" ? (b.payment_verified ? "verified" : "reported") : "pending");
    if (b.notes) u.notes.add(String(b.notes).replace(/\s+/g, " ").slice(0, 80));
  }
  const payText = (arr) => {
    const set = new Set(arr);
    if (set.size === 1) return ARR_PAY[arr[0]];
    return "部分" + (set.has("pending") ? "未匯款" : "待對帳");
  };
  // 當晚實際有客人的營位（和預約日曆同一份資料）：今天新進場的＋前一天就已經在營區續住的
  const occByDate = Object.fromEntries(dates.map((d) => [d, new Set()]));
  {
    await supabase.rpc("expire_stale_holds"); // 先釋出逾時的保留，數字才會和預約日曆一致
    const { data: occ } = await fetchAll(() => supabase.from("booking_nights").select("site_id, night_date")
      .eq("is_active", true).gte("night_date", from).lte("night_date", last).order("id", { ascending: true }));
    for (const n of occ || []) if (occByDate[n.night_date]) occByDate[n.night_date].add(n.site_id);
  }
  const TOTAL_SITES = 35;
  const sortSites = (arr) => arr.sort((x, y) => String(x).localeCompare(String(y), "zh-Hant", { numeric: true }));
  let totalGroups = 0, totalSites = 0, totalPeople = 0;
  const sections = dates.map((d) => {
    const list = [...byDate[d].values()].sort((a, b) => String(a.sites[0]).localeCompare(String(b.sites[0]), "zh-Hant", { numeric: true }));
    const sites = list.reduce((t, u) => t + u.sites.length, 0);
    const people = list.reduce((t, u) => t + u.people, 0);
    totalGroups += list.length; totalSites += sites; totalPeople += people;
    const wd = WD[new Date(d + "T00:00:00Z").getUTCDay()];
    const rows = list.length ? list.map((u, i) => {
      const pay = payText(u.pay);
      return "<tr>" +
        "<td class=box><span class=cb></span></td>" +
        "<td>" + (i + 1) + "</td>" +
        "<td><b>" + esc(u.name) + "</b></td>" +
        "<td>" + esc(u.phone) + "</td>" +
        "<td><b>" + esc(u.sites.sort((a, b) => String(a).localeCompare(String(b), "zh-Hant", { numeric: true })).join("、")) + "</b>" + (u.sites.length > 1 ? "<br>(共 " + u.sites.length + " 個營位)" : "") + "</td>" +
        "<td>" + (u.early ? "<b>夜衝</b>" : "") + "</td>" +
        "<td>" + esc(u.nights || "") + " 晚<br>退房 " + esc((u.end || "").slice(5)) + "</td>" +
        "<td class=r>" + (u.people || "") + "</td>" +
        "<td" + (pay !== "已對帳" ? " class=warn" : "") + ">" + esc(pay) + "</td>" +
        "<td class=note>" + esc([...u.notes].join("；")) + "</td>" +
        "</tr>";
    }).join("") : "<tr><td colspan=10 style='text-align:center;color:#777;padding:14px'>這一天沒有預計入住的客人</td></tr>";
    const arriving = new Set(list.flatMap((u) => u.sites));
    const staying = sortSites([...occByDate[d]].filter((x) => !arriving.has(x)));
    const occupied = occByDate[d].size;
    const occLine = `<div class="occ">當晚營區共 <b>${occupied}</b> 個營位有客人（今天新進場 ${occupied - staying.length} 個＋前一天已進場續住 ${staying.length} 個），空位 <b>${Math.max(0, TOTAL_SITES - occupied)}</b> 個。` +
      (staying.length ? `<br>續住的營位（前一天已進場，不在下面的名單裡）：${esc(staying.join("、"))}` : "") + `</div>`;
    return `<h2>${esc(d)}（${wd}）　今天新進場 ${list.length} 組、${sites} 個營位、約 ${people} 人</h2>
${occLine}
<table><thead><tr><th>到場</th><th>#</th><th>姓名</th><th>電話</th><th>營位</th><th>夜衝</th><th>晚數／退房</th><th>人數</th><th>付款</th><th>備註</th></tr></thead><tbody>${rows}</tbody></table>`;
  }).join("");
  const title = "每日預計入客報表";
  const range = days === 1 ? from : from + " ～ " + last;
  const html = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>水松千樹之森_${title}_${esc(range)}</title>
<style>
@page { size: A4 portrait; margin: 10mm; }
body { font-family: "Noto Sans TC","Microsoft JhengHei",sans-serif; color:#111; margin:16px; font-size:13px; }
h1 { font-size:19px; margin:0 0 4px; }
h2 { font-size:15px; margin:16px 0 6px; }
.meta { margin-bottom:6px; color:#444; }
.bar { margin-bottom:12px; }
.bar button { font-size:15px; padding:8px 18px; cursor:pointer; }
table { border-collapse:collapse; width:100%; }
th, td { border:1px solid #888; padding:5px 6px; text-align:left; vertical-align:top; }
th { background:#eee; }
tr { page-break-inside: avoid; }
thead { display: table-header-group; }
td.r { text-align:right; white-space:nowrap; }
td.box { width:44px; text-align:center; }
td.warn { color:#a33; font-weight:bold; }
.cb { display:inline-block; width:22px; height:22px; border:2px solid #222; background:#fff; border-radius:3px; vertical-align:middle; }
td.note { min-width:90px; }
.total { margin-top:12px; font-size:14px; font-weight:bold; text-align:right; }
.occ { margin:0 0 8px; padding:6px 10px; border:1px solid #888; background:#f6f6f6; font-size:13px; line-height:1.6; }
.sec { page-break-inside: avoid; }
@media print { .bar { display:none; } body { margin:0; } h2 { page-break-after: avoid; } }
</style></head><body>
<div class="bar"><button onclick="window.print()">🖨 列印</button> <span>（也可在列印視窗選「另存為 PDF」）</span></div>
<h1>水松千樹之森　${title}</h1>
<div class="meta">日期：${esc(range)}　｜　列印日期：${today}　｜　含已匯款與保留中（尚未匯款）的訂單，已取消的不列入；這張表只列「當天新進場」的客人（夜衝算在前一晚進場那天）；前一天已進場續住的不重複列出；前面方格到場時打勾</div>
${sections}
<div class="total">新進場合計：${totalGroups} 組、${totalSites} 個營位、約 ${totalPeople} 人</div>
</body></html>`;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  return res.status(200).send(html);
}

export default async function handler(req, res) {
  const role = getRole(req);
  if (!role) return res.status(401).send("未登入或登入已逾期，請回後台重新登入");
  if (req.method !== "GET") return res.status(405).send("Method not allowed");
  if (req.query.only === "arrivals") return arrivalsReport(req, res, role);

  const supabase = getSupabaseAdmin();
  const only = req.query.only;
  // 一次最多回 1000 列，訂單多了會漏掉最新的，所以分頁抓完
  const buildQuery = () => {
    let query = supabase
      .from("bookings")
      .select("*")
      .gt("total_amount", 0)
      .eq("trashed", false)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true });
    if (only === "verified") query = query.eq("payment_status", "paid").eq("payment_verified", true);
    if (only === "unpaid") query = query.eq("payment_status", "pending").is("transfer_last5", null);
    return query;
  };

  const { data, error } = await fetchAll(buildQuery);
  if (error) {
    console.error("admin-export error:", error);
    return res.status(500).send("匯出失敗，請稍後再試");
  }

  const header = [
    "下單時間", "訂單編號", "入住日(夜衝含前一晚)", "退房日", "晚數(含夜衝)", "營位", "夜衝", "姓名", "電話", "Email",
    "入住人數", "金額(NT$)", "付款方式", "付款狀態", "對帳狀態", "匯款末五碼", "回報末五碼時間", "預約成功信寄出時間", "備註",
  ];
  const rows = (data || []).map((b) => {
    const verified = b.payment_status === "paid" ? (b.payment_verified ? "已對帳" : "待對帳") : "";
    const phone = role === "admin" ? b.customer_phone : maskPhone(b.customer_phone);
    return [
      text(twTime(b.created_at)),
      text(String(b.id || "").slice(0, 8)),
      text(stayInfo(b).start),
      text(b.check_out || ""),
      stayInfo(b).nights || "",
      text(b.site_id || ""),
      text(b.early_arrival ? "有" : ""),
      text(b.customer_name),
      digits(phone),
      text(b.customer_email || ""),
      b.people_per_tent ?? "",
      Number(b.total_amount || 0),
      text(METHOD[b.payment_method] || b.payment_method),
      text(STATUS[b.payment_status] || b.payment_status),
      text(verified),
      digits(b.transfer_last5 || ""),
      text(twTime(b.transfer_reported_at)),
      text(twTime(b.confirmation_email_sent_at)),
      text(b.cancel_reason === "expired" ? "逾時未匯款自動釋出" : b.cancel_reason || ""),
    ].join(",");
  });

  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Taipei" });

  if (req.query.format === "print") {
    const esc = (v) => String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const list = data || [];
    const sum = list.reduce((t, b) => t + (b.payment_status === "cancelled" ? 0 : Number(b.total_amount || 0)), 0);
    const unpaid = only === "unpaid";
    const title = unpaid ? "未付款名單（尚未回報後五碼）" : only === "verified" ? "已對帳訂單明細" : "全部訂單明細";
    const hhmm = (iso) => (iso ? twTime(iso).slice(5, 16) : "");
    const trs = unpaid ? list.map((b, i) => {
      const phone = role === "admin" ? b.customer_phone : maskPhone(b.customer_phone);
      return "<tr>" +
        "<td class=box><span class=cb>" + (b.handled ? "✓" : "") + "</span></td>" +
        "<td>" + (i + 1) + "</td>" +
        "<td><b>" + esc(b.customer_name) + "</b></td>" +
        "<td>" + esc(phone) + "</td>" +
        "<td>" + esc(String(b.id || "").slice(0, 8)) + "</td>" +
        "<td>" + esc(b.site_id || "") + (b.early_arrival ? "<br>(夜衝)" : "") + "</td>" +
        "<td>" + esc(stayInfo(b).start) + (b.check_out ? "<br>→ " + esc(b.check_out) : "") + "</td>" +
        "<td>" + esc(stayInfo(b).nights || "") + (b.early_arrival ? "<br>(含夜衝)" : "") + "</td>" +
        "<td class=r>" + Number(b.total_amount || 0).toLocaleString("en-US") + "</td>" +
        "<td>" + esc(hhmm(b.created_at)) + "</td>" +
        "<td>" + esc(hhmm(b.hold_expires_at)) + "</td>" +
        "<td class=note></td>" +
        "</tr>";
    }).join("") : list.map((b, i) => {
      const verified = b.payment_status === "paid" ? (b.payment_verified ? "已對帳" : "待對帳") : "";
      const phone = role === "admin" ? b.customer_phone : maskPhone(b.customer_phone);
      return "<tr>" +
        "<td>" + (i + 1) + "</td>" +
        "<td>" + esc(twTime(b.created_at).slice(5, 16)) + "</td>" +
        "<td>" + esc(stayInfo(b).start) + (b.check_out ? "<br>→ " + esc(b.check_out) : "") + "</td>" +
        "<td>" + esc(stayInfo(b).nights || "") + (b.early_arrival ? "<br>(含夜衝)" : "") + "</td>" +
        "<td>" + esc(b.site_id || "") + (b.early_arrival ? "<br>(夜衝)" : "") + "</td>" +
        "<td>" + esc(b.customer_name) + "</td>" +
        "<td>" + esc(phone) + "</td>" +
        "<td>" + esc(String(b.id || "").slice(0, 8)) + "</td>" +
        "<td class=r>" + Number(b.total_amount || 0).toLocaleString("en-US") + "</td>" +
        "<td>" + esc(STATUS[b.payment_status] || b.payment_status) + (verified ? "<br>" + verified : "") + "</td>" +
        "<td>" + esc(b.transfer_last5 || "") + "</td>" +
        "<td class=chk></td>" +
        "</tr>";
    }).join("");
    const html = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>水松千樹之森_${title}_${today}</title>
<style>
@page { size: A4 landscape; margin: 10mm; }
body { font-family: "Noto Sans TC","Microsoft JhengHei",sans-serif; color:#111; margin:16px; font-size:12px; }
h1 { font-size:18px; margin:0 0 4px; }
.meta { margin-bottom:10px; color:#444; }
.bar { margin-bottom:12px; }
.bar button { font-size:15px; padding:8px 18px; cursor:pointer; }
table { border-collapse:collapse; width:100%; }
th, td { border:1px solid #888; padding:4px 6px; text-align:left; vertical-align:top; }
th { background:#eee; }
tr { page-break-inside: avoid; }
thead { display: table-header-group; }
td.r { text-align:right; white-space:nowrap; }
td.chk { width:34px; }
td.box { width:56px; text-align:center; }
.cb { display:inline-block; width:22px; height:22px; line-height:22px; font-size:18px; font-weight:bold; text-align:center; vertical-align:middle; border:2px solid #222; background:#fff; border-radius:3px; }
td.note { min-width:110px; }
.total { margin-top:10px; font-size:14px; font-weight:bold; text-align:right; }
@media print { .bar { display:none; } body { margin:0; } }
</style></head><body>
<div class="bar"><button onclick="window.print()">🖨 列印</button> <span>（也可在列印視窗選「另存為 PDF」）</span></div>
<h1>水松千樹之森　${title}</h1>
<div class="meta">列印日期：${today}　｜　共 ${list.length} 筆　｜　${unpaid ? "這些人已預約但還沒回報匯款後五碼，處理完請在前面方格打勾" : "已排除金額為 0 的老闆保留／免費露營" + (only === "verified" ? "" : "，合計不含已取消")}</div>
<table><thead>${unpaid
  ? "<tr><th>已處理</th><th>#</th><th>姓名</th><th>電話</th><th>訂單編號</th><th>營位</th><th>入住／退房</th><th>晚數</th><th>金額</th><th>下單時間</th><th>保留到</th><th>備註</th></tr>"
  : "<tr><th>#</th><th>下單時間</th><th>入住／退房</th><th>晚數</th><th>營位</th><th>姓名</th><th>電話</th><th>訂單編號</th><th>金額</th><th>狀態</th><th>末五碼</th><th>核</th></tr>"}</thead>
<tbody>${trs}</tbody></table>
<div class="total">${unpaid ? "未付款合計" : "合計"}：NT$ ${sum.toLocaleString("en-US")}</div>
</body></html>`;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).send(html);
  }

  const name = req.query.only === "verified" ? "已對帳訂單" : "全部訂單";
  const csv = "﻿" + [header.map((h) => '"' + h + '"').join(","), ...rows].join("\r\n");
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename*=UTF-8''${encodeURIComponent("水松千樹之森_" + name + "_" + today + ".csv")}`
  );
  res.setHeader("Cache-Control", "no-store");
  return res.status(200).send(csv);
}

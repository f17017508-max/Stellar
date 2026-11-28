require("dotenv").config();

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const express = require("express");
const {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  Events,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
} = require("discord.js");

const TOKEN = process.env.DISCORD_TOKEN;
const API_KEY = process.env.CLIENT_API_KEY || "change-me";
const VERIFIER_ROLE = process.env.VERIFIER_ROLE_ID || "1528701643745394810";
const ADMIN_ROLE = process.env.ADMIN_ROLE_ID || VERIFIER_ROLE;
const VERIFY_CHANNEL = process.env.VERIFY_CHANNEL_ID || "1528702297855627396";
const LOG_CHANNEL = process.env.LOG_CHANNEL_ID || "1528702360959058070";
/** Канал уведомлений о покупках автobaya (не chat). */
const PURCHASE_CHANNEL =
  process.env.PURCHASE_CHANNEL_ID ||
  process.env.CHAT_CHANNEL_ID ||
  "1553323062043222096";
const DAILY_CHANNEL = process.env.DAILY_CHANNEL_ID || "1553341078650880051";
const STATS_FILE = path.join(__dirname, "data", "daily-stats.json");
const HEARTBEAT_AB_MS = 15_000;
const PORT = Number(process.env.PORT || 3000);
const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
const SESSION_STALE_MS = 30_000;

if (!TOKEN) {
  console.error("DISCORD_TOKEN is required");
  process.exit(1);
}

/** @type {Map<string, { ip: string, status: string, createdAt: number, messageId?: string, mcUser?: string }>} */
const pending = new Map();
/** @type {Map<string, number>} ip -> expiresAt */
const approved = new Map();
/** @type {Map<string, { discordId: string, discordTag: string }>} */
const ipDiscord = new Map();
/** @type {Map<string, object>} sessionId -> session */
const sessions = new Map();
/** @type {Map<string, { id: string, type: string, createdAt: number }[]>} */
const cmdQueues = new Map();
/** @type {Map<string, object>} commandId -> result */
const cmdResults = new Map();

/** @type {{ id: string, expiresAt: number, responses: Map<string, object> } | null} */
let activePoll = null;
const ACTIVE_POLL_MS = 35_000;
const ACTIVE_POLL_WAIT_MS = 30_000;

function isValidIp(ip) {
  return typeof ip === "string" && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip);
}

function isApproved(ip) {
  const exp = approved.get(ip);
  if (!exp) {
    return false;
  }
  if (Date.now() > exp) {
    approved.delete(ip);
    return false;
  }
  return true;
}

function approveIp(ip) {
  approved.set(ip, Date.now() + APPROVAL_TTL_MS);
}

function auth(req, res, next) {
  const key = req.header("x-api-key") || req.header("X-Api-Key");
  if (key !== API_KEY) {
    return res.status(401).json({ error: "unauthorized" });
  }
  next();
}

function pruneSessions() {
  const now = Date.now();
  for (const [id, s] of sessions.entries()) {
    if (now - (s.lastSeen || 0) > SESSION_STALE_MS) {
      sessions.delete(id);
    }
  }
}

function listActiveSessions() {
  pruneSessions();
  return [...sessions.values()];
}

function fmtDuration(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) {
    return `${h}ч ${m}м`;
  }
  if (m > 0) {
    return `${m}м ${r}с`;
  }
  return `${r}с`;
}

function statusLabel(st) {
  if (st === "server") {
    return "на сервере";
  }
  if (st === "menu") {
    return "меню / AFK";
  }
  return "не в мире";
}

function normalizeLastBuy(raw) {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const unit = Math.floor(Number(raw.unit) || 0);
  if (unit <= 0) {
    return null;
  }
  const qty = Math.max(1, Math.floor(Number(raw.qty) || 1));
  const total = Math.max(0, Math.floor(Number(raw.total) || unit * qty));
  const sellUnit = Math.floor(Number(raw.sellUnit) || 0);
  let profitTotal = Math.floor(Number(raw.profitTotal));
  if (!Number.isFinite(profitTotal)) {
    profitTotal = sellUnit > 0 ? sellUnit * qty - total : 0;
  }
  const at = Math.floor(Number(raw.at) || 0);
  const notifySeq = Math.floor(Number(raw.notifySeq) || 0);
  return {
    item: String(raw.item || "?").trim().slice(0, 128),
    qty,
    unit,
    total,
    sellUnit,
    profitTotal,
    at,
    notifySeq,
  };
}

function fmtBuyTime(atMs) {
  const at = Number(atMs) || 0;
  if (at <= 0) {
    return "—";
  }
  return new Date(at).toLocaleString("ru-RU", {
    timeZone: "Europe/Moscow",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }) + " (МСК)";
}

function buildPurchaseChatText(session, buy) {
  const owner = session?.ip ? ipDiscord.get(session.ip) : null;
  const discordLine = owner ? `<@${owner.discordId}> (\`${owner.discordTag}\`)` : "—";
  const mcUser = session?.mcUser || "?";
  const ip = session?.ip || "?";
  const profitSign = buy.profitTotal >= 0 ? "+" : "−";
  const profitAbs = fmtMoney(Math.abs(buy.profitTotal));
  let text =
    `**🛒 Покупка автобая**\n` +
    `**Время:** ${fmtBuyTime(buy.at)}\n` +
    `**Аккаунт:** \`${mcUser}\`\n` +
    `**Discord:** ${discordLine}\n` +
    `**IP:** \`${ip}\`\n` +
    `**Товар:** ${buy.item}\n` +
    `**Купил:** \`${fmtMoney(buy.unit)}\`/шт × **${buy.qty}** = **\`${fmtMoney(buy.total)}\`**\n`;
  if (buy.sellUnit > 0) {
    text +=
      `**Продажа (план):** \`${fmtMoney(buy.sellUnit)}\`/шт → **\`${fmtMoney(buy.sellUnit * buy.qty)}\`**\n`;
  }
  text += `**Ожидаемая прибыль:** **${profitSign}${profitAbs}**`;
  return text;
}

async function notifyPurchaseChat(session, buy) {
  if (!buy || buy.unit <= 0 || buy.at <= 0) {
    return false;
  }
  prunePurchaseNotify();
  const dedup = purchaseNotifyKey({
    sessionId: session?.sessionId || "",
    notifySeq: buy.notifySeq,
    total: buy.total,
    unit: buy.unit,
    item: buy.item,
    at: buy.at,
  });
  if (recentPurchaseNotify.has(dedup) && Date.now() - recentPurchaseNotify.get(dedup) < 60_000) {
    return false;
  }
  recentPurchaseNotify.set(dedup, Date.now());
  const text = buildPurchaseChatText(session, buy);
  try {
    const channel = await discord.channels.fetch(PURCHASE_CHANNEL);
    if (channel && channel.isTextBased()) {
      await channel.send(text);
      console.log(
        `purchase notify sent seq=${buy.notifySeq || "?"} user=${session?.mcUser || "?"} item=${buy.item}`
      );
      return true;
    }
    console.warn("purchase channel unavailable:", PURCHASE_CHANNEL);
    await log(`⚠️ Канал покупок недоступен \`${PURCHASE_CHANNEL}\` — проверь ID и права бота.`);
  } catch (err) {
    console.error("purchase notify:", err);
    await log(`⚠️ Ошибка отправки покупки в Discord: ${err.message}`);
  }
  return false;
}

function upsertSession(body) {
  const sessionId = String(body?.sessionId || "").trim();
  let ip = String(body?.ip || "").trim();
  if (!sessionId) {
    return null;
  }
  const prev = sessions.get(sessionId);
  if (!isValidIp(ip) && prev?.ip) {
    ip = prev.ip;
  }
  if (!isValidIp(ip)) {
    return null;
  }
  const incomingBuy = normalizeLastBuy(body?.lastBuy);
  let lastBuy = prev?.lastBuy || null;
  if (incomingBuy && incomingBuy.at > 0) {
    if (!lastBuy || incomingBuy.at >= (lastBuy.at || 0)) {
      lastBuy = incomingBuy;
    }
  }
  const row = {
    sessionId,
    ip,
    mcUser: String(body?.mcUser || "").trim().slice(0, 32) || prev?.mcUser || undefined,
    status: String(body?.status || prev?.status || "menu").slice(0, 16),
    server: body?.server ? String(body.server).slice(0, 128) : prev?.server,
    mcUptimeSec: Number(body?.mcUptimeSec) || prev?.mcUptimeSec || 0,
    autobuy: body?.autobuy != null ? !!body.autobuy : !!prev?.autobuy,
    abState: String(body?.abState || prev?.abState || "").slice(0, 24),
    lastBuy,
    lastSeen: Date.now(),
  };
  sessions.set(sessionId, row);
  if (activePoll && Date.now() < activePoll.expiresAt) {
    activePoll.responses.set(sessionId, row);
  }
  if (row.autobuy && row.status === "server" && row.mcUser) {
    recordAbPulse(row.mcUser, row.ip, HEARTBEAT_AB_MS);
  }
  return row;
}

function mskDateKey(atMs = Date.now()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(atMs));
}

function mskDateLabel(dayKey) {
  const [y, m, d] = dayKey.split("-");
  return `${d}.${m}.${y}`;
}

function loadStatsStore() {
  try {
    if (fs.existsSync(STATS_FILE)) {
      return JSON.parse(fs.readFileSync(STATS_FILE, "utf8"));
    }
  } catch (err) {
    console.warn("loadStatsStore:", err.message);
  }
  return { days: {}, purchaseDedup: {}, dealDedup: {} };
}

function saveStatsStore(store) {
  try {
    fs.mkdirSync(path.dirname(STATS_FILE), { recursive: true });
    fs.writeFileSync(STATS_FILE, JSON.stringify(store, null, 2), "utf8");
  } catch (err) {
    console.warn("saveStatsStore:", err.message);
  }
}

function ensureDay(store, dayKey) {
  if (!store.days[dayKey]) {
    store.days[dayKey] = {
      totalProfit: 0,
      deals: 0,
      purchases: 0,
      purchaseProfitEst: 0,
      accounts: {},
    };
  }
  const day = store.days[dayKey];
  if (day.purchases == null) day.purchases = 0;
  if (day.purchaseProfitEst == null) day.purchaseProfitEst = 0;
  return day;
}

function ensureAccount(day, mcUser) {
  const key = mcUser || "?";
  if (!day.accounts[key]) {
    day.accounts[key] = {
      profit: 0,
      deals: 0,
      purchases: 0,
      purchaseProfitEst: 0,
      abMs: 0,
      bestProfit: 0,
      bestDeal: null,
    };
  }
  const acc = day.accounts[key];
  if (acc.purchases == null) acc.purchases = 0;
  if (acc.purchaseProfitEst == null) acc.purchaseProfitEst = 0;
  return acc;
}

function recordAbPulse(mcUser, ip, ms) {
  const store = loadStatsStore();
  const day = ensureDay(store, mskDateKey());
  const acc = ensureAccount(day, mcUser);
  acc.abMs += Math.max(0, ms);
  saveStatsStore(store);
}

function recordDealEvent(body) {
  const mcUser = String(body.mcUser || "?").trim().slice(0, 32);
  const at = Math.floor(Number(body.at) || Date.now());
  const cost = Math.floor(Number(body.cost) || 0);
  const sale = Math.floor(Number(body.sale) || 0);
  const profit = Math.floor(Number(body.profit));
  const profitFinal = Number.isFinite(profit) ? profit : sale - cost;
  const item = String(body.item || "?").trim().slice(0, 128);
  if (cost <= 0 || sale <= 0) {
    return null;
  }
  const store = loadStatsStore();
  if (!store.dealDedup) store.dealDedup = {};
  const dedupKey = `${mcUser}|${at}|${cost}|${sale}`;
  if (store.dealDedup[dedupKey]) {
    return null;
  }
  store.dealDedup[dedupKey] = true;
  const dayKey = mskDateKey(at);
  const day = ensureDay(store, dayKey);
  const acc = ensureAccount(day, mcUser);
  day.totalProfit += profitFinal;
  day.deals += 1;
  acc.profit += profitFinal;
  acc.deals += 1;
  if (profitFinal >= acc.bestProfit) {
    acc.bestProfit = profitFinal;
    acc.bestDeal = { item, cost, sale, profit: profitFinal, at, kind: "sold" };
  }
  saveStatsStore(store);
  return { dayKey, profitFinal, mcUser };
}

/** Покупка автобая (как уведомление в purchase-канал) — для итогов, пока нет deal_completed. */
function recordPurchaseEvent(body) {
  const sessionId = String(body.sessionId || "").trim();
  const notifySeq = Math.floor(Number(body.notifySeq) || 0);
  if (!sessionId || notifySeq <= 0) {
    return null;
  }
  const mcUser = String(body.mcUser || "?").trim().slice(0, 32);
  const at = Math.floor(Number(body.at) || Date.now());
  const qty = Math.max(1, Math.floor(Number(body.qty) || 1));
  const unit = Math.floor(Number(body.unit) || 0);
  const total = Math.floor(Number(body.total) || 0);
  const cost = total > 0 ? total : unit * qty;
  const sellUnit = Math.floor(Number(body.sellUnit) || 0);
  const sale = sellUnit > 0 ? sellUnit * qty : 0;
  let profitEst = Math.floor(Number(body.profitTotal));
  if (!Number.isFinite(profitEst)) {
    profitEst = sale > 0 ? sale - cost : 0;
  }
  const item = String(body.item || "?").trim().slice(0, 128);
  if (cost <= 0) {
    return null;
  }
  const store = loadStatsStore();
  if (!store.purchaseDedup) store.purchaseDedup = {};
  const dedupKey = `${sessionId}|${notifySeq}`;
  if (store.purchaseDedup[dedupKey]) {
    return null;
  }
  store.purchaseDedup[dedupKey] = true;
  const dayKey = mskDateKey(at);
  const day = ensureDay(store, dayKey);
  const acc = ensureAccount(day, mcUser);
  day.purchases += 1;
  day.purchaseProfitEst += profitEst;
  acc.purchases += 1;
  acc.purchaseProfitEst += profitEst;
  if (profitEst >= acc.bestProfit && sale > 0) {
    acc.bestProfit = profitEst;
    acc.bestDeal = { item, cost, sale, profit: profitEst, at, kind: "buy" };
  }
  saveStatsStore(store);
  return { dayKey, profitEst, mcUser };
}

function accountDayScore(acc) {
  if (acc.deals > 0) return acc.profit;
  return acc.purchaseProfitEst || 0;
}

function buildDailyReportText(dayKey, titlePrefix) {
  const store = loadStatsStore();
  const day = store.days[dayKey];
  const hasDeals = day && day.deals > 0;
  const hasPurchases = day && day.purchases > 0;
  const hasAb = day && Object.values(day.accounts || {}).some((a) => (a.abMs || 0) > 0);
  if (!day || (!hasDeals && !hasPurchases && !hasAb)) {
    return (
      `${titlePrefix} **Итоги дня** · ${mskDateLabel(dayKey)} (МСК)\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `📭 Нет данных на боте за этот день.\n` +
      `_История /check — только на ПК в log.txt. Сюда попадают **покупки** (purchase) и **продажи** (deal) с мода 1.0.104+._`
    );
  }
  const top = Object.entries(day.accounts)
    .sort((a, b) => accountDayScore(b[1]) - accountDayScore(a[1]))
    .slice(0, 3);
  const medals = ["🥇", "🥈", "🥉"];
  let body =
    `${titlePrefix} **Итоги дня** · ${mskDateLabel(dayKey)} (МСК)\n` +
    `━━━━━━━━━━━━━━━━━━━━\n`;
  if (hasDeals) {
    const profitSign = day.totalProfit >= 0 ? "+" : "−";
    body +=
      `💰 **Профит (продано):** \`${profitSign}${fmtMoney(Math.abs(day.totalProfit))}\`\n` +
      `📦 **Сделок:** ${day.deals}\n`;
  } else {
    body += `💰 **Профит (продано):** \`0\` · сделок пока нет\n`;
  }
  if (hasPurchases) {
    const estSign = day.purchaseProfitEst >= 0 ? "+" : "−";
    body +=
      `🛒 **Покупок автобая:** ${day.purchases}\n` +
      `📈 **Ожид. профит (план продажи):** \`${estSign}${fmtMoney(Math.abs(day.purchaseProfitEst))}\`\n`;
  }
  body += `\n🏆 **Самые успешные аккаунты**\n`;
  top.forEach(([nick, acc], idx) => {
    const score = accountDayScore(acc);
    const ps = score >= 0 ? "+" : "−";
    const dealPart = acc.deals > 0 ? `${acc.deals} прод.` : `${acc.purchases || 0} покуп.`;
    body += `${medals[idx] || "▫️"} **${nick}** — \`${ps}${fmtMoney(Math.abs(score))}\` · ${dealPart} · AB ~${fmtDuration(Math.floor((acc.abMs || 0) / 1000))}\n`;
    if (acc.bestDeal) {
      const bd = acc.bestDeal;
      const bps = bd.profit >= 0 ? "+" : "−";
      const tag = bd.kind === "sold" ? "продажа" : "покупка";
      body += `   ↳ лучшая (${tag}): **${bd.item}** \`${bps}${fmtMoney(Math.abs(bd.profit))}\` (${fmtMoney(bd.cost)} → ${fmtMoney(bd.sale || bd.cost)})\n`;
    }
  });
  body += `\n_Сутки: 00:00–23:59 МСК. В 00:00 отчёт за **вчера**. /daynews — за **сегодня**._`;
  return body.slice(0, 1900);
}

async function sendDailyReportToChannel(dayKey, testMode) {
  const prefix = testMode ? "🧪 **Тест** ·" : "📊";
  const text = buildDailyReportText(dayKey, prefix);
  const channel = await discord.channels.fetch(DAILY_CHANNEL);
  if (!channel || !channel.isTextBased()) {
    throw new Error("daily channel unavailable");
  }
  await channel.send(text);
}

function mskYesterdayKey() {
  return mskDateKey(Date.now() - 86_400_000);
}

let lastAutoDailyKey = "";

function startDailyReportScheduler() {
  setInterval(async () => {
    try {
      const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Europe/Moscow",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).formatToParts(new Date());
      const hour = Number(parts.find((p) => p.type === "hour")?.value);
      const minute = Number(parts.find((p) => p.type === "minute")?.value);
      if (hour !== 0 || minute !== 0) {
        return;
      }
      const reportDay = mskYesterdayKey();
      if (lastAutoDailyKey === reportDay) {
        return;
      }
      lastAutoDailyKey = reportDay;
      await sendDailyReportToChannel(reportDay, false);
      console.log("daily report sent for", reportDay);
    } catch (err) {
      console.error("daily scheduler:", err);
    }
  }, 60_000);
}

function startActivePoll() {
  const id = crypto.randomUUID();
  activePoll = {
    id,
    expiresAt: Date.now() + ACTIVE_POLL_MS,
    responses: new Map(),
  };
  for (const sid of sessions.keys()) {
    const list = cmdQueues.get(sid) || [];
    list.push({ id: crypto.randomUUID(), type: "ping_active", pollId: id, createdAt: Date.now() });
    cmdQueues.set(sid, list);
  }
  return id;
}

function currentPollId() {
  if (activePoll && Date.now() < activePoll.expiresAt) {
    return activePoll.id;
  }
  return null;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function fmtMoney(n) {
  const v = Math.max(0, Math.floor(Number(n) || 0));
  return v.toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}

/** @type {Map<string, number>} */
const recentPurchaseNotify = new Map();
/** @type {Map<string, number>} sessionId -> last notifySeq accepted */
const sessionPurchaseSeq = new Map();

function purchaseNotifyKey(body) {
  if (body?.notifySeq > 0) {
    return `${body.sessionId || ""}|seq|${body.notifySeq}`;
  }
  return [
    body?.sessionId || "",
    body?.at || 0,
    body?.total || 0,
    body?.unit || 0,
    String(body?.item || "").slice(0, 64),
  ].join("|");
}

function prunePurchaseNotify() {
  const now = Date.now();
  for (const [k, t] of recentPurchaseNotify.entries()) {
    if (now - t > 60_000) {
      recentPurchaseNotify.delete(k);
    }
  }
}

async function collectLiveSessions() {
  startActivePoll();
  await sleep(ACTIVE_POLL_WAIT_MS);
  const list = activePoll ? [...activePoll.responses.values()] : [];
  activePoll = null;
  return list;
}

function buildActiveTextFromList(list) {
  if (list.length === 0) {
    return "Нет активных сессий (heartbeat не был за последние 30 сек). MC с модом, Discord-вход, подожди ~30 сек и повтори `/active`.";
  }

  /** @type {Map<string, { owner?: object, items: object[] }>} */
  const groups = new Map();
  for (const s of list) {
    const owner = ipDiscord.get(s.ip);
    const key = owner ? owner.discordTag : `IP ${s.ip}`;
    if (!groups.has(key)) {
      groups.set(key, { owner, items: [] });
    }
    groups.get(key).items.push(s);
  }

  let out = "**Активные пользователи**\n\n";
  for (const [label, g] of groups.entries()) {
    out += `**Discord:** ${label}`;
    if (g.owner) {
      out += ` (<@${g.owner.discordId}>)`;
    }
    out += "\n**Сеансы:**\n";
    g.items.forEach((s, idx) => {
      out +=
        `${idx + 1}. **Ник:** \`${s.mcUser || "?"}\` · **Статус:** ${statusLabel(s.status)}` +
        (s.server ? ` · **Сервер:** \`${s.server}\`` : "") +
        ` · **В игре:** ${fmtDuration(s.mcUptimeSec)} · **IP:** \`${s.ip}\`\n`;
      if (s.autobuy != null) {
        out += `   Автобай: ${s.autobuy ? "вкл" : "выкл"} · состояние \`${s.abState || "?"}\`\n`;
      }
    });
    out += "\n";
  }
  out += `_Всего сеансов: ${list.length}. /check — управление._`;
  return out.slice(0, 1900);
}

function buildActiveText() {
  return buildActiveTextFromList(listActiveSessions());
}

function matchSessions(query, list = listActiveSessions()) {
  const q = String(query || "").trim().toLowerCase();
  const idMention = q.replace(/[<@!>]/g, "");
  return list.filter((s) => {
    if (s.mcUser && s.mcUser.toLowerCase().includes(q)) {
      return true;
    }
    if (s.ip && s.ip.includes(q)) {
      return true;
    }
    const owner = ipDiscord.get(s.ip);
    if (owner) {
      if (owner.discordTag.toLowerCase().includes(q)) {
        return true;
      }
      if (owner.discordId === idMention) {
        return true;
      }
    }
    return false;
  });
}

function hasAdminRole(member) {
  if (!member || !member.roles) {
    return false;
  }
  return member.roles.cache.has(ADMIN_ROLE) || member.roles.cache.has(VERIFIER_ROLE);
}

function sessionPickMenu(matches) {
  const menu = new StringSelectMenuBuilder()
    .setCustomId("aci:adm:pick")
    .setPlaceholder("Выберите сеанс Minecraft")
    .setMinValues(1)
    .setMaxValues(1);
  matches.slice(0, 25).forEach((s) => {
    menu.addOptions({
      label: (s.mcUser || s.sessionId.slice(0, 8)).slice(0, 100),
      description: `${statusLabel(s.status)} · ${s.ip}`.slice(0, 100),
      value: s.sessionId,
    });
  });
  return new ActionRowBuilder().addComponents(menu);
}

function lastBuyPickMenu(matches) {
  const menu = new StringSelectMenuBuilder()
    .setCustomId("aci:adm:lastbuy_pick")
    .setPlaceholder("Аккаунт для последней покупки")
    .setMinValues(1)
    .setMaxValues(1);
  matches.slice(0, 25).forEach((s) => {
    menu.addOptions({
      label: (s.mcUser || s.sessionId.slice(0, 8)).slice(0, 100),
      description: `${statusLabel(s.status)} · ${s.ip}`.slice(0, 100),
      value: s.sessionId,
    });
  });
  return new ActionRowBuilder().addComponents(menu);
}

function sessionControlRows(sessionId) {
  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`aci:adm:last_buy:${sessionId}`).setLabel("Последняя покупка").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`aci:adm:history:${sessionId}`).setLabel("История").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`aci:adm:profit24:${sessionId}`).setLabel("Прибыль 24ч").setStyle(ButtonStyle.Secondary)
  );
  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`aci:adm:status:${sessionId}`).setLabel("Статус AB").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`aci:adm:screenshot_mc:${sessionId}`).setLabel("Скрин MC").setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`aci:adm:screenshot_full:${sessionId}`).setLabel("Скрин экрана").setStyle(ButtonStyle.Success)
  );
  return [row1, row2];
}

async function enqueueCommand(sessionId, type, interaction, alreadyDeferred = false) {
  const id = crypto.randomUUID();
  const list = cmdQueues.get(sessionId) || [];
  list.push({ id, type, createdAt: Date.now() });
  cmdQueues.set(sessionId, list);

  if (!alreadyDeferred) {
    await interaction.deferReply({ ephemeral: true });
  }

  for (let i = 0; i < 35; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const res = cmdResults.get(id);
    if (res) {
      cmdResults.delete(id);
      const text = (res.text || "OK").slice(0, 1800);
      if (res.imageBase64) {
        const buf = Buffer.from(res.imageBase64, "base64");
        const file = new AttachmentBuilder(buf, { name: "aci-screen.png" });
        await interaction.editReply({ content: text, files: [file] });
      } else {
        await interaction.editReply({ content: "```\n" + text + "\n```" });
      }
      return;
    }
  }
  await interaction.editReply({ content: "Клиент не ответил за 35 сек (нет heartbeat или оффлайн)." });
}

const app = express();
app.use(express.json({ limit: "12mb" }));

app.get("/health", (_req, res) => {
  pruneSessions();
  res.json({ ok: true, pending: pending.size, approved: approved.size, sessions: sessions.size });
});

app.get("/api/auth/check", auth, (req, res) => {
  const ip = String(req.query.ip || "").trim();
  if (!isValidIp(ip)) {
    return res.status(400).json({ error: "invalid ip" });
  }
  if (isApproved(ip)) {
    return res.json({
      status: "approved",
      ip,
      expiresAt: approved.get(ip),
    });
  }
  return res.json({ status: "unknown", ip });
});

app.post("/api/auth/request", auth, async (req, res) => {
  const ip = String(req.body?.ip || "").trim();
  const mcUser = String(req.body?.mcUser || "").trim().slice(0, 32);

  if (!isValidIp(ip)) {
    return res.status(400).json({ error: "invalid ip" });
  }

  if (isApproved(ip)) {
    return res.json({
      status: "approved",
      ip,
      expiresAt: approved.get(ip),
    });
  }

  for (const [id, reqInfo] of pending.entries()) {
    if (reqInfo.ip === ip && reqInfo.status === "pending") {
      return res.json({ status: "pending", requestId: id, ip });
    }
  }

  const requestId = crypto.randomUUID();
  pending.set(requestId, {
    ip,
    status: "pending",
    createdAt: Date.now(),
    mcUser: mcUser || undefined,
  });

  try {
    const channel = await discord.channels.fetch(VERIFY_CHANNEL);
    if (!channel || !channel.isTextBased()) {
      throw new Error("verify channel unavailable");
    }

    const userPart = mcUser ? `\nMinecraft: \`${mcUser}\`` : "";
    const text =
      `**Запрос входа в AutoClanInvest**\n` +
      `Пользователь с IP \`${ip}\` зашёл в клиент.${userPart}\n` +
      `ID: \`${requestId}\``;

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`aci:approve:${requestId}`).setLabel("Подтвердить").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`aci:deny:${requestId}`).setLabel("Отклонить").setStyle(ButtonStyle.Danger)
    );

    const message = await channel.send({ content: text, components: [row] });
    const entry = pending.get(requestId);
    if (entry) {
      entry.messageId = message.id;
    }

    await log(`Новый запрос: IP \`${ip}\`${mcUser ? ` (${mcUser})` : ""}`);
  } catch (err) {
    pending.delete(requestId);
    console.error("request failed:", err);
    return res.status(500).json({ error: "discord send failed" });
  }

  return res.json({ status: "pending", requestId, ip });
});

app.get("/api/auth/status/:requestId", auth, (req, res) => {
  const requestId = String(req.params.requestId || "").trim();
  const entry = pending.get(requestId);
  if (!entry) {
    if (req.query.ip) {
      const ip = String(req.query.ip).trim();
      if (isApproved(ip)) {
        return res.json({ status: "approved", ip, expiresAt: approved.get(ip) });
      }
    }
    return res.json({ status: "expired", requestId });
  }

  if (entry.status === "approved") {
    return res.json({
      status: "approved",
      ip: entry.ip,
      expiresAt: approved.get(entry.ip) || null,
    });
  }

  return res.json({
    status: entry.status,
    ip: entry.ip,
    requestId,
  });
});

app.post("/api/auth/notify", auth, async (req, res) => {
  const ip = String(req.body?.ip || "").trim();
  const mcUser = String(req.body?.mcUser || "").trim().slice(0, 32);

  if (!isValidIp(ip)) {
    return res.status(400).json({ error: "invalid ip" });
  }

  const userPart = mcUser ? ` | Minecraft: \`${mcUser}\`` : "";
  await log(`✅ **Вход выполнен** — IP \`${ip}\`${userPart}`);

  return res.json({ ok: true, ip });
});

app.post("/api/session/heartbeat", auth, (req, res) => {
  if (!upsertSession(req.body)) {
    return res.status(400).json({ error: "sessionId and ip required" });
  }
  return res.json({ ok: true, pollId: currentPollId() });
});

app.post("/api/session/purchase", auth, async (req, res) => {
  const body = req.body || {};
  if (String(body.event || "") !== "purchase_confirmed") {
    return res.status(400).json({ error: "invalid event" });
  }
  const sessionId = String(body.sessionId || "").trim();
  let ip = String(body.ip || "").trim();
  let mcUser = String(body.mcUser || "").trim().slice(0, 32);
  const notifySeq = Math.floor(Number(body.notifySeq) || 0);
  if (notifySeq <= 0) {
    return res.status(400).json({ error: "notifySeq required" });
  }
  const prevSeq = sessionPurchaseSeq.get(sessionId) || 0;
  if (notifySeq <= prevSeq) {
    return res.json({ ok: true, dedup: true });
  }
  const buy = normalizeLastBuy({
    item: body.item,
    qty: body.qty,
    unit: body.unit,
    total: body.total,
    sellUnit: body.sellUnit,
    profitTotal: body.profitTotal,
    at: body.at,
    notifySeq: body.notifySeq,
  });
  if (buy && buy.at <= 0) {
    buy.at = Date.now();
  }

  if (!sessionId || !buy || buy.at <= 0) {
    return res.status(400).json({ error: "sessionId, unit and purchase time required" });
  }

  const existing = sessions.get(sessionId);
  if (!isValidIp(ip) && existing?.ip) {
    ip = existing.ip;
  }
  if (!mcUser && existing?.mcUser) {
    mcUser = existing.mcUser;
  }
  if (!isValidIp(ip)) {
    return res.status(400).json({ error: "unknown session ip — wait for heartbeat" });
  }

  const row = upsertSession({
    sessionId,
    ip,
    mcUser,
    status: "server",
    autobuy: true,
    lastBuy: buy,
  });
  if (!row) {
    return res.status(400).json({ error: "session upsert failed" });
  }
  recordPurchaseEvent({ ...body, mcUser: row.mcUser || mcUser });
  const sent = await notifyPurchaseChat(row, buy);
  if (sent) {
    sessionPurchaseSeq.set(sessionId, notifySeq);
  } else {
    console.warn("purchase POST ok but Discord send failed", sessionId, notifySeq);
  }
  return res.json({ ok: true, notified: sent });
});

app.post("/api/session/deal", auth, (req, res) => {
  const body = req.body || {};
  if (String(body.event || "") !== "deal_completed") {
    return res.status(400).json({ error: "invalid event" });
  }
  const row = recordDealEvent(body);
  if (!row) {
    return res.status(400).json({ error: "invalid deal" });
  }
  return res.json({ ok: true, day: row.dayKey, profit: row.profitFinal });
});

app.get("/api/session/ping-request", auth, (_req, res) => {
  return res.json({ pollId: currentPollId() });
});

app.post("/api/session/ping-response", auth, (req, res) => {
  const pollId = String(req.body?.pollId || "").trim();
  if (!activePoll || pollId !== activePoll.id || Date.now() >= activePoll.expiresAt) {
    return res.status(409).json({ error: "poll expired" });
  }
  if (!upsertSession(req.body)) {
    return res.status(400).json({ error: "sessionId and ip required" });
  }
  return res.json({ ok: true });
});

app.get("/api/session/commands", auth, (req, res) => {
  const sessionId = String(req.query.sessionId || "").trim();
  const list = cmdQueues.get(sessionId) || [];
  cmdQueues.set(sessionId, []);
  return res.json({ commands: list, pollId: currentPollId() });
});

app.post("/api/session/result", auth, (req, res) => {
  const commandId = String(req.body?.commandId || "").trim();
  if (!commandId) {
    return res.status(400).json({ error: "commandId required" });
  }
  cmdResults.set(commandId, {
    text: req.body?.text ? String(req.body.text).slice(0, 8000) : "",
    imageBase64: req.body?.imageBase64 ? String(req.body.imageBase64) : undefined,
    sessionId: req.body?.sessionId,
    doneAt: Date.now(),
  });
  return res.json({ ok: true });
});

async function log(text) {
  try {
    const channel = await discord.channels.fetch(LOG_CHANNEL);
    if (channel && channel.isTextBased()) {
      await channel.send(text);
    }
  } catch (err) {
    console.warn("log channel:", err.message);
  }
}

function hasVerifierRole(member) {
  return hasAdminRole(member);
}

const discord = new Client({
  intents: [GatewayIntentBits.Guilds],
});

async function resolveGuildId(client) {
  const fromEnv = String(process.env.DISCORD_GUILD_ID || "").trim();
  if (/^\d{17,20}$/.test(fromEnv)) {
    return fromEnv;
  }
  try {
    const ch = await client.channels.fetch(VERIFY_CHANNEL);
    if (ch && ch.guildId) {
      return ch.guildId;
    }
  } catch (err) {
    console.warn("resolveGuildId:", err.message);
  }
  return null;
}

async function registerSlashCommands(client) {
  const commands = [
    new SlashCommandBuilder().setName("active").setDescription("Активные сессии Minecraft с модом"),
    new SlashCommandBuilder()
      .setName("check")
      .setDescription("Найти сеанс по нику, IP или Discord")
      .addStringOption((o) => o.setName("query").setDescription("Ник, IP или Discord").setRequired(true)),
    new SlashCommandBuilder()
      .setName("lastbuy")
      .setDescription("Последняя покупка автобая на аккаунте (данные с мода)")
      .addStringOption((o) =>
        o.setName("query").setDescription("Ник Minecraft, IP или Discord").setRequired(true)
      ),
    new SlashCommandBuilder()
      .setName("daynews")
      .setDescription("Тест: итоги дня (как в 00:00 МСК) в канал daily"),
  ].map((c) => c.toJSON());

  const rest = new REST({ version: "10" }).setToken(TOKEN);
  const guildId = await resolveGuildId(client);

  if (guildId) {
    await rest.put(Routes.applicationGuildCommands(client.user.id, guildId), { body: commands });
    console.log(`Guild slash commands on ${guildId}: /active, /check, /lastbuy, /daynews`);
    return;
  }

  await rest.put(Routes.applicationCommands(client.user.id), { body: commands });
  console.log("Global slash commands: /active, /check, /lastbuy, /daynews");
}

discord.once(Events.ClientReady, async (c) => {
  console.log(`Discord bot ready as ${c.user.tag}`);
  try {
    await registerSlashCommands(c);
  } catch (err) {
    console.error("slash register failed:", err);
  }
  startDailyReportScheduler();
});

discord.on(Events.InteractionCreate, async (interaction) => {
  if (interaction.isChatInputCommand()) {
    if (!hasAdminRole(interaction.member)) {
      await interaction.reply({ content: "Нет прав (нужна роль админа/верификатора).", ephemeral: true });
      return;
    }

    if (interaction.commandName === "active") {
      await interaction.reply({ content: buildActiveText(), ephemeral: true });
      return;
    }

    if (interaction.commandName === "check") {
      const query = interaction.options.getString("query", true);
      const matches = matchSessions(query);
      if (matches.length === 0) {
        await interaction.reply({
          content: `Ничего не найдено по \`${query}\` (нет heartbeat за 30 сек).`,
          ephemeral: true,
        });
        return;
      }
      if (matches.length === 1) {
        const s = matches[0];
        await interaction.reply({
          content: `**Сеанс:** \`${s.mcUser || "?"}\` · ${statusLabel(s.status)} · IP \`${s.ip}\``,
          components: sessionControlRows(s.sessionId),
          ephemeral: true,
        });
        return;
      }
      await interaction.reply({
        content: `Найдено сеансов: **${matches.length}**. Выберите:`,
        components: [sessionPickMenu(matches)],
        ephemeral: true,
      });
      return;
    }

    if (interaction.commandName === "lastbuy") {
      const query = interaction.options.getString("query", true);
      const matches = matchSessions(query);
      if (matches.length === 0) {
        await interaction.reply({
          content: `Ничего не найдено по \`${query}\` (нет heartbeat ~30 сек). Запусти MC с модом и Discord-вход.`,
          ephemeral: true,
        });
        return;
      }
      if (matches.length === 1) {
        await enqueueCommand(matches[0].sessionId, "last_buy", interaction);
        return;
      }
      await interaction.reply({
        content: `Найдено **${matches.length}** сеансов. Выберите аккаунт для /lastbuy:`,
        components: [lastBuyPickMenu(matches)],
        ephemeral: true,
      });
      return;
    }

    if (interaction.commandName === "daynews") {
      await interaction.deferReply({ ephemeral: true });
      try {
        const dayKey = mskDateKey();
        await sendDailyReportToChannel(dayKey, true);
        await interaction.editReply({
          content: `Тест отправлен в <#${DAILY_CHANNEL}> за **${mskDateLabel(dayKey)}** (МСК, текущие накопленные данные).`,
        });
      } catch (err) {
        await interaction.editReply({ content: `Ошибка: ${err.message}` });
      }
      return;
    }
    return;
  }

  if (interaction.isStringSelectMenu() && interaction.customId === "aci:adm:lastbuy_pick") {
    if (!hasAdminRole(interaction.member)) {
      await interaction.reply({ content: "Нет прав.", ephemeral: true });
      return;
    }
    const sessionId = interaction.values[0];
    if (!sessions.has(sessionId)) {
      await interaction.update({ content: "Сеанс уже оффлайн.", components: [] });
      return;
    }
    await interaction.deferReply({ ephemeral: true });
    await enqueueCommand(sessionId, "last_buy", interaction, true);
    return;
  }

  if (interaction.isStringSelectMenu() && interaction.customId === "aci:adm:pick") {
    if (!hasAdminRole(interaction.member)) {
      await interaction.reply({ content: "Нет прав.", ephemeral: true });
      return;
    }
    const sessionId = interaction.values[0];
    const s = sessions.get(sessionId);
    if (!s) {
      await interaction.update({ content: "Сеанс уже оффлайн.", components: [] });
      return;
    }
    await interaction.update({
      content: `**Сеанс:** \`${s.mcUser || "?"}\` · ${statusLabel(s.status)} · IP \`${s.ip}\``,
      components: sessionControlRows(sessionId),
    });
    return;
  }

  if (interaction.isButton()) {
    const parts = interaction.customId.split(":");
    if (parts.length === 4 && parts[0] === "aci" && parts[1] === "adm") {
      if (!hasAdminRole(interaction.member)) {
        await interaction.reply({ content: "Нет прав.", ephemeral: true });
        return;
      }
      const typeMap = {
        last_buy: "last_buy",
        history: "history",
        profit24: "profit24",
        status: "status",
        screenshot_mc: "screenshot_mc",
        screenshot_full: "screenshot_full",
        screenshot: "screenshot_mc",
      };
      const action = parts[2];
      const sessionId = parts[3];
      const type = typeMap[action];
      if (!type || !sessions.has(sessionId)) {
        await interaction.reply({ content: "Сеанс оффлайн или неизвестная команда.", ephemeral: true });
        return;
      }
      await enqueueCommand(sessionId, type, interaction);
      return;
    }

    if (parts.length !== 3 || parts[0] !== "aci") {
      return;
    }

    const action = parts[1];
    const requestId = parts[2];
    const entry = pending.get(requestId);

    if (!entry) {
      await interaction.reply({
        content: "Запрос устарел или уже обработан.",
        ephemeral: true,
      });
      return;
    }

    if (entry.status !== "pending") {
      await interaction.reply({
        content: `Уже обработано: ${entry.status}`,
        ephemeral: true,
      });
      return;
    }

    if (!hasVerifierRole(interaction.member)) {
      await interaction.reply({
        content: "Нет прав для подтверждения входа.",
        ephemeral: true,
      });
      return;
    }

    if (action === "approve") {
      entry.status = "approved";
      approveIp(entry.ip);
      ipDiscord.set(entry.ip, {
        discordId: interaction.user.id,
        discordTag: interaction.user.tag,
      });
      await interaction.update({
        content: `${interaction.message.content}\n\n✅ **Подтверждено** — ${interaction.user.tag}`,
        components: [],
      });
      await interaction.followUp({
        content: `IP \`${entry.ip}\` одобрен на 24 часа.`,
        ephemeral: true,
      });
      await log(`✅ ${interaction.user.tag} подтвердил IP \`${entry.ip}\``);
      return;
    }

    if (action === "deny") {
      entry.status = "denied";
      await interaction.update({
        content: `${interaction.message.content}\n\n❌ **Отклонено** — ${interaction.user.tag}`,
        components: [],
      });
      await interaction.followUp({
        content: `IP \`${entry.ip}\` отклонён.`,
        ephemeral: true,
      });
      await log(`❌ ${interaction.user.tag} отклонил IP \`${entry.ip}\``);
    }
  }
});

setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of pending.entries()) {
    if (entry.status !== "pending") {
      if (now - entry.createdAt > APPROVAL_TTL_MS) {
        pending.delete(id);
      }
      continue;
    }
    if (now - entry.createdAt > 30 * 60 * 1000) {
      entry.status = "expired";
      pending.delete(id);
    }
  }
  for (const [ip, exp] of approved.entries()) {
    if (now > exp) {
      approved.delete(ip);
    }
  }
  pruneSessions();
  if (activePoll && Date.now() >= activePoll.expiresAt) {
    activePoll = null;
  }
  for (const [id, res] of cmdResults.entries()) {
    if (now - (res.doneAt || 0) > 5 * 60 * 1000) {
      cmdResults.delete(id);
    }
  }
}, 60_000);

app.listen(PORT, () => {
  console.log(`HTTP API on port ${PORT}`);
});

discord.login(TOKEN).catch((err) => {
  console.error("Discord login failed:", err);
  process.exit(1);
});

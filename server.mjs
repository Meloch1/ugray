import express from "express";
import cors from "cors";
import pg from "pg";
import { fileURLToPath } from "url";
import path from "path";

const { Pool } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ── ENV ──────────────────────────────────────────────────────────────────────
const PORT         = parseInt(process.env.PORT || "3000", 10);
const DATABASE_URL = process.env.DATABASE_URL || "";
const BOT_TOKEN    = process.env.TELEGRAM_BOT_TOKEN || "";
const APP_URL      = process.env.APP_URL || "";
const ADMIN_ID     = process.env.ADMIN_ID || "8147164463";
const BOT_USERNAME = process.env.BOT_USERNAME || "StreamRushBot";

// ── DB ───────────────────────────────────────────────────────────────────────
let pool = null;
let dbReady = false;

function getPool() {
  if (!pool && DATABASE_URL) {
    pool = new Pool({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false } });
  }
  return pool;
}

async function q(text, params) {
  const p = getPool();
  if (!p) throw new Error("DATABASE_URL не задан. Добавьте PostgreSQL в Railway → Variables.");
  return p.query(text, params);
}

// ── MIGRATIONS ───────────────────────────────────────────────────────────────
async function migrate() {
  await q(`
    CREATE TABLE IF NOT EXISTS user_balances (
      telegram_user_id TEXT PRIMARY KEY, username TEXT DEFAULT '',
      balance INTEGER NOT NULL DEFAULT 0, subscribers INTEGER NOT NULL DEFAULT 0,
      rating INTEGER NOT NULL DEFAULT 0, games_played INTEGER NOT NULL DEFAULT 0,
      max_multiplier_x100 INTEGER NOT NULL DEFAULT 100,
      total_earnings INTEGER NOT NULL DEFAULT 0, total_wagered INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS purchases (
      id SERIAL PRIMARY KEY, telegram_user_id TEXT NOT NULL, pack_id TEXT NOT NULL,
      game_stars INTEGER NOT NULL, tg_stars INTEGER NOT NULL,
      telegram_payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      claimed INTEGER NOT NULL DEFAULT 0, created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS referrals (
      id SERIAL PRIMARY KEY, referrer_id TEXT NOT NULL, referred_id TEXT NOT NULL,
      total_bonus_earned INTEGER NOT NULL DEFAULT 0, created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS withdrawals (
      id SERIAL PRIMARY KEY, user_id TEXT NOT NULL, username TEXT DEFAULT '',
      amount INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      admin_note TEXT DEFAULT '', created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      processed_at TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS game_history (
      id SERIAL PRIMARY KEY, user_id TEXT NOT NULL, game_type TEXT NOT NULL,
      bet INTEGER NOT NULL, result TEXT NOT NULL,
      multiplier_x100 INTEGER NOT NULL DEFAULT 100, payout INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS admin_ref_links (
      id SERIAL PRIMARY KEY, slug TEXT NOT NULL UNIQUE, label TEXT NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS admin_ref_attribution (
      id SERIAL PRIMARY KEY, link_id INTEGER NOT NULL, user_id TEXT NOT NULL,
      stars_purchased INTEGER NOT NULL DEFAULT 0, joined_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS admin_ref_attr_user_idx ON admin_ref_attribution(user_id);
    CREATE TABLE IF NOT EXISTS broadcasts (
      id SERIAL PRIMARY KEY, message TEXT NOT NULL, photo_url TEXT,
      photo_data TEXT, created_at TIMESTAMP DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS vip_users (
      user_id TEXT PRIMARY KEY, win_chance INTEGER NOT NULL DEFAULT 70,
      label TEXT NOT NULL DEFAULT '', created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
  `);
  dbReady = true;
  console.log("[StreamRush] Database ready");
}

// ── TELEGRAM ─────────────────────────────────────────────────────────────────
async function tgPost(method, body) {
  if (!BOT_TOKEN) return { ok: false };
  try {
    const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    return r.json();
  } catch { return { ok: false }; }
}

// ── EXPRESS ───────────────────────────────────────────────────────────────────
const app = express();
app.use(cors());
app.use(express.json({ limit: "12mb" }));
app.use(express.urlencoded({ extended: true, limit: "12mb" }));

function adminOnly(req, res, next) {
  if (req.headers["x-admin-id"] !== ADMIN_ID) return res.status(403).json({ error: "Доступ запрещён" });
  next();
}

// ── HEALTH (always works, even without DB) ───────────────────────────────────
app.get("/api/healthz", (_req, res) => res.json({ status: "ok", db: dbReady }));

// ── BALANCE ──────────────────────────────────────────────────────────────────
app.get("/api/balance/:userId", async (req, res) => {
  try {
    const { rows } = await q("SELECT * FROM user_balances WHERE telegram_user_id=$1 LIMIT 1", [req.params.userId]);
    if (!rows.length) { try { await q("INSERT INTO user_balances (telegram_user_id, username, balance) VALUES ($1, '', 0) ON CONFLICT DO NOTHING", [req.params.userId]); } catch(e){} return res.json({ balance:0, subscribers:0, rating:0, gamesPlayed:0, maxMultiplier:1.0, totalEarnings:0, totalWagered:0, username:"", isNew:true }); }
    const r = rows[0];
    res.json({ balance:r.balance, subscribers:r.subscribers, rating:r.rating, gamesPlayed:r.games_played, maxMultiplier:r.max_multiplier_x100/100, totalEarnings:r.total_earnings, totalWagered:r.total_wagered||0, username:r.username||"", isNew:false });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/balance/save", async (req, res) => {
  try {
    const { telegramUserId, balance, subscribers, rating, gamesPlayed, maxMultiplier, totalEarnings, totalWagered, username } = req.body;
    if (!telegramUserId) return res.status(400).json({ error: "Нет telegramUserId" });
    await q(`INSERT INTO user_balances (telegram_user_id,username,balance,subscribers,rating,games_played,max_multiplier_x100,total_earnings,total_wagered)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT (telegram_user_id) DO UPDATE SET username=$2,balance=$3,subscribers=$4,rating=$5,games_played=$6,max_multiplier_x100=$7,total_earnings=$8,total_wagered=$9,updated_at=NOW()`,
      [telegramUserId, username||"", Math.max(0,Math.floor(balance)), Math.max(0,Math.floor(subscribers)), Math.max(0,Math.floor(rating)), Math.max(0,Math.floor(gamesPlayed)), Math.max(100,Math.floor((maxMultiplier||1)*100)), Math.max(0,Math.floor(totalEarnings)), Math.max(0,Math.floor(totalWagered||0))]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── PAYMENTS ─────────────────────────────────────────────────────────────────
const STAR_PACKS = {
  pack_1:{gameStars:1,tgStars:1,label:"1 Звезда"}, pack_500:{gameStars:500,tgStars:500,label:"500 Звёзд"},
  pack_1500:{gameStars:1500,tgStars:1500,label:"1500 Звёзд"}, pack_5000:{gameStars:5000,tgStars:5000,label:"5000 Звёзд"},
  pack_15000:{gameStars:15000,tgStars:15000,label:"15000 Звёзд"},
};

app.post("/api/payments/invoice", async (req, res) => {
  try {
    const { packId, telegramUserId, customAmount } = req.body;
    if (!telegramUserId) return res.status(400).json({ error: "Нет telegramUserId" });
    if (!BOT_TOKEN) return res.status(500).json({ error: "TELEGRAM_BOT_TOKEN не задан" });
    let pack, resolvedPackId = packId;
    if (packId === "custom") {
      const amount = Math.floor(Number(customAmount));
      if (!amount||amount<1||amount>100000) return res.status(400).json({ error: "Сумма от 1 до 100000" });
      pack = { gameStars:amount, tgStars:amount, label:`${amount} Звёзд` };
      resolvedPackId = `custom_${amount}`;
    } else {
      pack = STAR_PACKS[packId];
      if (!pack) return res.status(400).json({ error: "Неверный пак" });
    }
    const payload = `${telegramUserId}:${resolvedPackId}:${Date.now()}`;
    const result = await tgPost("createInvoiceLink", { title:pack.label, description:`Пополнение StreamRush на ${pack.gameStars} ⭐`, payload, currency:"XTR", prices:[{label:pack.label,amount:pack.tgStars}] });
    if (!result.ok) return res.status(500).json({ error: result.description||"Ошибка Telegram API" });
    await q("INSERT INTO purchases (telegram_user_id,pack_id,game_stars,tg_stars,telegram_payload,status,claimed) VALUES ($1,$2,$3,$4,$5,'pending',0)",
      [String(telegramUserId), resolvedPackId, pack.gameStars, pack.tgStars, payload]);
    res.json({ invoiceUrl: result.result });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/payments/webhook", async (req, res) => {
  try {
    const update = req.body;
    if (update.pre_checkout_query) {
      await tgPost("answerPreCheckoutQuery", { pre_checkout_query_id:update.pre_checkout_query.id, ok:true });
      return res.json({ ok:true });
    }
    if (update.message?.successful_payment) {
      const payload = update.message.successful_payment.invoice_payload;
      const buyerId = String(update.message.from?.id ?? "");
      const { rows } = await q("SELECT * FROM purchases WHERE telegram_payload=$1 AND status='pending' LIMIT 1", [payload]);
      await q("UPDATE purchases SET status='completed' WHERE telegram_payload=$1 AND status='pending'", [payload]);
      if (rows.length && buyerId) {
        const purchase = rows[0];
        const bonus = Math.floor(purchase.game_stars * 0.05);
        if (bonus > 0) {
          const { rows: refRows } = await q("SELECT * FROM referrals WHERE referred_id=$1 LIMIT 1", [buyerId]);
          if (refRows.length) {
            await q("INSERT INTO purchases (telegram_user_id,pack_id,game_stars,tg_stars,telegram_payload,status,claimed) VALUES ($1,'referral_bonus',$2,0,$3,'completed',0)",
              [refRows[0].referrer_id, bonus, `referral:${refRows[0].referrer_id}:from:${buyerId}:${Date.now()}`]);
            await q("UPDATE referrals SET total_bonus_earned=total_bonus_earned+$1 WHERE id=$2", [bonus, refRows[0].id]);
          }
        }
        await q("UPDATE admin_ref_attribution SET stars_purchased=stars_purchased+$1 WHERE user_id=$2", [purchase.game_stars, buyerId]);
      }
      return res.json({ ok:true });
    }
    const text = update.message?.text ?? "";
    const chatId = update.message?.chat?.id;
    if (chatId && (text==="/start"||text==="/play"||text.startsWith("/start ")||text.startsWith("/play "))) {
      const startParam  = text.trim().split(" ")[1] ?? "";
      const refCode     = startParam.startsWith("ref_")   ? startParam.slice(4) : "";
      const alinkSlug   = startParam.startsWith("alink_") ? startParam.slice(6) : "";
      const baseUrl     = APP_URL || `https://${req.headers["x-forwarded-host"]||req.headers.host}`;
      let appUrl        = `${baseUrl}/`;
      if (refCode)   appUrl = `${baseUrl}/?ref=${refCode}`;
      if (alinkSlug) appUrl = `${baseUrl}/?alink=${alinkSlug}`;
      await tgPost("sendMessage", { chat_id:chatId, text:"🚀 *StreamRush* — стримерский краш\\-симулятор\\!\n\nВыходи в эфир, расти множитель и забирай деньги до краша\\.", parse_mode:"MarkdownV2", reply_markup:{inline_keyboard:[[{text:"🚀 Запустить игру",web_app:{url:appUrl}}]]} });
    }
    res.json({ ok:true });
  } catch(e) { console.error("webhook:", e.message); res.json({ ok:true }); }
});

app.get("/api/payments/credits/:userId", async (req, res) => {
  try {
    const { rows } = await q("SELECT game_stars FROM purchases WHERE telegram_user_id=$1 AND status='completed' AND claimed=0", [req.params.userId]);
    const total = rows.reduce((s,r) => s+r.game_stars, 0);
    if (rows.length) await q("UPDATE purchases SET claimed=1 WHERE telegram_user_id=$1 AND status='completed' AND claimed=0", [req.params.userId]);
    res.json({ credits:total, count:rows.length });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/payments/setup-webhook", async (req, res) => {
  const baseUrl = APP_URL || `https://${req.headers["x-forwarded-host"]||req.headers.host}`;
  const result = await tgPost("setWebhook", { url:`${baseUrl}/api/payments/webhook` });
  res.json(result);
});

// ── REFERRAL ─────────────────────────────────────────────────────────────────
app.get("/api/referral/info/:userId", async (req, res) => {
  try {
    let botUser = BOT_USERNAME;
    if (BOT_TOKEN) { try { const r = await tgPost("getMe",{}); botUser=r.result?.username||BOT_USERNAME; } catch{} }
    const { rows } = await q("SELECT total_bonus_earned FROM referrals WHERE referrer_id=$1", [req.params.userId]);
    res.json({ referralCode:`ref_${req.params.userId}`, referralLink:`https://t.me/${botUser}?startapp=ref_${req.params.userId}`, referredCount:rows.length, totalEarned:rows.reduce((s,r)=>s+r.total_bonus_earned,0) });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/referral/register", async (req, res) => {
  try {
    const { referrerId, newUserId } = req.body;
    if (!referrerId||!newUserId) return res.status(400).json({ error: "Нет параметров" });
    if (referrerId===newUserId) return res.status(400).json({ error: "Нельзя пригласить себя" });
    const { rows } = await q("SELECT id FROM referrals WHERE referred_id=$1 LIMIT 1", [newUserId]);
    if (rows.length) return res.json({ ok:true, alreadyRegistered:true });
    await q("INSERT INTO referrals (referrer_id,referred_id,total_bonus_earned) VALUES ($1,$2,0)", [referrerId, newUserId]);
    res.json({ ok:true, alreadyRegistered:false });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── WITHDRAW ─────────────────────────────────────────────────────────────────
app.post("/api/withdraw/request", async (req, res) => {
  try {
    const { userId, amount } = req.body;
    if (!userId) return res.status(400).json({ error: "Нет userId" });
    const stars = Math.floor(Number(amount));
    if (!stars||stars<500) return res.status(400).json({ error: "Минимальный вывод: 500 ⭐" });
    const { rows } = await q("SELECT balance,username FROM user_balances WHERE telegram_user_id=$1 LIMIT 1", [userId]);
    if (!rows.length||rows[0].balance<stars) return res.status(400).json({ error: "Недостаточно звёзд" });
    const { rows: pend } = await q("SELECT id FROM withdrawals WHERE user_id=$1 AND status='pending' LIMIT 1", [userId]);
    if (pend.length) return res.status(400).json({ error: "У вас уже есть активная заявка" });
    await q("INSERT INTO withdrawals (user_id,username,amount,status) VALUES ($1,$2,$3,'pending')", [userId, rows[0].username||"", stars]);
    res.json({ ok:true, message:"Заявка создана. Звёзды спишутся после одобрения администратором." });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/withdraw/history/:userId", async (req, res) => {
  try {
    const { rows } = await q("SELECT * FROM withdrawals WHERE user_id=$1 ORDER BY created_at DESC LIMIT 20", [req.params.userId]);
    res.json({ history:rows });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── TRANSFER ─────────────────────────────────────────────────────────────────
app.post("/api/transfer", async (req, res) => {
  try {
    const { fromUserId, toUsername, amount } = req.body;
    const stars = Math.floor(Number(amount));
    if (!fromUserId||!toUsername||!stars) return res.status(400).json({ error: "Неверные параметры" });
    if (stars<10) return res.status(400).json({ error: "Минимальный перевод: 10 ⭐" });
    const { rows: snd } = await q("SELECT * FROM user_balances WHERE telegram_user_id=$1 LIMIT 1", [fromUserId]);
    if (!snd.length) return res.status(404).json({ error: "Ваш профиль не найден" });
    if (snd[0].balance<stars) return res.status(400).json({ error: "Недостаточно звёзд" });
    const uname = toUsername.replace(/^@/,"").toLowerCase();
    const { rows: rcv } = await q("SELECT * FROM user_balances WHERE lower(username)=$1 LIMIT 1", [uname]);
    if (!rcv.length) return res.status(404).json({ error: `Пользователь @${uname} не найден` });
    if (rcv[0].telegram_user_id===fromUserId) return res.status(400).json({ error: "Нельзя переводить себе" });
    await q("UPDATE user_balances SET balance=balance-$1,updated_at=NOW() WHERE telegram_user_id=$2", [stars, fromUserId]);
    await q("UPDATE user_balances SET balance=balance+$1,updated_at=NOW() WHERE telegram_user_id=$2", [stars, rcv[0].telegram_user_id]);
    if (BOT_TOKEN) { const nm=snd[0].username?`@${snd[0].username}`:"Пользователь"; await tgPost("sendMessage",{chat_id:rcv[0].telegram_user_id,text:`⭐ ${nm} перевёл вам *${stars} звёзд*!`,parse_mode:"Markdown"}).catch(()=>{}); }
    res.json({ ok:true, toUsername:rcv[0].username||uname, stars });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── GAME HISTORY ─────────────────────────────────────────────────────────────
app.post("/api/game-history/log", async (req, res) => {
  try {
    const { userId, gameType, bet, result, multiplier, payout } = req.body;
    if (!userId||!gameType) return res.status(400).json({ error: "Нет userId или gameType" });
    await q("INSERT INTO game_history (user_id,game_type,bet,result,multiplier_x100,payout) VALUES ($1,$2,$3,$4,$5,$6)",
      [userId, gameType, Math.max(0,Math.floor(bet)), result, Math.round((multiplier||1)*100), Math.max(0,Math.floor(payout))]);
    res.json({ ok:true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/game-history/:userId", async (req, res) => {
  try {
    const { rows } = await q("SELECT * FROM game_history WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50", [req.params.userId]);
    res.json({ history:rows });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── ONLINE ───────────────────────────────────────────────────────────────────
const sessions = new Map();
setInterval(() => { const c=Date.now()-3*60*1000; for(const[k,v]of sessions)if(v<c)sessions.delete(k); }, 60000);
const online = () => { const c=Date.now()-2*60*1000; let n=0; for(const v of sessions.values())if(v>c)n++; return Math.max(1,n); };

app.post("/api/online/ping", (req, res) => {
  const { sessionId } = req.body;
  if (sessionId&&typeof sessionId==="string") sessions.set(sessionId.slice(0,64), Date.now());
  res.json({ online:online() });
});
app.get("/api/online/count", (_req, res) => res.json({ online:online() }));

// ── ADMIN ────────────────────────────────────────────────────────────────────
app.get("/api/admin/stats", adminOnly, async (_req, res) => {
  try {
    const [{rows:[u]},{rows:[p]},{rows:[w]},{rows:[b]}] = await Promise.all([
      q("SELECT count(*) as c FROM user_balances"),
      q("SELECT coalesce(sum(tg_stars),0) as t FROM purchases WHERE status='completed'"),
      q("SELECT count(*) as c,coalesce(sum(amount),0) as t FROM withdrawals WHERE status='pending'"),
      q("SELECT coalesce(sum(balance),0) as t FROM user_balances"),
    ]);
    res.json({ totalUsers:Number(u.c), totalStarsPurchased:Number(p.t), pendingWithdrawCount:Number(w.c), pendingWithdrawTotal:Number(w.t), totalBalancesInGame:Number(b.t) });
  } catch(e) { res.status(500).json({ error:e.message }); }
});

app.get("/api/admin/users", adminOnly, async (req, res) => {
  try {
    const limit=Math.min(Number(req.query.limit)||30,100), offset=Number(req.query.page||0)*limit;
    const { rows } = await q("SELECT * FROM user_balances ORDER BY balance DESC LIMIT $1 OFFSET $2", [limit, offset]);
    res.json({ users:rows });
  } catch(e) { res.status(500).json({ error:e.message }); }
});

app.post("/api/admin/give-stars", adminOnly, async (req, res) => {
  try {
    const { targetUserId, targetUsername, amount, note } = req.body;
    const stars = Math.floor(Number(amount));
    if (!stars||stars<1||stars>1000000) return res.status(400).json({ error:"Неверная сумма" });
    let userId = targetUserId;
    if (!userId&&targetUsername) {
      const uname = targetUsername.replace(/^@/,"").toLowerCase();
      const { rows } = await q("SELECT telegram_user_id FROM user_balances WHERE lower(username)=$1 LIMIT 1", [uname]);
      if (!rows.length) return res.status(404).json({ error:`@${uname} не найден` });
      userId = rows[0].telegram_user_id;
    }
    if (!userId) return res.status(400).json({ error:"Укажите userId или username" });
    const { rows } = await q("SELECT balance FROM user_balances WHERE telegram_user_id=$1 LIMIT 1", [userId]);
    if (rows.length) await q("UPDATE user_balances SET balance=balance+$1,updated_at=NOW() WHERE telegram_user_id=$2", [stars, userId]);
    else await q("INSERT INTO user_balances (telegram_user_id,balance) VALUES ($1,$2)", [userId, stars]);
    if (BOT_TOKEN) await tgPost("sendMessage",{chat_id:userId,text:`⭐ Администратор пополнил ваш баланс на *${stars} звёзд*!${note?`\n_${note}_`:""}`,parse_mode:"Markdown"}).catch(()=>{});
    res.json({ ok:true, userId, stars });
  } catch(e) { res.status(500).json({ error:e.message }); }
});

app.get("/api/admin/withdrawals", adminOnly, async (req, res) => {
  try {
    const status = req.query.status||"pending";
    const { rows } = status==="all"
      ? await q("SELECT * FROM withdrawals ORDER BY created_at DESC LIMIT 100")
      : await q("SELECT * FROM withdrawals WHERE status=$1 ORDER BY created_at DESC LIMIT 100", [status]);
    res.json({ withdrawals:rows });
  } catch(e) { res.status(500).json({ error:e.message }); }
});

app.post("/api/admin/process-withdrawal", adminOnly, async (req, res) => {
  try {
    const { id, action, note } = req.body;
    const { rows } = await q("SELECT * FROM withdrawals WHERE id=$1 AND status='pending' LIMIT 1", [id]);
    if (!rows.length) return res.status(404).json({ error:"Заявка не найдена" });
    const w = rows[0];
    if (action==="approve") {
      const { rows: ur } = await q("SELECT balance FROM user_balances WHERE telegram_user_id=$1 LIMIT 1", [w.user_id]);
      if (!ur.length||ur[0].balance<w.amount) return res.status(400).json({ error:"Недостаточно звёзд у пользователя" });
      await q("UPDATE user_balances SET balance=balance-$1,updated_at=NOW() WHERE telegram_user_id=$2", [w.amount, w.user_id]);
      await q("UPDATE withdrawals SET status='approved',admin_note=$1,processed_at=NOW() WHERE id=$2", [note||"", id]);
      if (BOT_TOKEN) await tgPost("sendMessage",{chat_id:w.user_id,text:`✅ Ваш вывод на *${w.amount} ⭐* одобрен!\n\nЗвёзды будут переведены в течение 24 часов.`,parse_mode:"Markdown"}).catch(()=>{});
      res.json({ ok:true, action:"approved" });
    } else {
      await q("UPDATE withdrawals SET status='rejected',admin_note=$1,processed_at=NOW() WHERE id=$2", [note||"", id]);
      if (BOT_TOKEN) await tgPost("sendMessage",{chat_id:w.user_id,text:`❌ Ваш вывод на *${w.amount} ⭐* отклонён.${note?`\nПричина: _${note}_`:""}`,parse_mode:"Markdown"}).catch(()=>{});
      res.json({ ok:true, action:"rejected" });
    }
  } catch(e) { res.status(500).json({ error:e.message }); }
});

app.post("/api/admin/set-balance", adminOnly, async (req, res) => {
  try {
    const { userId, balance } = req.body;
    await q("UPDATE user_balances SET balance=$1,updated_at=NOW() WHERE telegram_user_id=$2", [Math.max(0,Math.floor(Number(balance))), userId]);
    res.json({ ok:true });
  } catch(e) { res.status(500).json({ error:e.message }); }
});

app.get("/api/admin/user/:userId", adminOnly, async (req, res) => {
  try {
    const { rows } = await q("SELECT * FROM user_balances WHERE telegram_user_id=$1 LIMIT 1", [req.params.userId]);
    if (!rows.length) return res.status(404).json({ error:"Пользователь не найден" });
    const { rows: wd } = await q("SELECT * FROM withdrawals WHERE user_id=$1 ORDER BY created_at DESC LIMIT 10", [req.params.userId]);
    res.json({ user:rows[0], withdrawals:wd });
  } catch(e) { res.status(500).json({ error:e.message }); }
});

app.get("/api/admin/latest-broadcast", async (req, res) => {
  try {
    const { rows } = await q("SELECT id,message,photo_url,created_at FROM broadcasts ORDER BY created_at DESC LIMIT 1");
    res.json({ broadcast:rows[0]||null });
  } catch(e) { res.status(500).json({ error:e.message }); }
});

app.get("/api/admin/broadcast-image/:id", async (req, res) => {
  try {
    const { rows } = await q("SELECT photo_data FROM broadcasts WHERE id=$1 LIMIT 1", [Number(req.params.id)]);
    if (!rows.length||!rows[0].photo_data) return res.status(404).end();
    const raw = rows[0].photo_data;
    const m = raw.match(/^data:([^;]+);base64,(.+)$/);
    if (m) { res.setHeader("Content-Type",m[1]); res.setHeader("Cache-Control","public,max-age=86400"); return res.send(Buffer.from(m[2],"base64")); }
    res.setHeader("Content-Type","image/jpeg"); res.setHeader("Cache-Control","public,max-age=86400");
    res.send(Buffer.from(raw,"base64"));
  } catch(e) { res.status(500).json({ error:e.message }); }
});

app.post("/api/admin/broadcast", adminOnly, async (req, res) => {
  try {
    const { message, userIds, photoBase64 } = req.body;
    if (!message||message.trim().length<2) return res.status(400).json({ error:"Сообщение пустое" });
    if (!BOT_TOKEN) return res.status(503).json({ error:"TELEGRAM_BOT_TOKEN не задан" });
    const { rows:[ins] } = await q("INSERT INTO broadcasts (message,photo_url,photo_data) VALUES ($1,NULL,$2) RETURNING id", [message.trim(), photoBase64||null]);
    let photoUrl = null;
    if (photoBase64 && ins?.id) {
      const proto = req.headers["x-forwarded-proto"]||"https";
      const host = req.headers["x-forwarded-host"]||req.headers.host||"localhost";
      photoUrl = `${proto}://${host}/api/admin/broadcast-image/${ins.id}`;
      await q("UPDATE broadcasts SET photo_url=$1 WHERE id=$2", [photoUrl, ins.id]);
    }
    let targets = [];
    if (userIds&&userIds.length>0) targets=userIds;
    else { const { rows } = await q("SELECT telegram_user_id FROM user_balances LIMIT 1000"); targets=rows.map(r=>r.telegram_user_id); }
    let sent=0, failed=0;
    for (const uid of targets) {
      const r = photoUrl
        ? await tgPost("sendPhoto",{chat_id:uid,photo:photoUrl,caption:message,parse_mode:"Markdown"}).catch(()=>({ok:false}))
        : await tgPost("sendMessage",{chat_id:uid,text:message,parse_mode:"Markdown"}).catch(()=>({ok:false}));
      r.ok ? sent++ : failed++;
      await new Promise(r=>setTimeout(r,35));
    }
    res.json({ ok:true, sent, failed, total:targets.length });
  } catch(e) { res.status(500).json({ error:e.message }); }
});

// ── ADMIN REF LINKS ───────────────────────────────────────────────────────────
async function getActualBotUsername() {
  if (BOT_TOKEN) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/getMe`);
      const d = await r.json();
      if (d.result?.username) return d.result.username;
    } catch {}
  }
  return BOT_USERNAME;
}

app.get("/api/admin-ref-links", adminOnly, async (_req, res) => {
  try {
    const [{ rows: links }, botUser] = await Promise.all([
      q("SELECT * FROM admin_ref_links ORDER BY created_at"),
      getActualBotUsername(),
    ]);
    const result = await Promise.all(links.map(async l => {
      const { rows:[s] } = await q("SELECT count(*)::int as uc, coalesce(sum(stars_purchased),0)::int as sp FROM admin_ref_attribution WHERE link_id=$1", [l.id]);
      return { id:l.id, slug:l.slug, label:l.label, telegramLink:`https://t.me/${botUser}?startapp=alink_${l.slug}`, usersCount:s?.uc||0, starsPurchased:s?.sp||0, createdAt:l.created_at };
    }));
    res.json({ links:result, botUsername:botUser });
  } catch(e) { res.status(500).json({ error:e.message }); }
});

app.post("/api/admin-ref-links", adminOnly, async (req, res) => {
  try {
    const { slug: raw, label } = req.body;
    if (!raw||!label) return res.status(400).json({ error:"Нужны slug и label" });
    const slug = raw.toLowerCase().replace(/[^a-z0-9\-_]/g,"").slice(0,32);
    if (!slug) return res.status(400).json({ error:"Недопустимый slug" });
    const [{ rows:[l] }, botUser] = await Promise.all([
      q("INSERT INTO admin_ref_links (slug,label) VALUES ($1,$2) RETURNING *", [slug, label]),
      getActualBotUsername(),
    ]);
    res.json({ ok:true, link:{ id:l.id, slug:l.slug, label:l.label, telegramLink:`https://t.me/${botUser}?startapp=alink_${l.slug}`, usersCount:0, starsPurchased:0, createdAt:l.created_at } });
  } catch(e) {
    if (e.code==="23505") return res.status(409).json({ error:"Slug уже занят" });
    res.status(500).json({ error:e.message });
  }
});

app.delete("/api/admin-ref-links/:id", adminOnly, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    await q("DELETE FROM admin_ref_attribution WHERE link_id=$1", [id]);
    await q("DELETE FROM admin_ref_links WHERE id=$1", [id]);
    res.json({ ok:true });
  } catch(e) { res.status(500).json({ error:e.message }); }
});

app.post("/api/admin-ref-links/track", async (req, res) => {
  try {
    const { userId, slug } = req.body;
    if (!userId||!slug) return res.status(400).json({ error:"Нужны userId и slug" });
    const { rows } = await q("SELECT id FROM admin_ref_links WHERE slug=$1 LIMIT 1", [slug]);
    if (!rows.length) return res.json({ ok:false, error:"Ссылка не найдена" });
    await q("INSERT INTO admin_ref_attribution (link_id,user_id,stars_purchased) VALUES ($1,$2,0) ON CONFLICT DO NOTHING", [rows[0].id, userId]);
    res.json({ ok:true });
  } catch(e) { res.status(500).json({ error:e.message }); }
});

// ── VIP USERS ────────────────────────────────────────────────────────────────
app.get("/api/admin/vip", adminOnly, async (_req, res) => {
  try {
    const { rows } = await q("SELECT * FROM vip_users ORDER BY created_at");
    res.json({ users: rows });
  } catch(e) { res.status(500).json({ error:e.message }); }
});

app.post("/api/admin/vip", adminOnly, async (req, res) => {
  try {
    const { userId, winChance, label } = req.body;
    if (!userId || !winChance) return res.status(400).json({ error:"Нужны userId и winChance" });
    const chance = Math.min(99, Math.max(1, Math.round(winChance)));
    const { rows:[u] } = await q(
      "INSERT INTO vip_users (user_id,win_chance,label) VALUES ($1,$2,$3) ON CONFLICT (user_id) DO UPDATE SET win_chance=$2,label=$3 RETURNING *",
      [userId, chance, label||""]
    );
    res.json({ ok:true, user:u });
  } catch(e) { res.status(500).json({ error:e.message }); }
});

app.delete("/api/admin/vip/:userId", adminOnly, async (req, res) => {
  try {
    await q("DELETE FROM vip_users WHERE user_id=$1", [req.params.userId]);
    res.json({ ok:true });
  } catch(e) { res.status(500).json({ error:e.message }); }
});

app.get("/api/vip-status/:userId", async (req, res) => {
  try {
    const { rows } = await q("SELECT * FROM vip_users WHERE user_id=$1 LIMIT 1", [req.params.userId]);
    if (rows.length) {
      res.json({ isVip:true, winChance:rows[0].win_chance });
    } else {
      res.json({ isVip:false, winChance:47 });
    }
  } catch(e) { res.status(500).json({ error:e.message }); }
});

// ── STATIC ────────────────────────────────────────────────────────────────────
app.use(express.static(path.join(__dirname, "public")));
app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

// ── START: listen FIRST, then migrate ────────────────────────────────────────
app.listen(PORT, "0.0.0.0", () => {
  console.log(`[StreamRush] Listening on 0.0.0.0:${PORT}`);
  if (!DATABASE_URL) {
    console.warn("[StreamRush] WARNING: DATABASE_URL not set — DB routes will fail");
    return;
  }
  migrate().catch(err => console.error("[StreamRush] Migration error:", err.message));
});

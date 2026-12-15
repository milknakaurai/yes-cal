// Yes Cal — LINE calorie tracker bot for two people
// Cloudflare Worker: LINE webhook + Gemini calorie estimation + D1 + dashboard API + nightly cron

import { NUTRITION_HINTS, SUGGEST_POOL } from "./food-reference.js";
import * as W from "./wearables.js";
import * as J from "./jokes.js";

const LINE_API = "https://api.line.me/v2/bot";
const LINE_DATA_API = "https://api-data.line.me/v2/bot";

// เป้าหมาย 4 แบบ: ปรับแคลจาก TDEE + เป้าโปรตีนต่อน้ำหนักตัว (ค่ากลางของช่วงแนะนำ)
const GOALS = {
  health:   { label: "สุขภาพทั่วไป",        kcalAdjust: 0,    proteinPerKg: 0.9 }, // 0.8-1.0
  tone:     { label: "กระชับสัดส่วน/เฟิร์ม", kcalAdjust: 0,    proteinPerKg: 1.4 }, // 1.2-1.6
  muscle:   { label: "สร้างกล้ามเนื้อ",      kcalAdjust: 400,  proteinPerKg: 1.9 }, // 1.6-2.2
  fatloss:  { label: "ลดไขมัน/ลีนหุ่น",      kcalAdjust: -500, proteinPerKg: 2.0 }, // 1.8-2.2
  // ค่าเก่าจากเวอร์ชันแรก (คนที่ตั้งเป้าไว้ก่อนหน้ายังใช้ต่อได้)
  gain:     { label: "เพิ่มน้ำหนัก",         kcalAdjust: 400,  proteinPerKg: 1.8 },
  lose:     { label: "ลดน้ำหนัก",            kcalAdjust: -500, proteinPerKg: 1.6 },
  maintain: { label: "รักษาน้ำหนัก",         kcalAdjust: 0,    proteinPerKg: 1.4 },
};

const ACTIVITY_LEVELS = [
  { n: 1, factor: 1.2, label: "นั่งทำงาน แทบไม่ออกกำลังกาย" },
  { n: 2, factor: 1.375, label: "ออกกำลังกายเบา ๆ 1-3 วัน/สัปดาห์" },
  { n: 3, factor: 1.55, label: "ออกกำลังกายปานกลาง 3-5 วัน/สัปดาห์" },
  { n: 4, factor: 1.725, label: "ออกกำลังกายหนัก 6-7 วัน/สัปดาห์" },
  { n: 5, factor: 1.9, label: "หนักมาก/นักกีฬา/งานใช้แรง" },
];

// origin ของ worker (เช่น https://yes-cal.xxx.workers.dev) — ตั้งทุกครั้งที่มี request เข้ามา
// ใช้ประกอบลิงก์หน้าสถิติตอนบอทตอบในแชท จะได้ไม่ต้อง hardcode โดเมน
let PUBLIC_ORIGIN = "";

const PRETTY_PATHS = {
  "/connect": "/connect.html",
  "/workout": "/workout.html",
  "/calories": "/calories.html",
  "/privacy": "/privacy.html",
  "/terms": "/terms.html",
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    PUBLIC_ORIGIN = url.origin;

    if (url.pathname === "/webhook" && request.method === "POST") {
      return handleWebhook(request, env, ctx);
    }
    if (url.pathname.startsWith("/api/")) {
      return handleApi(url, request, env);
    }
    // ---- เชื่อมบัญชีนาฬิกา ----
    const oauth = url.pathname.match(/^\/oauth\/(whoop|google)\/(start|callback)$/);
    if (oauth) {
      return handleOAuth(url, env, oauth[1], oauth[2]);
    }

    // path สวย ๆ → ไฟล์จริงใน public/ (ปกติ static assets จับให้อยู่แล้ว อันนี้กันเหนียว)
    // /privacy กับ /terms ต้องเปิดได้แบบสาธารณะ เพราะ Whoop/Google เอาไปโชว์ในหน้าขอสิทธิ์
    const page = PRETTY_PATHS[url.pathname.replace(/\/$/, "") || "/"];
    if (page) return env.ASSETS.fetch(new URL(page, url));
    return new Response("Not found", { status: 404 });
  },

  async scheduled(event, env, ctx) {
    // แยกตาม cron ให้ชัด — เดิมใช้ ternary แล้ว cron ใหม่ทุกตัวจะไปโผล่เป็นการทวงกลุ่ม
    const JOBS = {
      "0 14 * * *": pushNightlySummary,      // 21:00 ไทย — สรุปแคลอรี่ (ปิดอยู่)
      // 20:00 ไทย — เตือนเบา ๆ ให้ออกกำลังกาย เฉพาะ MCL FOOD (ไม่แท็กชื่อ ไม่มีลิสต์คนที่ยังไม่ออก)
      // ก่อนถึงเวลาทวงจริงจัง (มีแท็กชื่อ) ตอน 22:00 ที่ทุกกลุ่มรวมถึง MCL FOOD ได้เหมือนกันหมด
      "0 13 * * *": (e) => pushWorkoutRemindEarly(e, MCL_FOOD_CHAT_ID),
      // 22:00 ไทย — ทวงทุกห้องชาเลนจ์เหมือนเดิม (รวม MCL FOOD ด้วย ไม่แยกเวลาแล้ว)
      "0 15 * * *": pushChallengeReminder,
      "0 */3 * * *": syncWearableCheckins,   // ทุก 3 ชม. — ดึงการออกกำลังกายจากนาฬิกา
    };
    const job = JOBS[event.cron] || syncWearableCheckins;
    ctx.waitUntil(job(env));
  },
};

// chat_id ของกลุ่ม MCL FOOD — กลุ่มหลักของ Milk+Charlie หลังรวมสองโหมด (แคล+ออกกำลังกาย) เป็นทางเดียว
// ฮาร์ดโค้ดไว้ตรง ๆ เพราะมีอยู่กลุ่มเดียวที่ต้องการเวลาทวงต่างจากกลุ่มชาเลนจ์อื่น ไม่คุ้มทำกลไกทั่วไป
const MCL_FOOD_CHAT_ID = "Ca72ed7ba5b092092c6b0c1529e3a53cb";

// ---------------------------------------------------------------- webhook

async function handleWebhook(request, env, ctx) {
  const bodyText = await request.text();

  const ok = await verifyLineSignature(
    bodyText,
    request.headers.get("x-line-signature"),
    sec(env, "LINE_CHANNEL_SECRET")
  );
  if (!ok) return new Response("Bad signature", { status: 403 });

  const body = JSON.parse(bodyText);
  // ตอบ 200 ทันที กัน LINE retry แล้วค่อยประมวลผลต่อเบื้องหลัง
  ctx.waitUntil(handleEvents(body.events || [], env));
  return new Response("OK");
}

async function verifyLineSignature(bodyText, signature, secret) {
  if (!signature || !secret) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(bodyText));
  return bytesToBase64(new Uint8Array(mac)) === signature;
}

async function handleEvents(events, env) {
  for (const event of events) {
    try {
      await handleEvent(event, env);
    } catch (err) {
      console.error("event error", err.stack || err.message);
      await logError(env, "handleEvent", err, {
        chatId: event?.source?.groupId || event?.source?.roomId || event?.source?.userId,
        userId: event?.source?.userId,
      });
      if (event.replyToken) {
        await lineReply(env, event.replyToken, "ขอโทษครับ มีปัญหาชั่วคราว ลองใหม่อีกทีนะ 🙏").catch(() => {});
      }
    }
  }
}

// เก็บ error จริงไว้ใน D1 — console.error ของ Cloudflare หายไปเลยถ้าไม่มีใคร tail อยู่ตอนนั้นพอดี
// (เจอจริง 1 ก.ย.: มีปัญหาแล้วย้อนไปดูสาเหตุจริงจาก log ไม่ได้เลย ต้องเดาจากข้อมูลอ้อม ๆ ใน D1 แทน)
// ตารางนี้เป็นของเสริมเหมือนกัน ห่อ try/catch กันเอง ห้ามพังแล้วลากอะไรลงไปด้วย
let errorLogReady = false;
async function ensureErrorLog(env) {
  if (errorLogReady) return;
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS error_log (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       where_ TEXT, message TEXT, stack TEXT,
       chat_id TEXT, line_user_id TEXT,
       created_at TEXT DEFAULT (datetime('now')))`
  ).run();
  errorLogReady = true;
}

async function logError(env, where, err, ctx = {}) {
  try {
    await ensureErrorLog(env);
    await env.DB.prepare(
      `INSERT INTO error_log (where_, message, stack, chat_id, line_user_id) VALUES (?, ?, ?, ?, ?)`
    ).bind(where, String(err?.message || err).slice(0, 500), String(err?.stack || "").slice(0, 2000),
      ctx.chatId || null, ctx.userId || null).run();
    // เก็บสั้น ๆ พอ ไม่ใช่ระบบ observability เต็มรูปแบบ — ล้างของเก่ากว่า 14 วันทุกครั้งที่มีของใหม่เข้า
    await env.DB.prepare(
      `DELETE FROM error_log WHERE (julianday('now') - julianday(created_at)) > 14`
    ).run();
  } catch { /* ของเสริม พังแล้วต้องไม่ลากอะไรลงไปด้วย */ }
}

async function handleEvent(event, env) {
  // จำห้องแชทไว้สำหรับส่งข้อความเตือนตามเวลา
  if (event.source) await rememberChatTarget(env, event.source);

  if (event.type === "join" || event.type === "follow") {
    return lineReply(env, event.replyToken, greetingText());
  }
  if (event.type !== "message") return;

  const userId = event.source?.userId;
  if (!userId) return;

  const chatId = event.source.groupId || event.source.roomId || userId;
  const text = event.message.type === "text" ? event.message.text.trim() : "";
  await rememberPerson(env, chatId, userId, event.source);

  // คำสั่งเชื่อมนาฬิกาใช้ได้เสมอ เช็คก่อนเข้าทางบันทึกอาหาร/ออกกำลังกาย
  const wearable = await handleWearableCommand(env, event, userId, chatId, text);
  if (wearable.handled) return wearable.promise;

  // รวมสองโหมดเดิม (แคลอรี่/ชาเลนจ์) เป็นทางเดียว — ทุกห้องแท็กได้ทั้งอาหารและออกกำลังกาย
  // (เจ้าของขอรวมหลังเหลือผู้ใช้แค่ Milk กับ Charlie — ไม่ต้องสลับโหมดอีกต่อไป)
  if (event.message.type === "image") {
    return handleUnifiedImage(event, env, userId, chatId);
  }
  if (event.message.type === "text") {
    return handleUnifiedText(event, env, userId, chatId, text);
  }
}

async function rememberChatTarget(env, source) {
  const id = source.groupId || source.roomId || source.userId;
  const type = source.type; // 'group' | 'room' | 'user'
  if (!id) return;
  // แค่บันทึกไว้ให้ cron ทวง 22:00 หาเจอ — ไม่ใช่ของที่ต้องมีก่อนถึงจะตอบข้อความนี้ได้
  // พังแล้วต้องไม่ทำให้ทั้งข้อความตอบไม่ได้ (เจอจริง 1 ก.ย.: บั๊กจุดเล็ก ๆ ก่อนถึงจุดแยกโหมด
  // ทำให้บอทตอบ "มีปัญหาชั่วคราว" ทุกข้อความ ทั้งที่ตัวฟีเจอร์หลักไม่ได้เกี่ยวอะไรด้วยเลย)
  try {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO chat_targets (id, type) VALUES (?, ?)"
    ).bind(id, type).run();
  } catch (e) {
    console.error("rememberChatTarget failed", e.message);
    await logError(env, "rememberChatTarget", e, { chatId: id, userId: source.userId });
  }
}

// ---------------------------------------------------------------- text commands

// รวมโหมดแคลอรี่ + โหมดชาเลนจ์เดิมเป็นทางเดียว — ทุกห้องแท็กได้ทั้งอาหารและออกกำลังกาย
// (เจ้าของขอรวมหลังเหลือผู้ใช้แค่ Milk กับ Charlie 2 คน ไม่ต้องพิมพ์ "ออกกำลังกาย" สลับโหมดอีกต่อไป)
async function handleUnifiedText(event, env, userId, chatId, text) {
  const user = await getOrCreateUser(env, userId, event.source);

  // อยู่ระหว่าง flow ตั้งเป้า → ข้อความถัดไปคือคำตอบ
  if (user.setup_state) {
    if (/^ยกเลิก/.test(text)) {
      await env.DB.prepare(
        "UPDATE users SET setup_state = NULL, setup_draft = NULL WHERE line_user_id = ?"
      ).bind(userId).run();
      return lineReply(env, event.replyToken, `ยกเลิกการตั้งเป้าแล้วครับ (${user.display_name})`);
    }
    return continueSetup(env, event, user, text);
  }

  if (/^(ตั้งเป้า|ตั้งเป้าหมาย)$/.test(text)) return startSetup(env, event, user);
  if (/^(ช่วยเหลือ|คำสั่ง|help)$/i.test(text)) return lineReply(env, event.replyToken, unifiedHelpText());
  if (/^เป้าหมาย$/.test(text)) return replyGoal(env, event, user);
  const proteinGoalMatch = text.match(/^เป้าโปรตีน\s*(\d+)?\s*(?:g|กรัม)?$/i);
  if (proteinGoalMatch) return setProteinTarget(env, event, user, parseInt(proteinGoalMatch[1] || "0", 10));
  const suggest = text.match(/^(?:กินอะไรดี|กินไรดี|กินอะไรดีวันนี้|กินไรดีวันนี้|แนะนำเมนู|แนะนำอาหาร|เมนูแนะนำ)(?:\s+(.*))?$/);
  if (suggest) return replySuggestion(env, event, user, (suggest[1] || "").trim());

  // "สรุป"/"วันนี้" ชนกันระหว่างสองโหมดเดิม (สรุปอาหาร vs เช็คว่าใครยังไม่ออก) — เจ้าของเลือกรวมเป็นสรุปเดียว
  if (/^(สรุป|วันนี้)$/.test(text)) return replyCombinedSummary(env, event, chatId);
  if (/^(สัปดาห์|รายสัปดาห์)$/.test(text)) return replyWeekSummary(env, event, chatId);

  // คำสั่งฝั่งชาเลนจ์เดิม — คำเฉพาะ ไม่ชนกับฝั่งอาหาร
  if (/^(เข้าร่วม|สมัคร|join)$/i.test(text)) return joinChallenge(env, event, chatId, userId);
  if (/^(ออกจากชาเลนจ์|ขอออก|leave)$/i.test(text)) return leaveChallenge(env, event, chatId, userId);
  if (/^(ใครยังไม่ออก|ใครยังไม่|เช็คชื่อ)$/.test(text)) return replyChallengeToday(env, event, chatId);
  if (/^(เตือน|ทวง|แท็ก)$/.test(text)) return replyNudge(env, event, chatId);
  if (/^(สมาชิก|รายชื่อ|ใครอยู่บ้าง)$/.test(text)) return replyMembers(env, event, chatId);
  if (/^(เว็บ|ลิงก์|ลิงค์|ลิ้งค์|link|dashboard)$/i.test(text)) return replyDashboardLink(env, event, chatId);
  if (/^(ลิงก์ใหม่|ลิงค์ใหม่|เปลี่ยนลิงก์|เปลี่ยนลิงค์)$/.test(text)) return replyDashboardLink(env, event, chatId, true);
  if (/^(ย้ายกลับ|เลิกย้าย|ยกเลิกการย้าย|undo)$/i.test(text)) return replyUndoMove(env, event, chatId);
  // เดิม "สรุป" เป็นชื่อเล่นของอันดับด้วย — ตัดออกแล้วเพราะชนกับสรุปรวมด้านบน เหลือแค่ "อันดับ"/"ตาราง"
  if (/^(อันดับ|ตาราง|leaderboard)$/i.test(text)) return replyLeaderboard(env, event, chatId);

  // "ลบ" ชนกันเหมือนกัน (ลบมื้ออาหารล่าสุด vs ลบการออกกำลังกายล่าสุด)
  // ไม่ระบุอะไรเพิ่ม → ลบอันที่บันทึกล่าสุดจริง ๆ (เทียบเวลา) · ระบุหมายเลข/reply/แท็กชื่อคนอื่น
  // = เจาะจงอยากลบการออกกำลังกาย (ของเดิมที่รองรับหลายรายการ/หลายคนต่อวันอยู่แล้ว)
  const mentioneesForDelete = event.message?.mention?.mentionees || [];
  const bareForDelete = stripMentions(text, mentioneesForDelete);
  const delMatch = bareForDelete.match(/^(?:ลบ|ลบล่าสุด|ยกเลิก)\s*(\d+)?$/);
  if (delMatch) {
    const quotedMessageId = event.message?.quotedMessageId || event.message?.quotedMessage?.id || null;
    const mentionedIds = mentioneesForDelete.map((m) => m.userId).filter(Boolean);
    if (delMatch[1] || quotedMessageId || mentionedIds.length) {
      return deleteWorkout(env, event, chatId, userId, {
        index: delMatch[1] ? parseInt(delMatch[1], 10) : null,
        quotedMessageId,
        mentionedIds,
      });
    }
    return deleteLastEntry(env, event, user, chatId);
  }

  // คำว่า "ออกกำลังกาย" เฉย ๆ กำกวมเกินไป ยังเช็คอินไม่ได้ (เช็คบนข้อความดิบ เหมือนโหมดชาเลนจ์เดิม)
  if (isVagueWorkoutWord(text)) {
    return lineReply(env, event.replyToken,
      "บอกด้วยว่าทำอะไรมาครับ 💪 คำว่า \"ออกกำลังกาย\" เฉย ๆ ยังเช็คอินไม่ได้\n\n" +
      "ส่งรูปหน้าจอนาฬิกา/แอป หรือพิมพ์ให้มีจำนวน เช่น\n" +
      "  \"วิ่ง 5 กม.\"  \"เล่นเวท 1 ชม.\"  \"วิดพื้น 50 ครั้ง\"\n\n" +
      "ยังไม่ได้สมัคร? พิมพ์ \"เข้าร่วม\"");
  }

  if (/^(ล้างวันนี้|รีเซ็ตวันนี้|เริ่มใหม่วันนี้|ล้าง|รีเซ็ต|reset)$/i.test(text)) return clearToday(env, event, user);

  const weightMatch = text.match(/^(?:น้ำหนัก|นน\.?)\s*([\d.]+)\s*(?:กก|kg)?\.?$/i);
  if (weightMatch) return logWeight(env, event, user, parseFloat(weightMatch[1]));

  // ตัดคำแท็ก @ชื่อ ทั้งหมดออก (ทั้งแท็กบอทและแท็กเพื่อน) ไว้ใช้ทั้งทางอาหารและออกกำลังกาย
  const mentionees = event.message?.mention?.mentionees || [];
  const botId = await getBotUserId(env);
  const mentioned = mentionees.some((m) => m.userId === botId);
  const bare = stripMentions(text, mentionees);

  // "อันนี้คือเมื่อวาน" ลอย ๆ = ขอย้ายรายการออกกำลังกายล่าสุดย้อนหลัง (ของเดิม เฉพาะออกกำลังกาย)
  const back = parseBackdate(bare);
  if (isBackdateOnly(bare)) {
    return moveLastWorkoutBack(env, event, chatId, userId, {
      days: back.days,
      quotedMessageId: event.message?.quotedMessageId || event.message?.quotedMessage?.id || null,
      mentionedIds: mentionees.map((m) => m.userId).filter(Boolean),
    });
  }

  const someoneElse = mentionees.map((m) => m.userId).find((u) => u && u !== botId && u !== userId);
  const dateOverride = back.days && looksLikeWorkout(back.rest) ? bkkDateOffset(-back.days) : null;

  // ถามว่าเช็คอินออกกำลังกายอะไรไว้ ต้องมาก่อนทางบันทึกทุกทาง ไม่งั้นคำถามจะถูกอ่านเป็นการรายงาน
  // (ต้องเช็คก่อนด่าน "แท็กชื่อเพื่อน = บันทึกแทน" ด้วย ไม่งั้น "@Erk เมื่อวานออกอะไรบ้าง" จะถูกอ่าน
  // เป็นการบอกว่า Erk ออกกำลังกายชื่อ "อะไรบ้าง" แล้วไปบันทึกแทนให้ผิด ๆ)
  if (isHistoryQuestion(bare)) {
    return replyWorkoutHistory(env, event, chatId, someoneElse || userId, back.days, userId);
  }

  // แท็กชื่อเพื่อนพร้อมเล่าว่าเขาออกกำลังกายอะไรมา = บันทึกแทนให้ (ของเดิม เฉพาะออกกำลังกาย)
  if (someoneElse && back.rest.length <= 120 && !isVagueWorkoutWord(back.rest) && looksLikeWorkout(back.rest)) {
    return logForMember(env, event, chatId, userId, someoneElse, back.rest, dateOverride);
  }

  // ถูกแท็กบอทมาตรง ๆ ต้องตอบเสมอ (ลองรูปที่ reply มา แล้วลองทางออกกำลังกาย แล้วค่อยทางอาหาร)
  if (mentioned) {
    return replyWhenTaggedUnified(env, event, chatId, userId, user, bare);
  }

  // เก็บข้อความนี้ไว้ชั่วคราว เผื่อพิมพ์รายละเอียดแยกเป็นหลายท่อนแล้วมาแท็กบอทปิดท้ายทีหลัง
  await rememberScratch(env, chatId, userId, bare);

  // ไม่ใช่คำสั่งและไม่ได้แท็ก → ลองทางอาหารก่อน แล้วค่อยทางออกกำลังกาย แล้วค่อยลองแก้มื้อเก่า
  // (dateOverride มาจากคำบอกวันที่พ่วงรายละเอียดมาด้วย เช่น "3 วันที่แล้ว ตีกอล์ฟ 2 ถาด")
  return maybeLogFoodOrWorkout(env, event, user, chatId, bare, false, dateOverride);
}

function greetingText() {
  return [
    "สวัสดีครับ ผม Yes Cal 🍚 บอทนับแคลอรี่ประจำบ้าน",
    "",
    "เริ่มจากพิมพ์ \"ตั้งเป้า\" เพื่อคำนวณแคลอรี่เป้าหมายของแต่ละคนก่อนนะครับ (พิมพ์ได้ทั้งสองคนเลย)",
    "",
    "จากนั้นกินอะไรก็พิมพ์บอกได้เลย เช่น \"ข้าวมันไก่ 1 จาน\" หรือส่งรูปอาหารมาก็ได้ 📸",
    "💪 ออกกำลังกายก็พิมพ์บอกหรือส่งรูปหน้าจอสรุปผลได้เหมือนกัน เช่น \"วิ่ง 5 กม.\"",
    "",
    "พิมพ์ \"คำสั่ง\" เพื่อดูวิธีใช้ทั้งหมด",
  ].join("\n");
}

// รวม help ของสองโหมดเดิมเข้าด้วยกัน (เดิมแยก helpText()/challengeHelpText() คนละโหมด)
function unifiedHelpText() {
  return [
    "วิธีใช้ Yes Cal 📖",
    "",
    "🍽️ บันทึกอาหาร — พิมพ์สิ่งที่กิน เช่น \"ข้าวมันไก่ 1 จาน\" หรือส่งรูปอาหารมาเลย",
    "💪 บันทึกออกกำลังกาย — พิมพ์บอก เช่น \"วิ่ง 5 กม.\" \"เล่นเวท 1 ชม.\" หรือส่งรูปหน้าจอสรุปผล",
    "⌚ เชื่อมนาฬิกา — ต่อ WHOOP หรือ Fitbit แล้วบอทเช็คอินออกกำลังกายให้เอง ไม่ต้องส่งรูป",
    "",
    "🎯 ตั้งเป้า — คำนวณแคลเป้าหมายรายวัน",
    "💪 เป้าโปรตีน 140 — ตั้งเป้าโปรตีนเอง (ปกติคำนวณให้จากน้ำหนัก)",
    "⚖️ น้ำหนัก 65.5 — บันทึกน้ำหนักวันนี้",
    "😴 นอน — สรุปการนอนกับ recovery จากนาฬิกา",
    "🍜 กินอะไรดี — แนะนำเมนูให้พอดีกับที่เหลือของวันนี้",
    "     ใส่เงื่อนไขต่อท้ายได้ เช่น \"กินอะไรดี ร้านตามสั่ง\"",
    "",
    "📊 สรุป / วันนี้ — ยอดอาหารวันนี้ + ใครออกกำลังกายแล้วบ้าง",
    "📅 สัปดาห์ — ยอดอาหารย้อนหลัง 7 วัน",
    "🏆 อันดับ — ตารางออกกำลังกาย 7 วันล่าสุด",
    "🗑️ ลบ — ลบรายการล่าสุด (อาหารหรือออกกำลังกาย แล้วแต่อันไหนเพิ่งบันทึกกว่า)",
    "   ระบุหมายเลข/แท็กชื่อ/reply ที่รูป — ลบรายการออกกำลังกายที่เจาะจงได้",
    "🧹 ล้างวันนี้ — ลบรายการอาหารวันนี้ทั้งหมด (เฉพาะของตัวเอง)",
    "🎯 เป้าหมาย — ดูเป้าที่ตั้งไว้",
    "",
    "เข้าร่วม / ออกจากชาเลนจ์ — สมัคร/ถอนตัวจากการติดตามออกกำลังกาย",
    "เมื่อวานออกกำลังอะไร — ดูว่าวันนั้นเช็คอินอะไรไว้บ้าง (แท็กชื่อเพื่อนถามของเขาได้)",
    "ลบ 1 / แท็กชื่อ + ลบ — ลบรายการออกกำลังกายที่เจาะจงของตัวเองหรือเพื่อน",
    "เมื่อวาน / วานซืน / 3 วันที่แล้ว — ย้ายรายการออกกำลังกายไปเป็นของวันนั้น",
    "ย้ายกลับ — กู้คืนการย้ายวันที่ครั้งล่าสุด",
    "@ชื่อเพื่อน + เล่าว่าเขาออกอะไร — บันทึกแทนเพื่อนได้",
    "เตือน — แท็กชื่อคนที่ยังไม่ออกวันนี้",
    "เว็บ / ลิงก์ใหม่ — ลิงก์หน้าสถิติของห้องนี้",
    "ซิงก์ — ดึงข้อมูลจากนาฬิกามาเช็คอินทันที ไม่ต้องรอรอบถัดไป",
    "",
    "ทุกวันบอทจะเตือนคนที่ยังไม่ออกกำลังกายให้เองครับ ⏰",
  ].join("\n");
}

// ---------------------------------------------------------------- setup flow (TDEE)

async function startSetup(env, event, user) {
  await env.DB.prepare(
    "UPDATE users SET setup_state = 'sex', setup_draft = '{}' WHERE line_user_id = ?"
  ).bind(user.line_user_id).run();
  return lineReply(
    env, event.replyToken,
    `มาตั้งเป้ากันครับ ${user.display_name} 🎯\n(ถามทีละข้อ ตอบในแชทได้เลย / พิมพ์ "ยกเลิก" เพื่อออก)\n\nข้อ 1: เพศอะไรครับ? (ชาย/หญิง)`
  );
}

async function continueSetup(env, event, user, text) {
  const draft = JSON.parse(user.setup_draft || "{}");
  const state = user.setup_state;
  let nextState = null;
  let reply = "";

  const num = parseFloat((text.match(/[\d.]+/) || [])[0]);

  if (state === "sex") {
    if (/ชาย|ผู้ช|^ช$|male/i.test(text)) draft.sex = "male";
    else if (/หญิง|ผู้ห|^ญ$|female/i.test(text)) draft.sex = "female";
    else return lineReply(env, event.replyToken, "ตอบ \"ชาย\" หรือ \"หญิง\" ครับ");
    nextState = "age";
    reply = "ข้อ 2: อายุเท่าไหร่ครับ? (ปี)";
  } else if (state === "age") {
    if (!num || num < 10 || num > 100) return lineReply(env, event.replyToken, "ขออายุเป็นตัวเลข 10-100 ปีครับ");
    draft.age = Math.round(num);
    nextState = "height";
    reply = "ข้อ 3: ส่วนสูงกี่เซนติเมตรครับ?";
  } else if (state === "height") {
    if (!num || num < 100 || num > 250) return lineReply(env, event.replyToken, "ขอส่วนสูง 100-250 ซม. ครับ");
    draft.height_cm = num;
    nextState = "weight";
    reply = "ข้อ 4: น้ำหนักกี่กิโลกรัมครับ?";
  } else if (state === "weight") {
    if (!num || num < 25 || num > 300) return lineReply(env, event.replyToken, "ขอน้ำหนัก 25-300 กก. ครับ");
    draft.weight_kg = num;
    nextState = "activity";
    reply =
      "ข้อ 5: กิจกรรมในแต่ละวันระดับไหนครับ? (ตอบ 1-5)\n" +
      ACTIVITY_LEVELS.map((a) => `${a.n}. ${a.label}`).join("\n");
  } else if (state === "activity") {
    const lvl = ACTIVITY_LEVELS.find((a) => a.n === Math.round(num));
    if (!lvl) return lineReply(env, event.replyToken, "ตอบเป็นตัวเลข 1-5 ครับ");
    draft.activity = lvl.factor;
    nextState = "goal";
    reply = [
      "ข้อสุดท้าย: เป้าหมายคืออะไรครับ? (ตอบ 1-4)",
      "1. สุขภาพทั่วไป — รักษาน้ำหนัก กินให้พอดี",
      "2. กระชับสัดส่วน/เฟิร์ม — ออกกำลังกายสม่ำเสมอ อยากให้ตัวไม่เหลว",
      "3. สร้างกล้ามเนื้อ — เล่นเวท อยากเพิ่มมวลกล้าม",
      "4. ลดไขมัน/ลีนหุ่น — คุมแคล ลดไขมันโดยไม่ให้กล้ามหาย",
    ].join("\n");
  } else if (state === "goal") {
    if (/^1|สุขภาพ/.test(text)) draft.goal_type = "health";
    else if (/^2|กระชับ|เฟิร์ม|โทน/.test(text)) draft.goal_type = "tone";
    else if (/^3|กล้าม|เวท|เพิ่ม/.test(text)) draft.goal_type = "muscle";
    else if (/^4|ลด|ลีน|ไขมัน/.test(text)) draft.goal_type = "fatloss";
    else return lineReply(env, event.replyToken, "ตอบ 1, 2, 3 หรือ 4 ครับ");
    return finishSetup(env, event, user, draft);
  }

  await env.DB.prepare(
    "UPDATE users SET setup_state = ?, setup_draft = ? WHERE line_user_id = ?"
  ).bind(nextState, JSON.stringify(draft), user.line_user_id).run();
  return lineReply(env, event.replyToken, reply);
}

function calcTargets(d) {
  // Mifflin-St Jeor
  const bmr =
    10 * d.weight_kg + 6.25 * d.height_cm - 5 * d.age + (d.sex === "male" ? 5 : -161);
  const tdee = bmr * d.activity;
  const adjust = GOALS[d.goal_type]?.kcalAdjust ?? 0;
  return { bmr: Math.round(bmr), tdee: Math.round(tdee), target: Math.round(tdee + adjust) };
}

async function finishSetup(env, event, user, draft) {
  const { bmr, tdee, target } = calcTargets(draft);
  const goal = GOALS[draft.goal_type];
  const proteinT = Math.round((draft.weight_kg * goal.proteinPerKg) / 5) * 5;
  await env.DB.prepare(
    `UPDATE users SET sex=?, age=?, height_cm=?, weight_kg=?, activity=?, goal_type=?,
     target_kcal=?, target_protein_g=?, setup_state=NULL, setup_draft=NULL WHERE line_user_id=?`
  ).bind(
    draft.sex, draft.age, draft.height_cm, draft.weight_kg, draft.activity,
    draft.goal_type, target, proteinT, user.line_user_id
  ).run();
  await env.DB.prepare(
    "INSERT OR REPLACE INTO weights (line_user_id, weight_kg, logged_date) VALUES (?, ?, ?)"
  ).bind(user.line_user_id, draft.weight_kg, bkkToday()).run();

  const adjustTh = goal.kcalAdjust ? ` (${goal.kcalAdjust > 0 ? "+" : "−"}${Math.abs(goal.kcalAdjust)} kcal/วัน)` : "";
  return lineReply(env, event.replyToken, [
    `ตั้งเป้าเสร็จแล้วครับ ${user.display_name} ✅`,
    "",
    `BMR: ${fmtNum(bmr)} kcal`,
    `TDEE: ${fmtNum(tdee)} kcal`,
    `เป้าหมาย: ${goal.label}${adjustTh}`,
    "",
    `🎯 กินวันละ ${fmtNum(target)} kcal`,
    `💪 โปรตีนวันละ ${proteinT} g (${goal.proteinPerKg} g/กก.)`,
    "",
    "กินอะไรก็พิมพ์บอกได้เลยครับ 🍚",
  ].join("\n"));
}

async function replyGoal(env, event, user) {
  if (!user.target_kcal) {
    return lineReply(env, event.replyToken, `${user.display_name} ยังไม่ได้ตั้งเป้าครับ พิมพ์ "ตั้งเป้า" ก่อนนะ`);
  }
  const goalTh = GOALS[user.goal_type]?.label || "-";
  const pt = proteinTarget(user);
  return lineReply(env, event.replyToken,
    `เป้าของ ${user.display_name} 🎯\n${fmtNum(user.target_kcal)} kcal/วัน (${goalTh})` +
    (pt ? `\nโปรตีน ${pt} g/วัน` : "") +
    `\nน้ำหนักล่าสุด ${user.weight_kg} กก.`
  );
}

async function setProteinTarget(env, event, user, grams) {
  if (!grams) {
    const pt = proteinTarget(user);
    return lineReply(env, event.replyToken, pt
      ? `เป้าโปรตีนของ ${user.display_name}: ${pt} g/วัน\n(เปลี่ยนได้ด้วย "เป้าโปรตีน 140")`
      : `ยังไม่มีเป้าโปรตีนครับ พิมพ์ "ตั้งเป้า" ก่อน หรือตั้งตรง ๆ ด้วย "เป้าโปรตีน 140"`);
  }
  if (grams < 20 || grams > 400) {
    return lineReply(env, event.replyToken, "ขอเป้าโปรตีน 20-400 กรัมครับ เช่น \"เป้าโปรตีน 140\"");
  }
  await env.DB.prepare("UPDATE users SET target_protein_g = ? WHERE line_user_id = ?")
    .bind(grams, user.line_user_id).run();
  const totals = await getDayTotals(env, user.line_user_id, bkkToday());
  const p = Math.round(totals.protein_g || 0);
  return lineReply(env, event.replyToken,
    `ตั้งเป้าโปรตีนของ ${user.display_name} เป็นวันละ ${grams} g แล้วครับ 💪\nวันนี้ได้แล้ว ${p} g${p < grams ? ` — ขาดอีก ${grams - p} g` : " ครบแล้ว!"}`);
}

// ---------------------------------------------------------------- food logging

// ไม่ใช่คำสั่ง → ลองทางอาหารก่อน แล้วค่อยทางออกกำลังกาย (ถ้าดูเหมือนออกกำลังกาย) แล้วค่อยลองแก้มื้อเก่า
// รวมมาจาก maybeLogFoodFromText เดิม + logWorkoutFromText เดิม ตอนรวมสองโหมดเป็นทางเดียว
async function maybeLogFoodOrWorkout(env, event, user, chatId, text, mentioned = false, dateOverride = null) {
  // มีคำบอกวันย้อนหลังพ่วงมาด้วยแล้ว (เช่น "3 วันที่แล้ว ตีกอล์ฟ 2 ถาด") = ตั้งใจเช็คอินออกกำลังกายแน่ ๆ
  // ข้ามทางอาหารไปเลย กันเปลืองโควตาและกันกรณี Gemini เผลอตีความเป็นอาหารผิด ๆ
  if (!dateOverride && text.length <= 200) {
    const result = await geminiEstimate(env, [{ text: foodPromptForText(text) }]);
    if (result?.__quota) return lineReply(env, event.replyToken, quotaText());
    if (result === null) {
      // ต่อ Gemini ไม่ได้ — บอกตรง ๆ ดีกว่าเงียบ
      return lineReply(env, event.replyToken, "ขอโทษครับ ตอนนี้ต่อระบบประเมินแคลไม่ได้ ลองอีกครั้งนะครับ 🙏");
    }
    if (result.is_food && result.items?.length) {
      return saveMealsAndReply(env, event, user, result, "text");
    }
  }

  // ไม่ใช่อาหารรายการใหม่ แต่ดูเหมือนออกกำลังกาย (มีคำใบ้ + ไม่ยาวเกินไป) → ลองทางนั้นก่อนไปเดาว่าเป็นการแก้มื้อ
  if (text.length <= 120 && looksLikeWorkout(text)) {
    const workout = await geminiWorkout(env, [{ text: workoutTextPrompt(text) }]);
    if (workout?.__quota) return lineReply(env, event.replyToken, quotaText());
    if (workout?.is_workout) {
      const hasAmount = /\d/.test(parseBackdate(text).rest) || workout.duration_min > 0 || workout.kcal > 0;
      if (!hasAmount) {
        const name = await fetchDisplayName(env, event.source);
        return lineReply(env, event.replyToken,
          J.pick(J.NEED_DETAIL)(name, String(workout.activity || "ออกกำลังกาย").slice(0, 30)));
      }
      return saveWorkoutAndReply(env, event, chatId, user.line_user_id, workout, "text", dateOverride);
    }
  }

  // ไม่ใช่ทั้งอาหารและออกกำลังกาย — อาจเป็นรายละเอียดเพิ่มเติมของมื้อที่เพิ่งบันทึกไป
  // (เจอจริง: บันทึก "น้ำข้าวโพด" แล้วพิมพ์ต่อว่า "ไม่ใส่น้ำตาล" — เดิมบอทเงียบใส่)
  return tryCorrectRecentMeal(env, event, user, text, mentioned);
}

// มื้อล่าสุดของคนนี้ ถ้าเพิ่งบันทึกไปไม่นาน — ใช้เป็นเป้าหมายตอนพิมพ์แก้ไขตามมาทีหลัง
// จำกัดเวลาไว้กันพิมพ์อะไรก็ไม่เกี่ยวไปแก้ของเก่าที่ผ่านมานานแล้วโดยไม่ตั้งใจ
// widen = แท็กบอทมาตรง ๆ = ตั้งใจแก้แน่นอน ขยายไปหาได้ถึงมื้อล่าสุดของวันนี้ ไม่ต้องอยู่ในหน้าต่าง 15 นาที
const MEAL_CORRECTION_WINDOW_MIN = 15;
async function recentMealForCorrection(env, userId, widen = false) {
  if (widen) {
    return env.DB.prepare(
      `SELECT id, name, kcal, protein_g, carb_g, fat_g FROM meals
        WHERE line_user_id = ? AND eaten_date = ?
        ORDER BY id DESC LIMIT 1`
    ).bind(userId, bkkToday()).first();
  }
  return env.DB.prepare(
    `SELECT id, name, kcal, protein_g, carb_g, fat_g FROM meals
      WHERE line_user_id = ?
        AND (julianday('now') - julianday(created_at)) * 1440 <= ?
      ORDER BY id DESC LIMIT 1`
  ).bind(userId, MEAL_CORRECTION_WINDOW_MIN).first();
}

// ข้อความที่ Gemini บอกว่าไม่ใช่อาหารรายการใหม่ อาจเป็นการแก้ไขมื้อล่าสุดแทน
// เช่น "ไม่ใส่น้ำตาล" "เอาแค่ครึ่งจาน" "ใส่ไข่ดาวด้วย" — ให้ประเมินรายการนั้นใหม่ทั้งหมด
// mentioned = ถูกแท็กบอทมาตรง ๆ — ต้องตอบเสมอ ไม่เงียบใส่ (ขยายหน้าต่างเวลาด้วย)
async function tryCorrectRecentMeal(env, event, user, text, mentioned = false) {
  if (text.length > 80) { // คำแก้ไขสั้น ๆ พอ ยาวเกินนี้ไม่น่าใช่
    return mentioned
      ? lineReply(env, event.replyToken, 'พิมพ์สั้น ๆ บอกว่าจะแก้อะไรครับ เช่น "ไม่ใส่น้ำตาล" "เอาแค่ครึ่งจาน"')
      : undefined;
  }
  const meal = await recentMealForCorrection(env, user.line_user_id, mentioned);
  if (!meal) {
    return mentioned
      ? lineReply(env, event.replyToken, `วันนี้ ${user.display_name} ยังไม่มีรายการให้แก้เลยครับ`)
      : undefined; // ไม่มีอะไรให้แก้ → เงียบไว้เหมือนเดิม
  }

  const result = await geminiEstimate(env, [{ text: foodCorrectionPrompt(meal, text) }]);
  if (result?.__quota) return lineReply(env, event.replyToken, quotaText());
  if (!result?.is_food || !result.items?.length) {
    return mentioned
      ? lineReply(env, event.replyToken,
          `ไม่แน่ใจว่าจะแก้ "${meal.name}" ยังไงดีครับ 🤔 ลองบอกให้ชัดขึ้น เช่น "ไม่ใส่น้ำตาล" "เอาแค่ครึ่งจาน"`)
      : undefined; // ไม่เกี่ยวกับการแก้ไข → เงียบไว้เหมือนเดิม
  }

  const it = result.items[0];
  const kcal = Math.round(it.kcal || 0);
  await env.DB.prepare(
    `UPDATE meals SET name = ?, kcal = ?, protein_g = ?, carb_g = ?, fat_g = ? WHERE id = ?`
  ).bind(String(it.name).slice(0, 100), kcal, round1(it.protein_g), round1(it.carb_g), round1(it.fat_g), meal.id).run();

  const totals = await getDayTotals(env, user.line_user_id, bkkToday());
  const diff = kcal - Math.round(meal.kcal);
  const diffText = diff === 0 ? "" : ` (${diff > 0 ? "+" : ""}${diff} kcal จากเดิม)`;

  const lines = [
    "แก้ไขให้แล้วครับ ✏️",
    `• ${it.name} ≈ ${fmtNum(kcal)} kcal (P${Math.round(it.protein_g || 0)}/C${Math.round(it.carb_g || 0)}/F${Math.round(it.fat_g || 0)})${diffText}`,
    "",
    statusLine(user, totals),
  ];
  if (result.note) lines.splice(2, 0, `(${result.note})`);
  return lineReply(env, event.replyToken, lines.join("\n"));
}

// รวม handleImageMessage (อาหาร) + handleChallengeImage (ออกกำลังกาย) เดิมเป็นทางเดียว
// ลองทางอาหารก่อน ไม่ใช่ค่อยลองทางออกกำลังกาย — มีแค่ 2 คนใช้งานแล้ว เลยตอบทุกรูปเสมอ
// (ของเดิมโหมดชาเลนจ์เงียบใส่รูปที่ไม่ใช่ เพราะกันกลุ่มใหญ่คุยกันเยอะ ตอนนี้ไม่จำเป็นแล้ว)
async function handleUnifiedImage(event, env, userId, chatId) {
  const user = await getOrCreateUser(env, userId, event.source);
  const { mime, b64 } = await fetchLineImage(env, event.message.id);

  const foodResult = await geminiEstimate(env, [
    { inline_data: { mime_type: mime, data: b64 } },
    { text: foodPromptForImage() },
  ]);
  if (foodResult?.__quota) return lineReply(env, event.replyToken, quotaText());
  if (foodResult?.is_food && foodResult.items?.length) {
    return saveMealsAndReply(env, event, user, foodResult, "image");
  }

  const workout = await geminiWorkout(env, [
    { inline_data: { mime_type: mime, data: b64 } },
    { text: WORKOUT_IMAGE_PROMPT },
  ]);
  if (workout?.__quota) return lineReply(env, event.replyToken, quotaText());
  if (workout?.is_workout) {
    // รูปบรรยากาศ (ยิม รองเท้า เซลฟี่) ไม่นับเป็นหลักฐาน — ต้องมีหน้าจอที่อ่านตัวเลขได้
    const readable = workout.has_screen_data || workout.duration_min > 0 || workout.kcal > 0;
    if (readable) return saveWorkoutAndReply(env, event, chatId, userId, workout, "image");
    const name = await fetchDisplayName(env, event.source);
    const seen = workout.activity ? `\n\n(ผมเห็นว่าเป็นรูปเกี่ยวกับ "${String(workout.activity).slice(0, 30)}" แต่อ่านตัวเลขไม่ออก)` : "";
    return lineReply(env, event.replyToken, J.pick(J.NEED_PROOF)(name) + seen);
  }

  return lineReply(env, event.replyToken,
    `ดูจากรูปแล้วไม่แน่ใจว่าเป็นอาหารหรือการออกกำลังกายครับ 🤔 ${foodResult?.note ? "(" + foodResult.note + ")" : ""}\n` +
    "ลองพิมพ์บอกผมแทนได้นะ");
}

async function saveMealsAndReply(env, event, user, result, source) {
  const today = bkkToday();
  const stmts = result.items.map((it) =>
    env.DB.prepare(
      `INSERT INTO meals (line_user_id, name, kcal, protein_g, carb_g, fat_g, source, eaten_date)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      user.line_user_id, String(it.name).slice(0, 100), Math.round(it.kcal || 0),
      round1(it.protein_g), round1(it.carb_g), round1(it.fat_g), source, today
    )
  );
  await env.DB.batch(stmts);

  const totals = await getDayTotals(env, user.line_user_id, today);
  const itemLines = result.items.map((it) =>
    `• ${it.name} ≈ ${fmtNum(Math.round(it.kcal || 0))} kcal (P${Math.round(it.protein_g || 0)}/C${Math.round(it.carb_g || 0)}/F${Math.round(it.fat_g || 0)})`
  );

  const lines = ["บันทึกแล้ว 🍽️", ...itemLines, "", statusLine(user, totals)];
  if (result.note) lines.splice(1, 0, `(${result.note})`);
  return lineReply(env, event.replyToken, lines.join("\n"));
}

function statusLine(user, totals) {
  const kcalToday = Math.round(totals.kcal || 0);
  if (!user.target_kcal) {
    return `วันนี้ ${user.display_name} กินไป ${fmtNum(kcalToday)} kcal\n(พิมพ์ "ตั้งเป้า" เพื่อให้ผมช่วยดูว่าควรกินวันละเท่าไหร่)`;
  }
  const diff = user.target_kcal - kcalToday;
  const lines = [`วันนี้ ${user.display_name}: ${fmtNum(kcalToday)} / ${fmtNum(user.target_kcal)} kcal`];
  lines.push(diff >= 0 ? `เหลืออีก ${fmtNum(diff)} kcal` : J.pick(J.OVER_TARGET)(fmtNum(-diff)));

  const pt = proteinTarget(user);
  if (pt) {
    const p = Math.round(totals.protein_g || 0);
    lines.push(p >= pt
      ? `โปรตีน ${p}/${pt} g — ${J.pick(J.PROTEIN_DONE)}`
      : `โปรตีน ${p}/${pt} g — ขาดอีก ${pt - p} g`);
  }
  return lines.join("\n");
}

// เป้าโปรตีน/วัน: ใช้ค่าที่ตั้งเอง หรือคำนวณจากน้ำหนัก × อัตราของเป้าหมาย (ดูตาราง GOALS)
function proteinTarget(user) {
  if (user.target_protein_g) return user.target_protein_g;
  if (!user.weight_kg || !user.target_kcal) return null;
  const perKg = GOALS[user.goal_type]?.proteinPerKg ?? 1.4;
  return Math.round((user.weight_kg * perKg) / 5) * 5;
}

// ---------------------------------------------------------------- แนะนำเมนู ("กินอะไรดี")

const SUGGEST_SCHEMA = {
  type: "OBJECT",
  properties: {
    options: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          name: { type: "STRING", description: "ชื่อเมนูภาษาไทย พร้อมปริมาณ เช่น อกไก่ย่าง 150g + ข้าวสวย 1 ทัพพี" },
          kcal: { type: "NUMBER" },
          protein_g: { type: "NUMBER" },
          why: { type: "STRING", description: "เหตุผลสั้น ๆ ไม่เกิน 12 คำ ว่าทำไมเมนูนี้เหมาะกับที่เหลือวันนี้" },
        },
        required: ["name", "kcal", "protein_g"],
      },
    },
    tip: { type: "STRING", description: "คำแนะนำปิดท้ายสั้น ๆ ไม่เกิน 15 คำ (ไม่ใส่ก็ได้)" },
  },
  required: ["options"],
};

// ชั่วโมงเวลาไทย ใช้เดาว่าตอนนี้ควรแนะนำมื้อไหน
function bkkHour() {
  return new Date(Date.now() + 7 * 3600 * 1000).getUTCHours();
}

function mealSlot() {
  const h = bkkHour();
  if (h < 10) return "เช้า";
  if (h < 14) return "กลางวัน";
  if (h < 17) return "ว่าง";
  return "เย็น";
}

const SLOT_LABEL = { "เช้า": "มื้อเช้า", "กลางวัน": "มื้อกลางวัน", "ว่าง": "ของว่างบ่าย", "เย็น": "มื้อเย็น" };

async function replySuggestion(env, event, user, hint) {
  const today = bkkToday();
  const eaten = await getDayTotals(env, user.line_user_id, today);
  const pTarget = proteinTarget(user);
  const kcalLeft = user.target_kcal ? Math.round(user.target_kcal - eaten.kcal) : null;
  const proteinLeft = pTarget ? Math.round(pTarget - eaten.protein_g) : null;
  const slot = mealSlot();

  const mealsToday = (await env.DB.prepare(
    "SELECT name FROM meals WHERE line_user_id = ? AND eaten_date = ? ORDER BY id"
  ).bind(user.line_user_id, today).all()).results.map((m) => m.name);

  const result = await geminiJson(env, [{ text: suggestPrompt({
    name: user.display_name, goal: user.goal_type, slot, hint, mealsToday, kcalLeft, proteinLeft,
  }) }], SUGGEST_SCHEMA);

  // Gemini ใช้ไม่ได้ (โควตาหมด/ต่อไม่ติด) → เลือกจากคลังเมนูเองแทน ยังตอบได้เหมือนเดิม
  const options = result?.options?.length
    ? result.options.slice(0, 3)
    : pickFromPool(slot, kcalLeft, proteinLeft, mealsToday);

  return lineReply(env, event.replyToken, suggestionText({
    name: user.display_name, slot, kcalLeft, proteinLeft, options,
    tip: result?.options?.length ? result.tip : null,
    offline: !result?.options?.length,
  }));
}

function suggestPrompt({ name, goal, slot, hint, mealsToday, kcalLeft, proteinLeft }) {
  const budget = kcalLeft === null
    ? "ยังไม่ได้ตั้งเป้ารายวัน — แนะนำตามหลักโภชนาการทั่วไป เน้นโปรตีนพอเพียง"
    : `เหลือโควตาวันนี้ ${kcalLeft} kcal และโปรตีนอีก ${proteinLeft} กรัม`;
  return [
    `คุณคือผู้ช่วยด้านโภชนาการอาหารไทย ช่วยแนะนำเมนูให้ ${name}`,
    "",
    `ตอนนี้เป็นช่วง${SLOT_LABEL[slot]}`,
    budget,
    goal ? `เป้าหมายของเขาคือ ${GOALS[goal]?.label || goal}` : "",
    mealsToday.length ? `วันนี้กินไปแล้ว: ${mealsToday.join(", ")} — อย่าแนะนำซ้ำของเดิม` : "วันนี้ยังไม่ได้กินอะไรเลย",
    hint ? `เงื่อนไขเพิ่มเติมจากเขา: "${hint}" — ต้องทำตามให้ได้` : "",
    "",
    "เลือกมา 3 เมนู เรียงจากที่เหมาะที่สุด กติกา:",
    kcalLeft !== null && kcalLeft > 0
      ? `- แต่ละเมนูต้องไม่เกิน ${kcalLeft} kcal`
      : "- คุมให้อยู่ในระดับ 300-500 kcal ต่อมื้อ",
    kcalLeft !== null && kcalLeft <= 0
      ? "- เขากินเกินเป้าไปแล้ววันนี้ ให้เลือกของเบา ๆ โปรตีนสูง ไม่เกิน 200 kcal"
      : "",
    proteinLeft !== null && proteinLeft > 0
      ? `- ให้ความสำคัญกับโปรตีนก่อน ยิ่งใกล้ ${proteinLeft} กรัมยิ่งดี`
      : "",
    "- เป็นอาหารไทยที่หาซื้อได้จริงในกรุงเทพ หรือทำเองง่าย ๆ",
    "- ระบุปริมาณให้ชัดเจนเสมอ (กี่จาน กี่ทัพพี กี่กรัม)",
    "- ตัวเลข kcal และโปรตีนต้องอิงตารางอ้างอิงด้านล่าง",
    "",
    "ตัวอย่างเมนูที่ใช้ได้ (หยิบไปใช้ตรง ๆ หรือดัดแปลงก็ได้):",
    SUGGEST_POOL.filter((m) => m.slots.includes(slot))
      .map((m) => `${m.name} = ${m.kcal} kcal, P${m.protein_g}`).join("\n"),
    "",
    NUTRITION_HINTS,
  ].filter(Boolean).join("\n");
}

// เลือกเองจากคลัง ใช้ตอน Gemini ไม่พร้อม — เรียงตามโปรตีนต่อแคลอรี่ (คุ้มที่สุดก่อน)
function pickFromPool(slot, kcalLeft, proteinLeft, mealsToday) {
  const eatenNames = mealsToday.join(" ");
  const cap = kcalLeft === null ? 600 : kcalLeft > 0 ? kcalLeft : 200;
  let pool = SUGGEST_POOL.filter(
    (m) => m.slots.includes(slot) && m.kcal <= cap && !eatenNames.includes(m.name)
  );
  // เหลือโควตาน้อยจนไม่มีอะไรผ่าน → ยอมข้ามเรื่องมื้อ เอาที่เบาที่สุดมาให้
  if (!pool.length) pool = SUGGEST_POOL.filter((m) => m.kcal <= cap);
  if (!pool.length) pool = [...SUGGEST_POOL].sort((a, b) => a.kcal - b.kcal).slice(0, 3);
  return [...pool]
    .sort((a, b) => b.protein_g / b.kcal - a.protein_g / a.kcal)
    .slice(0, 3);
}

function suggestionText({ name, slot, kcalLeft, proteinLeft, options, tip, offline }) {
  const head = [];
  if (kcalLeft === null) {
    head.push(`${name} ยังไม่ได้ตั้งเป้า เลยแนะนำแบบกลาง ๆ ไปก่อนนะครับ 🍽️`);
  } else if (kcalLeft > 0) {
    const p = proteinLeft > 0 ? ` · โปรตีนอีก ${proteinLeft} ก.` : " · โปรตีนครบแล้ว";
    head.push(`${name} เหลือวันนี้ ${kcalLeft} แคล${p} 🍽️`);
  } else {
    head.push(`${name} วันนี้เกินเป้ามา ${Math.abs(kcalLeft)} แคลแล้ว 😅 เอาแบบเบา ๆ นะ`);
  }
  head.push(`${SLOT_LABEL[slot]}ลองพวกนี้ไหม`);

  const lines = options.map((o, i) => {
    const p = o.protein_g ? ` · โปรตีน ${Math.round(o.protein_g)} ก.` : "";
    const why = o.why ? `\n   ${o.why}` : "";
    return `${i + 1}. ${o.name}\n   ${Math.round(o.kcal)} แคล${p}${why}`;
  });

  const foot = [];
  if (tip) foot.push(tip);
  if (offline) foot.push("(ตอนนี้ AI เต็มโควตา เลยเลือกจากคลังเมนูให้ก่อนนะครับ)");
  foot.push("กินอันไหนแล้วพิมพ์บอกได้เลย เดี๋ยวบันทึกให้");

  return [head.join("\n"), "", lines.join("\n\n"), "", foot.join("\n")].join("\n");
}

async function deleteLastMeal(env, event, user) {
  const last = await env.DB.prepare(
    "SELECT id, name, kcal FROM meals WHERE line_user_id = ? AND eaten_date = ? ORDER BY id DESC LIMIT 1"
  ).bind(user.line_user_id, bkkToday()).first();
  if (!last) {
    return lineReply(env, event.replyToken, `วันนี้ ${user.display_name} ยังไม่มีรายการให้ลบครับ`);
  }
  await env.DB.prepare("DELETE FROM meals WHERE id = ?").bind(last.id).run();
  const totals = await getDayTotals(env, user.line_user_id, bkkToday());
  return lineReply(env, event.replyToken,
    `ลบ "${last.name}" (${fmtNum(last.kcal)} kcal) แล้วครับ 🗑️\n${statusLine(user, totals)}`);
}

// "ลบ" แบบไม่ระบุอะไรเพิ่ม หลังรวมโหมด — ลบอันที่บันทึกล่าสุดจริง ๆ ไม่ว่าจะเป็นอาหารหรือออกกำลังกาย
// (ระบุหมายเลข/reply/แท็กชื่อคนอื่น ยังใช้ deleteWorkout เดิมที่เจาะจงได้กว่า)
async function deleteLastEntry(env, event, user, chatId) {
  const today = bkkToday();
  const [lastMeal, lastWorkout] = await Promise.all([
    env.DB.prepare(
      "SELECT id, name, kcal, created_at FROM meals WHERE line_user_id = ? AND eaten_date = ? ORDER BY id DESC LIMIT 1"
    ).bind(user.line_user_id, today).first(),
    env.DB.prepare(
      "SELECT id, activity, created_at FROM workouts WHERE chat_id = ? AND line_user_id = ? AND logged_date = ? ORDER BY id DESC LIMIT 1"
    ).bind(chatId, user.line_user_id, today).first(),
  ]);

  if (!lastMeal && !lastWorkout) {
    return lineReply(env, event.replyToken, `วันนี้ ${user.display_name} ยังไม่มีรายการให้ลบครับ`);
  }
  // มีแค่อย่างเดียวก็ลบอันนั้น มีทั้งคู่ก็ลบอันที่บันทึกล่าสุด (เทียบเวลาที่บันทึกจริง)
  const deleteMeal = !lastWorkout || (lastMeal && lastMeal.created_at >= lastWorkout.created_at);
  if (deleteMeal) {
    await env.DB.prepare("DELETE FROM meals WHERE id = ?").bind(lastMeal.id).run();
    const totals = await getDayTotals(env, user.line_user_id, today);
    return lineReply(env, event.replyToken,
      `ลบ "${lastMeal.name}" (${fmtNum(lastMeal.kcal)} kcal) แล้วครับ 🗑️\n${statusLine(user, totals)}`);
  }
  return removeWorkoutRow(env, event, chatId, lastWorkout);
}

async function clearToday(env, event, user) {
  const today = bkkToday();
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n, COALESCE(SUM(kcal),0) AS kcal FROM meals WHERE line_user_id = ? AND eaten_date = ?"
  ).bind(user.line_user_id, today).first();
  if (!row.n) {
    return lineReply(env, event.replyToken, `วันนี้ ${user.display_name} ยังไม่มีรายการอยู่แล้วครับ เริ่มบันทึกได้เลย`);
  }
  await env.DB.prepare("DELETE FROM meals WHERE line_user_id = ? AND eaten_date = ?")
    .bind(user.line_user_id, today).run();
  return lineReply(env, event.replyToken,
    `ล้างรายการวันนี้ของ ${user.display_name} แล้วครับ 🧹\n(ลบไป ${row.n} รายการ รวม ${fmtNum(row.kcal)} kcal)\nเริ่มนับใหม่ได้เลย`);
}

async function logWeight(env, event, user, weight) {
  if (!weight || weight < 25 || weight > 300) {
    return lineReply(env, event.replyToken, "น้ำหนักดูแปลก ๆ ครับ ลองพิมพ์เช่น \"น้ำหนัก 62.5\"");
  }
  await env.DB.batch([
    env.DB.prepare(
      "INSERT OR REPLACE INTO weights (line_user_id, weight_kg, logged_date) VALUES (?, ?, ?)"
    ).bind(user.line_user_id, weight, bkkToday()),
    env.DB.prepare("UPDATE users SET weight_kg = ? WHERE line_user_id = ?").bind(weight, user.line_user_id),
  ]);

  const prev = await env.DB.prepare(
    "SELECT weight_kg, logged_date FROM weights WHERE line_user_id = ? AND logged_date < ? ORDER BY logged_date DESC LIMIT 1"
  ).bind(user.line_user_id, bkkToday()).first();

  let trend = "";
  if (prev) {
    const d = round1(weight - prev.weight_kg);
    trend = d === 0 ? "\nเท่าเดิมจากครั้งก่อน" : `\n${d > 0 ? "+" : ""}${d} กก. จากครั้งก่อน (${prev.logged_date})`;
  }
  return lineReply(env, event.replyToken, `บันทึกน้ำหนัก ${user.display_name}: ${weight} กก. ⚖️${trend}`);
}

// ---------------------------------------------------------------- summaries

async function foodSummaryText(env, chatId) {
  const users = await usersInChat(env, chatId);
  if (!users.length) return null;

  const today = bkkToday();
  const blocks = [];
  for (const u of users) {
    const meals = (await env.DB.prepare(
      "SELECT name, kcal FROM meals WHERE line_user_id = ? AND eaten_date = ? ORDER BY id"
    ).bind(u.line_user_id, today).all()).results;
    const totals = await getDayTotals(env, u.line_user_id, today);
    const mealLines = meals.length
      ? meals.map((m) => `  • ${m.name} — ${fmtNum(m.kcal)}`).join("\n")
      : "  (ยังไม่มีรายการ)";
    blocks.push(`${statusLine(u, totals)}\nคาร์บ ${Math.round(totals.carb_g)}g / ไขมัน ${Math.round(totals.fat_g)}g\n${mealLines}`);
  }
  return `สรุปวันนี้ 📊 (${today})\n\n${blocks.join("\n\n")}`;
}

// "สรุป"/"วันนี้" หลังรวมโหมด — เดิมคนละความหมายกัน (ยอดอาหาร vs ใครยังไม่ออกกำลังกาย)
// เจ้าของเลือกให้รวมเป็นข้อความเดียว แทนที่จะต้องแยกคำสั่งกันชน
async function replyCombinedSummary(env, event, chatId) {
  const food = await foodSummaryText(env, chatId);
  const { done, missing } = await getTodayStatus(env, chatId);
  const hasWorkoutData = done.length || missing.length;

  if (!food && !hasWorkoutData) {
    return lineReply(env, event.replyToken, "ยังไม่มีใครบันทึกอะไรเลยครับ");
  }
  const parts = [];
  if (food) parts.push(food);
  if (hasWorkoutData) parts.push(todayStatusText(done, missing));
  return lineReply(env, event.replyToken, parts.join("\n\n———\n\n"));
}

async function replyWeekSummary(env, event, chatId) {
  const users = await usersInChat(env, chatId);
  if (!users.length) return lineReply(env, event.replyToken, "ยังไม่มีข้อมูลครับ");

  const days = lastNDates(7);
  const blocks = [];
  for (const u of users) {
    const rows = (await env.DB.prepare(
      `SELECT eaten_date, SUM(kcal) AS kcal, SUM(protein_g) AS protein_g FROM meals
       WHERE line_user_id = ? AND eaten_date >= ? GROUP BY eaten_date`
    ).bind(u.line_user_id, days[0]).all()).results;
    const byDate = Object.fromEntries(rows.map((r) => [r.eaten_date, r]));
    const lines = days.map((d) => {
      const k = byDate[d]?.kcal || 0;
      const mark = !u.target_kcal || !k ? "" : k <= u.target_kcal ? " ✅" : " ⚠️";
      return `  ${thaiDow(d)} ${d.slice(8)}/${d.slice(5, 7)}: ${fmtNum(k)}${mark}`;
    });
    const total = days.reduce((s, d) => s + (byDate[d]?.kcal || 0), 0);
    const totalP = days.reduce((s, d) => s + (byDate[d]?.protein_g || 0), 0);
    const pt = proteinTarget(u);
    blocks.push(
      `${u.display_name}${u.target_kcal ? ` (เป้า ${fmtNum(u.target_kcal)})` : ""}\n${lines.join("\n")}` +
      `\n  เฉลี่ย ${fmtNum(total / 7)} kcal · โปรตีน ${Math.round(totalP / 7)} g/วัน${pt ? ` (เป้า ${pt})` : ""}`
    );
  }
  return lineReply(env, event.replyToken, `7 วันล่าสุด 📅\n\n${blocks.join("\n\n")}\n\nดูกราฟเต็ม ๆ ที่หน้าเว็บได้นะครับ 📈`);
}

// push สรุปแคลอรี่เข้าแชท — ปิดอยู่ (ไม่มี cron 14:00 UTC ใน wrangler.toml)
// เปิดใหม่ได้โดยเพิ่ม "0 14 * * *" กลับเข้า crons
async function pushNightlySummary(env) {
  const targets = (await env.DB.prepare(
    "SELECT id FROM chat_targets WHERE type IN ('group','room') AND COALESCE(mode,'calorie') = 'calorie'"
  ).all()).results;
  if (!targets.length) return;
  const today = bkkToday();

  // สรุปของใครของมันรายห้อง — ห้ามรวมทุกคนในระบบส่งเข้าทุกกลุ่ม
  for (const t of targets) {
    const users = await usersInChat(env, t.id);
    if (!users.length) continue;
    const lines = ["สรุปประจำวัน 🌙 (" + today + ")", ""];
    for (const u of users) {
      const totals = await getDayTotals(env, u.line_user_id, today);
      lines.push(statusLine(u, totals));
      lines.push("");
    }
    lines.push("ยังกินต่อได้อีกนิดหน่อยก่อนนอนนะครับ 😄");
    await linePush(env, t.id, lines.join("\n").trim()).catch((e) => console.error("push fail", e.message));
  }
}

// ---------------------------------------------------------------- Gemini

function quotaText() {
  return [
    "โควตา AI ประเมินแคลของวันนี้หมดแล้วครับ 😅",
    "พรุ่งนี้เริ่มนับใหม่อัตโนมัติ",
    "",
    "ระหว่างนี้ยังใช้คำสั่งอื่นได้ปกติ (สรุป / สัปดาห์ / น้ำหนัก / เป้าหมาย)",
  ].join("\n");
}

function foodPromptForText(text) {
  return `คุณเป็นนักโภชนาการผู้เชี่ยวชาญอาหารไทย ผู้ใช้พิมพ์ข้อความในแชท: "${text}"

ถ้าข้อความนี้เป็นการบอกว่ากิน/ดื่มอะไร ให้ประเมินแคลอรี่และสารอาหาร (protein_g, carb_g, fat_g) ของทุกรายการ โดยใช้ขนาดเสิร์ฟไทยทั่วไปถ้าไม่ระบุปริมาณ ถ้าระบุจำนวน (เช่น 2 จาน, 2 ฟอง) ให้คูณตามจำนวน
${NUTRITION_HINTS}
ถ้าเป็นแค่บทสนทนาทั่วไป คำถาม หรือไม่เกี่ยวกับการกินอาหาร ให้ is_food = false`;
}

function foodCorrectionPrompt(meal, text) {
  return `คุณเป็นนักโภชนาการผู้เชี่ยวชาญอาหารไทย ก่อนหน้านี้ผู้ใช้บันทึกไว้ว่ากิน "${meal.name}" ประมาณ ${Math.round(meal.kcal)} kcal (P${Math.round(meal.protein_g || 0)}/C${Math.round(meal.carb_g || 0)}/F${Math.round(meal.fat_g || 0)})

ตอนนี้ผู้ใช้พิมพ์เพิ่มเติมมาว่า: "${text}"

ถ้าข้อความนี้เป็นการแก้ไขหรือให้รายละเอียดเพิ่มเติมเกี่ยวกับรายการที่เพิ่งบันทึกไปนั้น (เช่น ไม่ใส่น้ำตาล, ไม่ใส่ผงชูรส, เอาแค่ครึ่งจาน, ใส่ไข่ดาวเพิ่ม) ให้ประเมินแคลอรี่และสารอาหารของรายการนั้นใหม่ทั้งหมด (ไม่ใช่บวกลบเอง) แล้วคืนเป็นรายการเดียวใน items โดยปรับชื่อให้ตรงกับของจริงด้วย
${NUTRITION_HINTS}
ถ้าข้อความนี้ไม่ได้เกี่ยวกับการแก้ไขรายการที่เพิ่งบันทึกไป (เช่นเป็นเรื่องอื่น หรือเป็นการบอกอาหารรายการใหม่ต่างหาก) ให้ is_food = false`;
}

function foodPromptForImage() {
  return `คุณเป็นนักโภชนาการผู้เชี่ยวชาญอาหารไทย ดูรูปนี้แล้วประเมินว่าเป็นอาหาร/เครื่องดื่มอะไร ปริมาณเท่าไหร่ และประเมินแคลอรี่กับสารอาหาร (protein_g, carb_g, fat_g) ของแต่ละรายการที่เห็น
${NUTRITION_HINTS}
ถ้าไม่แน่ใจชนิดอาหาร ให้เดาที่ใกล้เคียงที่สุดและบอกไว้ใน note ถ้ารูปไม่ใช่อาหารเลย ให้ is_food = false`;
}

// กันตัวเลขเพี้ยน: ถ้า kcal ขัดกับสูตร 4-4-9 เกิน 35% ให้เชื่อฝั่ง macro แทน
function reconcileItem(it) {
  const p = +it.protein_g || 0, c = +it.carb_g || 0, f = +it.fat_g || 0;
  const macroKcal = 4 * p + 4 * c + 9 * f;
  if (macroKcal > 40 && it.kcal > 0) {
    const ratio = it.kcal / macroKcal;
    if (ratio > 1.35 || ratio < 0.65) it.kcal = Math.round(macroKcal);
  }
  return it;
}

const FOOD_SCHEMA = {
  type: "OBJECT",
  properties: {
    is_food: { type: "BOOLEAN" },
    items: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          name: { type: "STRING", description: "ชื่ออาหารภาษาไทย รวมปริมาณ เช่น ข้าวมันไก่ 1 จาน" },
          kcal: { type: "NUMBER" },
          protein_g: { type: "NUMBER" },
          carb_g: { type: "NUMBER" },
          fat_g: { type: "NUMBER" },
        },
        required: ["name", "kcal"],
      },
    },
    note: { type: "STRING", description: "หมายเหตุสั้น ๆ ถ้ามีความไม่แน่นอน" },
  },
  required: ["is_food"],
};

// คืนค่า: ผลลัพธ์ | { __quota: true } เมื่อโควตาหมดทุกรุ่น | null เมื่อพังด้วยเหตุอื่น
async function geminiEstimate(env, parts) {
  return geminiJson(env, parts, FOOD_SCHEMA);
}

async function geminiJson(env, parts, schema) {
  const apiKey = sec(env, "GEMINI_API_KEY");
  if (!apiKey) {
    console.error("GEMINI_API_KEY not set");
    return null;
  }
  // free tier จำกัดโควตาต่อรุ่นต่อวัน — รุ่นหลักเต็มก็สลับไปรุ่นสำรองอัตโนมัติ
  const models = [
    sec(env, "GEMINI_MODEL") || "gemini-3.5-flash-lite",
    sec(env, "GEMINI_FALLBACK_MODEL") || "gemini-2.5-flash",
  ];
  let quotaHit = false;

  for (const model of models) {
    await countUsage(env, "gemini", model);
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: {
            response_mime_type: "application/json",
            response_schema: schema,
            temperature: 0.2,
          },
        }),
      }
    );

    if (res.ok) {
      const data = await res.json();
      const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!text) {
        console.error("gemini empty candidate", model, JSON.stringify(data).slice(0, 300));
        continue;
      }
      try {
        const result = JSON.parse(text);
        if (schema === FOOD_SCHEMA && Array.isArray(result.items)) {
          result.items = result.items.map(reconcileItem);
        }
        return result;
      } catch {
        console.error("gemini bad json", model, text.slice(0, 200));
        continue;
      }
    }

    console.error("gemini error", model, res.status, (await res.text()).slice(0, 300));
    if (res.status === 429) { quotaHit = true; continue; }  // โควตาเต็ม → ลองรุ่นถัดไป
    if (res.status >= 500) continue;                        // ฝั่ง Google ล่ม → ลองรุ่นถัดไป
    break;                                                  // 400/403 = ตั้งค่าผิด ลองรุ่นอื่นก็ไม่ช่วย
  }
  return quotaHit ? { __quota: true } : null;
}

// ---------------------------------------------------------------- LINE helpers

async function lineReply(env, replyToken, text, mention) {
  const message = { type: "text", text: text.slice(0, 4900) };
  if (mention?.mentionees?.length) message.mention = mention;
  const res = await fetch(`${LINE_API}/message/reply`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${sec(env, "LINE_CHANNEL_ACCESS_TOKEN")}`,
    },
    body: JSON.stringify({ replyToken, messages: [message] }),
  });
  if (!res.ok) {
    console.error("reply fail", res.status, await res.text());
    return null;
  }
  return res.json().catch(() => null); // { sentMessages: [{ id, quoteToken }] }
}

async function linePush(env, to, text, mention) {
  await countUsage(env, "push", "line");
  const message = { type: "text", text: text.slice(0, 4900) };
  if (mention?.mentionees?.length) message.mention = mention;
  const res = await fetch(`${LINE_API}/message/push`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${sec(env, "LINE_CHANNEL_ACCESS_TOKEN")}`,
    },
    body: JSON.stringify({ to, messages: [message] }),
  });
  if (!res.ok) throw new Error(`push ${res.status}: ${await res.text()}`);
}

let BOT_USER_ID = null;
async function getBotUserId(env) {
  if (BOT_USER_ID) return BOT_USER_ID;
  try {
    const res = await fetch(`${LINE_API}/info`, {
      headers: { Authorization: `Bearer ${sec(env, "LINE_CHANNEL_ACCESS_TOKEN")}` },
    });
    if (res.ok) BOT_USER_ID = (await res.json()).userId || null;
  } catch (e) {
    console.error("bot info failed", e.message);
  }
  return BOT_USER_ID;
}

// fallback = ค่าที่คืนเมื่อถามไม่สำเร็จ · ส่ง null มาถ้าอยากให้ผู้เรียกลองใหม่ทีหลัง
// (อย่าเก็บ "เพื่อนใหม่" ลงฐานข้อมูล ไม่งั้นชื่อจริงจะไม่มีวันถูกเติม)
async function fetchDisplayName(env, source, fallback = "เพื่อนใหม่") {
  const userId = source.userId;
  let url = `${LINE_API}/profile/${userId}`;
  if (source.type === "group") url = `${LINE_API}/group/${source.groupId}/member/${userId}`;
  if (source.type === "room") url = `${LINE_API}/room/${source.roomId}/member/${userId}`;
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${sec(env, "LINE_CHANNEL_ACCESS_TOKEN")}` },
    });
    if (res.ok) return (await res.json()).displayName;
  } catch {}
  return fallback;
}

// ---------------------------------------------------------------- data helpers

async function getOrCreateUser(env, userId, source) {
  let user = await env.DB.prepare("SELECT * FROM users WHERE line_user_id = ?").bind(userId).first();
  if (!user) {
    const name = await fetchDisplayName(env, source);
    await env.DB.prepare(
      "INSERT INTO users (line_user_id, display_name) VALUES (?, ?)"
    ).bind(userId, name).run();
    user = await env.DB.prepare("SELECT * FROM users WHERE line_user_id = ?").bind(userId).first();
  }
  return user;
}

// รายชื่อผู้ใช้ทั้งระบบ — ใช้เฉพาะหน้า dashboard ของเจ้าของเท่านั้น
// **ห้ามเอาไปใช้ตอบในแชท** ตาราง users ไม่ได้ผูกกับห้อง ทุกกลุ่มจะเห็นข้อมูลกันหมด
async function getAllUsers(env) {
  return (await env.DB.prepare("SELECT * FROM users ORDER BY created_at").all()).results;
}

// จำว่าใครเคยคุยในห้องไหน — โหมดแคลอรี่ไม่มีการ "สมัคร" แบบชาเลนจ์
// จึงไม่มีทางรู้ว่าใครอยู่กลุ่มไหนถ้าไม่เก็บเอง (เจอจริง 25 ส.ค.: กลุ่มครอบครัวเห็นการนอนของแฟน)
let chatPeopleReady = false;
async function ensureChatPeople(env) {
  if (chatPeopleReady) return;
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS chat_people (
       chat_id TEXT NOT NULL, line_user_id TEXT NOT NULL, display_name TEXT,
       first_seen TEXT DEFAULT (datetime('now')), last_seen TEXT,
       PRIMARY KEY (chat_id, line_user_id))`
  ).run();
  // ตารางรุ่นแรกไม่มีคอลัมน์ชื่อ — เติมให้ ถ้ามีแล้วจะ throw แล้วข้ามไป
  try { await env.DB.prepare(`ALTER TABLE chat_people ADD COLUMN display_name TEXT`).run(); } catch {}
  chatPeopleReady = true;
}

// แค่จำไว้ใช้กรองสิทธิ์ตอนตอบทีหลัง — พังแล้วต้องไม่ทำให้ตอบข้อความปัจจุบันไม่ได้
// (เจอจริง 1 ก.ย.: จุดเล็ก ๆ ตรงนี้พังแล้วบอทตอบ "มีปัญหาชั่วคราว" ทุกข้อความทั้งรูปทั้งตัวหนังสือ
//  ทั้งที่ไม่เกี่ยวกับเรื่องที่คุยเลย เพราะมันรันก่อนถึงจุดแยกโหมด/แยกฟีเจอร์เสมอ)
async function rememberPerson(env, chatId, userId, source) {
  try {
    await ensureChatPeople(env);
    const seen = await env.DB.prepare(
      `SELECT display_name FROM chat_people WHERE chat_id = ? AND line_user_id = ?`
    ).bind(chatId, userId).first();

    if (seen?.display_name) {
      return await env.DB.prepare(
        `UPDATE chat_people SET last_seen = datetime('now') WHERE chat_id = ? AND line_user_id = ?`
      ).bind(chatId, userId).run();
    }

    // ยังไม่รู้ชื่อ — ถาม LINE ครั้งเดียวตอนเห็นคนนี้ครั้งแรกในห้อง (ไม่กินโควตา push)
    const name = source ? await fetchDisplayName(env, source, null) : null;
    await env.DB.prepare(
      `INSERT INTO chat_people (chat_id, line_user_id, display_name, last_seen)
       VALUES (?, ?, ?, datetime('now'))
       ON CONFLICT(chat_id, line_user_id) DO UPDATE SET last_seen = datetime('now'),
         display_name = COALESCE(excluded.display_name, chat_people.display_name)`
    ).bind(chatId, userId, name).run();
  } catch (e) {
    console.error("rememberPerson failed", e.message);
    await logError(env, "rememberPerson", e, { chatId, userId });
  }
}

// เฉพาะคนที่เคยคุยในห้องนี้ ใช้ตอบทุกอย่างที่ส่งกลับเข้าแชท
async function usersInChat(env, chatId) {
  await ensureChatPeople(env);
  return (await env.DB.prepare(
    `SELECT u.* FROM users u
       JOIN chat_people p ON p.line_user_id = u.line_user_id
      WHERE p.chat_id = ? ORDER BY u.created_at`
  ).bind(chatId).all()).results;
}

// ทุกคนที่เคยคุยในห้องนี้ ไม่ว่าจะเคยตั้งเป้าไว้หรือยัง
// ใช้กับเรื่องที่ไม่ได้ผูกกับเป้าแคลอรี่ เช่น สรุปการนอน — usersInChat ใช้ไม่ได้
// เพราะมัน JOIN users ทิ้งคนที่ไม่เคยพิมพ์ "ตั้งเป้า" ออกหมด
// (เจอจริง 25 ส.ค.: แม่เชื่อมนาฬิกาแต่ไม่เคยตั้งเป้า เลยหายไปจากสรุปการนอน)
async function chatMembers(env, chatId) {
  await ensureChatPeople(env);
  return (await env.DB.prepare(
    `SELECT p.line_user_id,
            COALESCE(u.display_name, p.display_name, 'สมาชิก') AS display_name
       FROM chat_people p
       LEFT JOIN users u ON u.line_user_id = p.line_user_id
      WHERE p.chat_id = ? ORDER BY p.first_seen`
  ).bind(chatId).all()).results;
}

// จำข้อความที่ยังไม่รู้จะทำอะไรกับมันไว้ชั่วคราว (ไม่กี่นาที ไม่กี่บรรทัดล่าสุดต่อคนต่อห้อง)
// เผื่อคนเล่ารายละเอียดแยกเป็นหลายข้อความ แล้วมาแท็กบอทปิดท้ายทีเดียว
// (เจอจริง 27 ส.ค.: "Golf" + "Driving range 2 hr" + "@Yes Cal" คนละข้อความ
//  บอทเห็นแค่ข้อความที่แท็กมา ซึ่งว่างเปล่า เลยตอบว่าไม่เข้าใจ)
let chatScratchReady = false;
async function ensureChatScratch(env) {
  if (chatScratchReady) return;
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS chat_scratch (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       chat_id TEXT NOT NULL, line_user_id TEXT NOT NULL, text TEXT NOT NULL,
       created_at TEXT DEFAULT (datetime('now')))`
  ).run();
  chatScratchReady = true;
}

const SCRATCH_WINDOW_MIN = 10;
const SCRATCH_KEEP = 5;

// บริบทเสริมเท่านั้น — พังแล้วต้องไม่ทำให้เช็คอิน/ตอบข้อความปัจจุบันพังตามไปด้วย
async function rememberScratch(env, chatId, userId, text) {
  const t = String(text || "").trim();
  if (!t || t.length > 200) return; // ยาวเกินไม่ใช่ข้อความสั้น ๆ เล่ารายละเอียดทีละท่อนแบบที่ฟีเจอร์นี้เล็ง
  try {
    await ensureChatScratch(env);
    await env.DB.prepare(
      `INSERT INTO chat_scratch (chat_id, line_user_id, text) VALUES (?, ?, ?)`
    ).bind(chatId, userId, t).run();
    // เก็บสั้น ๆ พอ — ไม่ใช่ที่เก็บประวัติแชท ล้างของเก่า/เกินโควตาทุกครั้งที่มีของใหม่เข้า
    await env.DB.prepare(
      `DELETE FROM chat_scratch WHERE chat_id = ? AND line_user_id = ?
         AND (julianday('now') - julianday(created_at)) * 1440 > ?`
    ).bind(chatId, userId, SCRATCH_WINDOW_MIN).run();
    await env.DB.prepare(
      `DELETE FROM chat_scratch WHERE chat_id = ? AND line_user_id = ?
         AND id NOT IN (SELECT id FROM chat_scratch WHERE chat_id = ? AND line_user_id = ?
                          ORDER BY id DESC LIMIT ?)`
    ).bind(chatId, userId, chatId, userId, SCRATCH_KEEP).run();
  } catch (e) {
    console.error("rememberScratch failed", e.message);
    await logError(env, "rememberScratch", e, { chatId, userId });
  }
}

async function recentScratch(env, chatId, userId) {
  await ensureChatScratch(env);
  const rows = (await env.DB.prepare(
    `SELECT text FROM chat_scratch WHERE chat_id = ? AND line_user_id = ?
       AND (julianday('now') - julianday(created_at)) * 1440 <= ?
      ORDER BY id`
  ).bind(chatId, userId, SCRATCH_WINDOW_MIN).all()).results;
  return rows.map((r) => r.text);
}

// เคลียร์ทิ้งทันทีที่เอาไปใช้บันทึกสำเร็จแล้ว กันเอาบริบทเก่ามาปนกับรอบถัดไป
async function clearScratch(env, chatId, userId) {
  try {
    await ensureChatScratch(env);
    await env.DB.prepare(`DELETE FROM chat_scratch WHERE chat_id = ? AND line_user_id = ?`)
      .bind(chatId, userId).run();
  } catch (e) {
    console.error("clearScratch failed", e.message);
    await logError(env, "clearScratch", e, { chatId, userId });
  }
}

async function getDayTotals(env, userId, date) {
  const row = await env.DB.prepare(
    `SELECT COALESCE(SUM(kcal),0) AS kcal, COALESCE(SUM(protein_g),0) AS protein_g,
            COALESCE(SUM(carb_g),0) AS carb_g, COALESCE(SUM(fat_g),0) AS fat_g
     FROM meals WHERE line_user_id = ? AND eaten_date = ?`
  ).bind(userId, date).first();
  return row;
}

// ---------------------------------------------------------------- เช็คอินอัตโนมัติจากนาฬิกา

// ดึงการออกกำลังกายของทุกคนที่เชื่อมนาฬิกาไว้ แล้วเช็คอินให้ในกลุ่มชาเลนจ์ที่เขาเป็นสมาชิก
//
// ตั้งใจไม่ push บอกในกลุ่ม — โควตา push ของ LINE มีจำกัด และเจ้าของกำหนดไว้ว่า
// push มีได้ตัวเดียวคือการทวงตอน 22:00 · รายการที่เช็คอินให้จะไปโผล่ในข้อความทวง
// ในคำสั่ง "วันนี้" และในหน้าสถิติของกลุ่มเอง
//
// กันบันทึกซ้ำด้วยการเก็บ id ของผู้ให้บริการไว้ในคอลัมน์ message_id (มี index อยู่แล้ว)
// รูปแบบ "whoop:<uuid>" — ไม่ชนกับ message id ของ LINE และไม่ต้องเพิ่มคอลัมน์ใหม่
// lineUserId ระบุ = ซิงก์เฉพาะคนนั้น (ใช้ตอนพิมพ์ "ซิงก์" เอง) · ไม่ระบุ = ทุกคน (ใช้เฉพาะ cron)
// เดิมพิมพ์ "ซิงก์" คนเดียวไปกวาดซิงก์ให้ทุกคนในระบบทั้งหมดเหมือน cron ทุกครั้ง
// ยิ่งมีคนเชื่อมนาฬิกาเยอะขึ้นยิ่งช้าและยิง D1/API ของผู้ให้บริการเปลืองขึ้นเรื่อย ๆ โดยไม่จำเป็น
async function syncWearableCheckins(env, { lineUserId } = {}) {
  await W.ensureWearableTables(env);
  const links = (await (lineUserId
    ? env.DB.prepare(`SELECT line_user_id, provider FROM device_links WHERE line_user_id = ?`).bind(lineUserId)
    : env.DB.prepare(`SELECT line_user_id, provider FROM device_links`)
  ).all().catch(() => ({ results: [] }))).results;

  let added = 0;
  for (const link of links) {
    // เฉพาะห้องที่เจ้าตัวเปิดแชร์นาฬิกาไว้ "และ" เป็นสมาชิกชาเลนจ์อยู่ — เลิกแชร์แล้วต้องหยุดเช็คอินให้ด้วย
    // เดิมกรองด้วย chat_targets.mode = 'challenge' เพิ่ม แต่หลังรวมสองโหมดเป็นทางเดียวแล้ว
    // ห้องไหนก็ซิงก์ได้ ไม่ต้องสนใจคอลัมน์ mode อีกต่อไป (ยังเหลือไว้ในสคีมาเฉย ๆ ไม่ได้ใช้แยกพฤติกรรมแล้ว)
    const chats = (await env.DB.prepare(
      `SELECT m.chat_id FROM challenge_members m
         JOIN device_shares s ON s.chat_id = m.chat_id AND s.line_user_id = m.line_user_id
        WHERE m.line_user_id = ? AND m.active = 1`
    ).bind(link.line_user_id).all()).results;
    if (!chats.length) continue;

    const workouts = await W.recentWorkouts(env, link.line_user_id, link.provider);
    // ย้อนหลัง 2 วันพอ เผื่อข้อมูลมาช้าหรือ cron พลาดไปรอบหนึ่ง
    const from = bkkDateOffset(-1);
    for (const w of workouts) {
      if (w.date < from) continue;
      if (!W.countsAsCheckin(w).ok) continue;
      const key = `${link.provider}:${w.external_id}`;
      // ติดสัญลักษณ์นาฬิกาให้ชัดเจนตรงชื่อกิจกรรม — sync ไม่ push แจ้งในกลุ่ม (ตั้งใจ กันเปลืองโควตา)
      // รายการจะ "โผล่" มาเฉยๆ ในวันนี้/อันดับ ไม่มีใครบอกที่มา คนในกลุ่มงงว่าไปเช็คอินจากไหน
      // ให้อย่างน้อยตรงชื่อกิจกรรม (เมื่อวานออกอะไร / ลบ / หน้าเว็บ) บอกว่ามาจากนาฬิกาเอง
      const activityLabel = `⌚ ${w.activity}`;
      for (const { chat_id } of chats) {
        const dup = await env.DB.prepare(
          `SELECT id FROM workouts WHERE chat_id = ? AND (device_id = ? OR message_id = ?)`
        ).bind(chat_id, key, key).first();
        if (dup) continue;

        // ส่งรูปเองแล้วนาฬิกาซิงก์รอบเดียวกันมาทีหลัง = การออกกำลังกายครั้งเดียว
        // ทับของเดิมด้วยตัวเลขจากนาฬิกา (แม่นกว่า) แทนที่จะเพิ่มแถวใหม่ให้ซ้ำ
        //
        // ต้องตรงทั้งระยะเวลา (ห่างไม่เกิน 5 นาที) และชนิดกิจกรรม
        // ดูแค่ระยะเวลาอย่างเดียวไม่พอ — ว่ายน้ำ 45 นาทีกับเวท 41 นาทีในวันเดียวกัน
        // เป็นคนละรอบ แต่จะถูกรวมเป็นรอบเดียว
        const same = w.duration_min ? await env.DB.prepare(
          `SELECT id FROM workouts
            WHERE chat_id = ? AND line_user_id = ? AND logged_date = ?
              AND device_id IS NULL AND duration_min IS NOT NULL
              AND ABS(duration_min - ?) <= 5
              AND (activity = ? OR instr(activity, ?) > 0 OR instr(?, activity) > 0)
            ORDER BY id LIMIT 1`
        ).bind(chat_id, link.line_user_id, w.date, w.duration_min,
               w.activity, w.activity, w.activity).first() : null;

        if (same) {
          // คง message_id เดิมไว้ เพื่อให้ reply ที่รูปนั้นแล้วสั่งย้ายวันยังทำงานได้
          await env.DB.prepare(
            `UPDATE workouts SET activity = ?, duration_min = ?, kcal = COALESCE(?, kcal), device_id = ?
              WHERE id = ?`
          ).bind(activityLabel, w.duration_min, w.kcal || null, key, same.id).run();
          continue;
        }

        await env.DB.prepare(
          `INSERT INTO workouts (chat_id, line_user_id, activity, duration_min, kcal, source, message_id, device_id, logged_date)
           VALUES (?, ?, ?, ?, ?, 'device', ?, ?, ?)`
        ).bind(chat_id, link.line_user_id, activityLabel, w.duration_min || null, w.kcal || null, key, key, w.date).run();
        added++;
      }
    }
  }
  console.log(`ซิงก์นาฬิกา: เช็คอินให้ ${added} รายการ`);
  return added;
}

// สั่งซิงก์เองได้ ไม่ต้องรอ cron — ไว้ทดสอบและไว้ใช้ตอนเพิ่งออกกำลังกายเสร็จ
// รายการที่ซิงก์ได้จะไปลงทุกห้องที่คนคนนั้นเป็นสมาชิกชาเลนจ์ + เปิดแชร์นาฬิกาไว้ (ดู syncWearableCheckins)
// เฉพาะของคนที่พิมพ์เท่านั้น (ไม่ใช่กวาดซิงก์ทุกคนแบบ cron) + กันกดรัว ๆ ด้วยคูลดาวน์สั้น ๆ
const SYNC_COOLDOWN_SEC = 30;
async function replySync(env, event, chatId, userId) {
  await W.ensureWearableTables(env);
  const cooldownKey = `sync_last:${userId}`;
  const last = await env.DB.prepare(`SELECT value FROM app_meta WHERE key = ?`).bind(cooldownKey).first();
  const secsAgo = last?.value ? (Date.now() - Number(last.value)) / 1000 : Infinity;
  if (secsAgo < SYNC_COOLDOWN_SEC) {
    return lineReply(env, event.replyToken,
      `เพิ่งซิงก์ไปเมื่อกี้ครับ รออีก ${Math.ceil(SYNC_COOLDOWN_SEC - secsAgo)} วินาทีแล้วลองใหม่นะ ⌚`);
  }
  await env.DB.prepare(
    `INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
  ).bind(cooldownKey, String(Date.now())).run();

  const added = await syncWearableCheckins(env, { lineUserId: userId });
  if (!added) {
    return lineReply(env, event.replyToken,
      "ซิงก์แล้วครับ ยังไม่มีรายการใหม่จากนาฬิกา ⌚\n(ลองซิงก์แอปนาฬิกาในมือถือก่อน แล้วสั่งใหม่อีกที)");
  }
  // รวมสองโหมดเป็นทางเดียวแล้ว ห้องไหนที่เป็นสมาชิกชาเลนจ์อยู่ก็ดูผลได้ด้วย "วันนี้"/"สรุป"
  return lineReply(env, event.replyToken,
    `ซิงก์จากนาฬิกาแล้ว เช็คอินเพิ่มให้ ${added} รายการ ⌚\nพิมพ์ "วันนี้" หรือ "สรุป" เพื่อดูผล`);
}

// ---------------------------------------------------------------- OAuth เชื่อมนาฬิกา

async function handleOAuth(url, env, provider, step) {
  const problem = W.configProblem(env, provider);
  if (problem || !W.providerReady(env, provider)) {
    return oauthPage(`ตั้งค่า ${W.PROVIDERS[provider].label} ยังไม่ถูกต้อง`,
      problem || `ผู้ดูแลยังไม่ได้ตั้ง client id/secret ของ ${W.PROVIDERS[provider].label} หรือ TOKEN_KEY บน Worker`,
      false);
  }

  if (step === "start") {
    // ต้องมาจากลิงก์ที่บอทออกให้เท่านั้น จะได้รู้ว่ากำลังเชื่อมให้ใครใน LINE
    const link = await W.readLinkToken(env, url.searchParams.get("t"));
    if (!link) {
      return oauthPage("ลิงก์หมดอายุ",
        'ลิงก์ผูกบัญชีใช้ได้ 15 นาที พิมพ์ "เชื่อมนาฬิกา" ในแชทอีกครั้งเพื่อขอลิงก์ใหม่', false);
    }
    const state = await W.createState(env, provider, link.line_user_id, link.chat_id,
      url.searchParams.get("t"));
    return Response.redirect(W.buildAuthUrl(env, provider, url.origin, state), 302);
  }

  // ---- callback ----
  const err = url.searchParams.get("error");
  if (err) {
    return oauthPage("ยังไม่ได้เชื่อม",
      err === "access_denied" ? "คุณกดปฏิเสธการให้สิทธิ์ ไม่มีอะไรถูกบันทึกไว้" : `ผู้ให้บริการแจ้งว่า: ${err}`, false);
  }

  const claim = await W.consumeState(env, url.searchParams.get("state"));
  if (!claim || claim.provider !== provider) {
    return oauthPage("ลิงก์ไม่ถูกต้อง",
      'ตรวจสอบความปลอดภัยไม่ผ่าน (state หมดอายุหรือถูกใช้ไปแล้ว) พิมพ์ "เชื่อมนาฬิกา" ใหม่อีกครั้ง', false);
  }

  const code = url.searchParams.get("code");
  if (!code) return oauthPage("ข้อมูลไม่ครบ", "ไม่ได้รับ authorization code กลับมา", false);

  try {
    const tokens = await W.exchangeCode(env, provider, url.origin, code);
    const check = await W.verifyConnection(env, provider, tokens.access_token);
    await W.saveTokens(env, claim.line_user_id, provider, tokens, {
      providerUserId: check.providerUserId,
      displayName: check.displayName,
    });
    // แชร์ให้เฉพาะห้องที่ขอลิงก์มา · ห้องอื่นต้องพิมพ์ "เชื่อมนาฬิกา" ในห้องนั้นเอง
    await W.shareWithChat(env, claim.chat_id, claim.line_user_id);
    await W.consumeLinkToken(env, claim.link_token || "");

    const label = W.PROVIDERS[provider].label;
    const warn = tokens.refresh_token
      ? ""
      : " (ไม่ได้รับ refresh token — อาจต้องเชื่อมใหม่เมื่อหมดอายุ)";
    return oauthPage(`เชื่อม ${label} สำเร็จ`,
      `กลับไปที่แชท LINE ได้เลยครับ พิมพ์ "นาฬิกา" เพื่อดูสถานะการเชื่อมต่อ${warn}`, true);
  } catch (e) {
    console.error("oauth callback", provider, e.message);
    return oauthPage("เชื่อมไม่สำเร็จ", `แลกโทเคนไม่ผ่าน: ${e.message}`, false);
  }
}

function oauthPage(title, detail, ok) {
  const body = `<!DOCTYPE html><html lang="th"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Yes Cal — ${esc(title)}</title><link rel="stylesheet" href="/site.css"></head>
<body><div class="topbar"><a class="brand" href="/">Yes Cal 💪</a></div>
<h1>${ok ? "✅" : "⚠️"} ${esc(title)}</h1>
<p>${esc(detail)}</p>
<p class="meta"><a href="/">กลับหน้าแรก</a></p>
</body></html>`;
  return new Response(body, {
    status: ok ? 200 : 400,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

const trimmedLength = (env, name) => (env[name] || "").trim().length;

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

// ---- คำสั่งในแชท ----

async function replyConnectLink(env, event, userId, chatId) {
  const ready = ["whoop", "google"].filter((p) => W.providerReady(env, p));
  if (!ready.length) {
    return lineReply(env, event.replyToken,
      "ยังเปิดใช้ไม่ได้ครับ ผู้ดูแลยังไม่ได้ตั้งค่าการเชื่อมนาฬิกาบนเซิร์ฟเวอร์");
  }

  // เชื่อมไว้แล้วแต่ยังไม่ได้เปิดให้ห้องนี้เห็น — เปิดให้เลย ไม่ต้องไปขอสิทธิ์ใหม่ทั้งรอบ
  const links = await W.listConnections(env, userId);
  if (links.length && !(await W.isSharedWith(env, chatId, userId))) {
    await W.shareWithChat(env, chatId, userId);
    return lineReply(env, event.replyToken, [
      `เปิดแชร์ ${links.map((l) => W.PROVIDERS[l.provider]?.label || l.provider).join(" + ")} ให้ห้องนี้แล้วครับ 🩶`,
      'พิมพ์ "นอน" ดูสรุปได้เลย · เลิกแชร์เฉพาะห้องนี้พิมพ์ "ตัดการเชื่อมต่อ"',
    ].join("\n"));
  }

  const token = await W.createLinkToken(env, userId, chatId);
  return lineReply(env, event.replyToken, [
    "เชื่อมนาฬิกาเข้ากับ Yes Cal 🩶",
    `${PUBLIC_ORIGIN}/connect?t=${token}`,
    "",
    `เปิดลิงก์แล้วเลือกยี่ห้อได้เลย (${ready.map((p) => W.PROVIDERS[p].label).join(" หรือ ")})`,
    "ลิงก์นี้ใช้ได้ 15 นาที และผูกกับชื่อคุณคนเดียว อย่าส่งต่อให้ใคร",
  ].join("\n"));
}

async function replyDeviceStatus(env, event, userId, chatId) {
  const links = await W.listConnections(env, userId);
  if (!links.length) {
    return lineReply(env, event.replyToken,
      'ยังไม่ได้เชื่อมนาฬิกาไว้ครับ\nพิมพ์ "เชื่อมนาฬิกา" เพื่อเริ่ม');
  }
  const lines = ["นาฬิกาที่เชื่อมไว้ 🩶", ""];
  for (const l of links) {
    lines.push(`✅ ${W.PROVIDERS[l.provider]?.label || l.provider}`);
    if (l.display_name) lines.push(`   บัญชี ${l.display_name}`);
  }

  // แชร์เป็นรายห้อง คนใช้ต้องรู้ว่าห้องที่กำลังพิมพ์อยู่เห็นข้อมูลหรือเปล่า
  const chats = await W.chatsSharedWith(env, userId);
  const here = chats.includes(chatId);
  const others = chats.filter((c) => c !== chatId).length;
  lines.push("", here ? "ห้องนี้เห็นข้อมูลอยู่" : "ห้องนี้ยังไม่เห็นข้อมูล");
  if (others) lines.push(`อีก ${others} ห้องที่เปิดแชร์ไว้`);
  lines.push(here
    ? 'เลิกแชร์เฉพาะห้องนี้พิมพ์ "ตัดการเชื่อมต่อ"'
    : 'เปิดให้ห้องนี้เห็นพิมพ์ "เชื่อมนาฬิกา"');
  return lineReply(env, event.replyToken, lines.join("\n"));
}

const REVOKE_HINT = [
  "แนะนำให้ถอนสิทธิ์ที่ต้นทางด้วย เพื่อความสบายใจ:",
  "WHOOP — ในแอป หัวข้อการเชื่อมต่อกับแอปอื่น",
  "Google — myaccount.google.com/permissions",
];

// "ตัดการเชื่อมต่อ" = เลิกแชร์เฉพาะห้องที่พิมพ์
// เจ้าของกำหนดไว้ว่ายกเลิกจากกลุ่มครอบครัวแล้วกลุ่มแฟนต้องไม่ยกเลิกตาม
// ลบโทเคนทิ้งเฉพาะตอนไม่เหลือห้องไหนแชร์อยู่แล้ว หรือสั่ง "ตัดการเชื่อมต่อทั้งหมด"
async function replyDisconnect(env, event, userId, chatId, all) {
  const links = await W.listConnections(env, userId);
  if (!links.length) {
    return lineReply(env, event.replyToken, "ไม่มีนาฬิกาที่เชื่อมไว้อยู่แล้วครับ");
  }

  const dropAll = async () => {
    for (const c of await W.chatsSharedWith(env, userId)) await W.unshareChat(env, c, userId);
    await W.forgetConnectRequests(env, userId);
    for (const l of links) await W.disconnect(env, userId, l.provider);
  };

  if (all) {
    await dropAll();
    return lineReply(env, event.replyToken,
      ["ตัดการเชื่อมต่อทุกห้องแล้วครับ ลบโทเคนออกจากระบบเรียบร้อย", "", ...REVOKE_HINT].join("\n"));
  }

  if (!(await W.isSharedWith(env, chatId, userId))) {
    return lineReply(env, event.replyToken, [
      "ห้องนี้ไม่เห็นข้อมูลนาฬิกาอยู่แล้วครับ",
      'อยากลบโทเคนออกจากระบบทั้งหมดพิมพ์ "ตัดการเชื่อมต่อทั้งหมด"',
    ].join("\n"));
  }

  const left = await W.unshareChat(env, chatId, userId);
  if (!left.length) {
    await W.forgetConnectRequests(env, userId);
    for (const l of links) await W.disconnect(env, userId, l.provider);
    return lineReply(env, event.replyToken,
      ["เลิกแชร์ห้องนี้แล้ว และไม่เหลือห้องไหนแชร์อยู่ จึงลบโทเคนออกจากระบบให้ด้วย", "",
       ...REVOKE_HINT].join("\n"));
  }
  return lineReply(env, event.replyToken, [
    "เลิกแชร์นาฬิกาในห้องนี้แล้วครับ",
    `อีก ${left.length} ห้องที่เปิดแชร์ไว้ยังใช้งานได้ตามเดิม`,
    "",
    'เปิดกลับพิมพ์ "เชื่อมนาฬิกา" · ลบโทเคนออกจากระบบทั้งหมดพิมพ์ "ตัดการเชื่อมต่อทั้งหมด"',
  ].join("\n"));
}

// คนที่ควรอยู่ในสรุปการนอนของแชทนี้
// กลุ่มชาเลนจ์ = สมาชิกชาเลนจ์ · ที่อื่น = ทุกคนที่เคยคุยในห้องนี้
// **อย่ากรองด้วยตาราง users** การเชื่อมนาฬิกาไม่ต้องตั้งเป้าก่อน คนที่ข้ามขั้นตอนนั้นจะหายไปเลย
// (เจอจริง 25 ส.ค.: "ของแม่ไม่โชว์")
async function chatRoster(env, chatId) {
  const mode = await getChatMode(env, chatId);
  if (mode !== "challenge") return chatMembers(env, chatId);

  const members = (await env.DB.prepare(
    `SELECT m.line_user_id, m.display_name FROM challenge_members m
      WHERE m.chat_id = ? AND m.active = 1 ORDER BY m.joined_at`
  ).bind(chatId).all()).results;
  // คนที่คุยในกลุ่มแต่ยังไม่ได้กดเข้าร่วมชาเลนจ์ ก็ยังนับเป็นคนในห้อง
  const seen = new Set(members.map((m) => m.line_user_id));
  for (const p of await chatMembers(env, chatId)) {
    if (!seen.has(p.line_user_id)) members.push(p);
  }
  return members;
}

async function sleepAudience(env, chatId, userId) {
  const rows = await chatRoster(env, chatId);
  // เชื่อมนาฬิกาไว้ "และ" เปิดให้ห้องนี้เห็น — เลิกแชร์ห้องเดียวไม่กระทบห้องอื่น
  const shared = await W.sharedUsers(env, chatId);

  const out = rows.filter((r) => shared.includes(r.line_user_id));
  // ในแชทส่วนตัวกับบอท ข้อมูลของตัวเองต้องดูได้เสมอ ไม่ต้องกดแชร์ให้ห้องตัวเอง
  if (chatId === userId && !out.some((r) => r.line_user_id === userId)
      && (await W.listConnections(env, userId)).length) {
    out.unshift({ line_user_id: userId, display_name: "คุณ" });
  }
  return out;
}

// คนในห้องที่ขอลิงก์เชื่อมนาฬิกาไว้แล้วแต่ยังไม่มีนาฬิกาผูกอยู่จริง
// = กดลิงก์แล้วไม่ได้กลับมา · ต้องบอกให้รู้ ไม่งั้นเงียบหายแบบไม่มีใครรู้ว่าพลาดตรงไหน
async function pendingConnectNames(env, chatId, exclude) {
  const ids = await W.pendingConnections(env, chatId);
  const wanted = ids.filter((id) => !exclude.includes(id));
  if (!wanted.length) return [];
  const roster = await chatRoster(env, chatId);
  return wanted.map((id) =>
    roster.find((r) => r.line_user_id === id)?.display_name || "สมาชิก");
}

// 428 นาที → "7.08 hrs" ตามรูปแบบที่เจ้าของขอ
const hrsDot = (min) => `${Math.floor(min / 60)}.${String(min % 60).padStart(2, "0")} hrs`;

const PROVIDER_LABEL = { whoop: "Whoop", google: "Fitbit" };

// รูปแบบที่เจ้าของกำหนดไว้:
//   Milk Whoop —
//   (บรรทัดว่าง)
//   Sleep 7.08 hrs / Score 88%
//   Deep 1.45 hrs / REM 1.39 hrs
//   Recovery 71%
//
// Whoop มีคะแนนการนอนของตัวเอง (เป็น %) · Fitbit ไม่มี จึงใช้คะแนนที่ป้อนสูตร readiness
// ติดดาวไว้ถ้าเป็นค่าประมาณ · ค่าไหนไม่มีก็ข้ามบรรทัดนั้นไป ไม่ใส่ตัวเลขปลอมให้ครบรูปแบบ
function sleepBlock(name, data) {
  const s = data.sleep, r = data.recovery;
  const est = r?.readiness_inputs?.sleep_score_estimated;
  const lines = [`${name} ${PROVIDER_LABEL[data.provider] || data.provider} —`, ""];

  const head = [];
  if (s?.asleep_min) head.push(`Sleep ${hrsDot(s.asleep_min)}`);
  if (s?.performance_pct != null) head.push(`Score ${s.performance_pct}%`);
  else if (s?.score_for_readiness != null) head.push(`Score ${s.score_for_readiness}${est ? "*" : ""}`);
  lines.push(head.length ? head.join(" / ") : "ยังไม่มีข้อมูลการนอน");

  const stages = [];
  if (s?.deep_min) stages.push(`Deep ${hrsDot(s.deep_min)}`);
  if (s?.rem_min) stages.push(`REM ${hrsDot(s.rem_min)}`);
  if (stages.length) lines.push(stages.join(" / "));

  if (r?.recovery_pct != null) lines.push(`Recovery ${r.recovery_pct}%`);
  else if (r?.readiness != null) lines.push(`Readiness ${r.readiness}${est ? "*" : ""}`);

  return lines.join("\n");
}

async function replySleep(env, event, chatId, userId) {
  const people = await sleepAudience(env, chatId, userId);
  const pending = await pendingConnectNames(env, chatId, people.map((p) => p.line_user_id));
  const pendingNote = pending.length
    ? ["", `${pending.join(" · ")} กดลิงก์เชื่อมนาฬิกาแล้วแต่ยังไม่สำเร็จ`,
       'ลองพิมพ์ "เชื่อมนาฬิกา" ขอลิงก์ใหม่แล้วทำให้จบในหน้าของผู้ให้บริการอีกครั้ง']
    : [];

  if (!people.length) {
    return lineReply(env, event.replyToken, [
      "ยังไม่มีใครเชื่อมนาฬิกาไว้ครับ 😴",
      'พิมพ์ "เชื่อมนาฬิกา" เพื่อเริ่ม',
      ...pendingNote,
    ].join("\n"));
  }

  const results = await Promise.all(
    people.map(async (p) => ({ name: p.display_name, data: await W.getNightSummary(env, p.line_user_id) }))
  );

  const blocks = [];
  for (const { name, data } of results) {
    if (!data) continue;
    blocks.push(data.error ? `${name} — ${data.error}` : sleepBlock(name, data));
  }
  if (!blocks.length) {
    return lineReply(env, event.replyToken,
      "ยังดึงข้อมูลการนอนไม่ได้ครับ 😴 ลองซิงก์แอปนาฬิกาก่อนแล้วพิมพ์ใหม่อีกครั้ง");
  }
  const anyEstimated = results.some((x) => x.data?.recovery?.readiness_inputs?.sleep_score_estimated
    && x.data.recovery.readiness != null);
  const foot = anyEstimated
    ? ["", "* Readiness คำนวณจากคะแนนการนอนโดยประมาณ (API ของ Fitbit ไม่มีคะแนนให้ดึง)",
       '  บอกคะแนนจริงจากแอปได้ด้วยการพิมพ์ "คะแนนนอน 74"']
    : [];
  return lineReply(env, event.replyToken,
    ["สรุปการนอนคืนล่าสุด 😴", "", blocks.join("\n\n\n"), ...foot, ...pendingNote].join("\n"));
}

// ผู้ใช้บอกคะแนนการนอนจริงจากแอปเอง เพื่อให้ Readiness แม่นขึ้น
async function replySetSleepScore(env, event, userId, score) {
  if (score < 0 || score > 100) {
    return lineReply(env, event.replyToken, "คะแนนการนอนต้องอยู่ระหว่าง 0-100 ครับ");
  }
  const today = bkkToday();
  await W.setSleepScore(env, userId, today, score);
  return lineReply(env, event.replyToken, [
    `บันทึกคะแนนการนอนวันนี้ ${score} แล้วครับ 😴`,
    "",
    'พิมพ์ "นอน" อีกครั้งเพื่อดู Readiness ที่คำนวณจากคะแนนจริง',
  ].join("\n"));
}

// คำสั่งกลุ่มนี้ใช้ได้ทั้งสองโหมด (ทั้งกลุ่มแคลอรี่และกลุ่มชาเลนจ์)
async function handleWearableCommand(env, event, userId, chatId, text) {
  if (/^(เชื่อมนาฬิกา|เชื่อมต่อนาฬิกา|ผูกนาฬิกา|connect)$/i.test(text)) {
    return { handled: true, promise: replyConnectLink(env, event, userId, chatId) };
  }
  if (/^(นาฬิกา|สถานะนาฬิกา)$/.test(text)) {
    return { handled: true, promise: replyDeviceStatus(env, event, userId, chatId) };
  }
  // เช็คแบบ "ทั้งหมด" ก่อน ไม่งั้นรูปแบบสั้นจะกินคำสั่งยาวไปก่อน
  if (/^(ตัดการเชื่อมต่อ|ยกเลิกนาฬิกา|เลิกเชื่อมนาฬิกา|disconnect)\s*(ทั้งหมด|ทุกกลุ่ม|ทุกห้อง|all)$/i.test(text)) {
    return { handled: true, promise: replyDisconnect(env, event, userId, chatId, true) };
  }
  if (/^(ตัดการเชื่อมต่อ|ยกเลิกนาฬิกา|เลิกเชื่อมนาฬิกา|disconnect)$/i.test(text)) {
    return { handled: true, promise: replyDisconnect(env, event, userId, chatId, false) };
  }
  if (/^(ซิงก์|ซิ้งค์|sync|ดึงข้อมูลนาฬิกา)$/i.test(text)) {
    return { handled: true, promise: replySync(env, event, chatId, userId) };
  }
  if (/^(นอน|การนอน|เมื่อคืนนอน|sleep|recovery|readiness)$/i.test(text)) {
    return { handled: true, promise: replySleep(env, event, chatId, userId) };
  }
  const scoreMatch = text.match(/^(?:คะแนนนอน|คะแนนการนอน|sleep\s*score)\s*(\d{1,3})$/i);
  if (scoreMatch) {
    return { handled: true, promise: replySetSleepScore(env, event, userId, parseInt(scoreMatch[1], 10)) };
  }
  return { handled: false };
}

// ---------------------------------------------------------------- dashboard API

async function handleApi(url, request, env) {
  // กันคนนอกเปิดดู: ถ้าตั้ง DASHBOARD_KEY ไว้ ต้องแนบ ?key= ให้ตรง
  // ยกเว้น /api/challenge?t=<token> ที่ใช้โทเคนเฉพาะกลุ่มแทน (กลุ่มจะได้เปิดเองได้โดยไม่ต้องรู้รหัสรวม)
  const dashKey = sec(env, "DASHBOARD_KEY");
  const key = (url.searchParams.get("key") || request.headers.get("x-dashboard-key") || "").trim();
  const authed = !dashKey || key === dashKey;
  const groupToken = (url.searchParams.get("t") || "").trim();
  if (!authed && !(url.pathname === "/api/challenge" && groupToken)) {
    return jsonResponse({ error: "unauthorized" }, 401);
  }

  // หน้าตรวจสุขภาพระบบ: เช็คว่า secret ครบไหม + ยิงทดสอบ Gemini กับ LINE จริง
  if (url.pathname === "/api/health") {
    const report = {};
    // ความยาวคร่าว ๆ ของค่าที่ถูกต้อง ไว้จับกรณีวางผิดช่อง (เคยเจอ 24 ส.ค. — เอา Google client id
    // ไปวางทับ LINE token แล้วบอทเงียบไปทั้งวัน โดยที่ set ยังเป็น true อยู่)
    const EXPECT = { LINE_CHANNEL_SECRET: 32, LINE_CHANNEL_ACCESS_TOKEN: 150, GEMINI_API_KEY: 30 };
    for (const name of ["LINE_CHANNEL_SECRET", "LINE_CHANNEL_ACCESS_TOKEN", "GEMINI_API_KEY", "DASHBOARD_KEY"]) {
      const raw = env[name] || "";
      report[name] = { set: raw.length > 0, length: raw.length, stray_whitespace: raw !== raw.trim() };
      const min = EXPECT[name];
      if (min && raw.trim().length && raw.trim().length < min) {
        report[name].looks_wrong = `สั้นผิดปกติ ปกติยาวอย่างน้อย ${min} ตัวอักษร — น่าจะวางผิดช่องหรือวางไม่ครบ`;
      }
      if (raw && /[^\x20-\x7E]/.test(raw)) {
        report[name].looks_wrong = "มีอักขระแปลกปลอม (วางไม่ติด หรือแป้นพิมพ์ค้างโหมดไทย)";
      }
    }
    try {
      const r = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${sec(env, "GEMINI_MODEL") || "gemini-3.5-flash-lite"}:generateContent`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": sec(env, "GEMINI_API_KEY") },
          body: JSON.stringify({ contents: [{ parts: [{ text: "ตอบสั้น ๆ คำเดียวว่า: โอเค" }] }] }),
        }
      );
      report.gemini_status = r.status;
      if (!r.ok) report.gemini_error = (await r.text()).slice(0, 300);
    } catch (e) {
      report.gemini_status = "fetch_error: " + e.message;
    }
    try {
      const r = await fetch(`${LINE_API}/info`, {
        headers: { Authorization: `Bearer ${sec(env, "LINE_CHANNEL_ACCESS_TOKEN")}` },
      });
      report.line_status = r.status;
      if (!r.ok) report.line_error = (await r.text()).slice(0, 300);
    } catch (e) {
      report.line_status = "fetch_error: " + e.message;
    }
    report.wearables = {};
    for (const name of ["whoop", "google"]) {
      report.wearables[name] = W.providerDiagnostics(env, name);
    }
    report.wearables.TOKEN_KEY_set = trimmedLength(env, "TOKEN_KEY") > 0;
    try {
      report.wearables.connected = (await env.DB.prepare(
        `SELECT provider, COUNT(*) AS n FROM device_links GROUP BY provider`
      ).all()).results;
    } catch {
      report.wearables.connected = "ยังไม่มีตาราง device_links (ยังไม่มีใครเชื่อม)";
    }

    try {
      report.usage_7d = (await env.DB.prepare(
        `SELECT day, kind, label, n FROM api_usage WHERE day >= ? ORDER BY day DESC, kind`
      ).bind(lastNDates(7)[0]).all()).results;
    } catch (e) {
      report.usage_7d = "error: " + e.message;
    }
    // error จริงล่าสุด — เช็คตรงนี้ก่อนเลยเวลาเจ้าของบอกว่า "บอทไม่ทำงาน" ไม่ต้องเดาจากข้อมูลอ้อม ๆ
    try {
      report.recent_errors = (await env.DB.prepare(
        `SELECT where_, message, chat_id, line_user_id, created_at FROM error_log
          ORDER BY id DESC LIMIT 20`
      ).all()).results;
    } catch {
      report.recent_errors = "ยังไม่มีตาราง error_log (ยังไม่เคยมี error เกิดขึ้นหลังอัปเดตนี้)";
    }
    return jsonResponse(report);
  }

  // ดูข้อมูลดิบจากนาฬิกา ไว้ใช้ตอนแมปฟิลด์ให้ตรงกับของจริง
  //   /api/device-peek?key=...&provider=whoop&kind=workout
  // ให้บอทออกจากกลุ่ม/ห้องที่ไม่ได้ใช้แล้ว — ของเจ้าของเท่านั้น (ต้องมี DASHBOARD_KEY เหมือน endpoint อื่น)
  // ลบแค่ chat_targets (หยุด cron ทวง/หยุดขึ้นหน้าเว็บ) แต่คงประวัติ workouts/meals/chat_people ไว้
  // เผื่ออยากดูย้อนหลังทีหลัง ไม่ได้ลบทิ้งถาวร
  if (url.pathname === "/api/leave-group") {
    const chatId = (url.searchParams.get("chatId") || "").trim();
    if (!chatId) return jsonResponse({ error: "missing chatId" }, 400);
    const target = await env.DB.prepare(`SELECT type FROM chat_targets WHERE id = ?`).bind(chatId).first();
    const type = target?.type || url.searchParams.get("type") || "group";
    if (type === "user") {
      return jsonResponse({ error: "ออกจากแชทส่วนตัวไม่ได้ครับ (ไม่ใช่กลุ่ม/ห้อง)" }, 400);
    }
    const res = await fetch(`${LINE_API}/${type}/${chatId}/leave`, {
      method: "POST",
      headers: { Authorization: `Bearer ${sec(env, "LINE_CHANNEL_ACCESS_TOKEN")}` },
    });
    if (!res.ok) {
      return jsonResponse({ ok: false, status: res.status, error: (await res.text()).slice(0, 300) }, 502);
    }
    await env.DB.prepare(`DELETE FROM chat_targets WHERE id = ?`).bind(chatId).run();
    return jsonResponse({ ok: true, left: chatId, type });
  }

  if (url.pathname === "/api/device-peek") {
    return jsonResponse(await W.peekRaw(
      env,
      url.searchParams.get("provider") || "whoop",
      url.searchParams.get("kind") || "workout",
      url.searchParams.get("user") || null
    ));
  }

  // การนอน + recovery ของทุกคนที่เชื่อมนาฬิกาไว้ (หน้า /calories เอาไปแสดง)
  if (url.pathname === "/api/sleep") {
    const linked = (await env.DB.prepare(
      `SELECT d.line_user_id, d.provider, d.display_name AS device_name, u.display_name
         FROM device_links d LEFT JOIN users u ON u.line_user_id = d.line_user_id
        ORDER BY d.connected_at`
    ).all().catch(() => ({ results: [] }))).results;

    const people = await Promise.all(linked.map(async (l) => ({
      id: l.line_user_id,
      name: l.display_name || l.device_name || "ไม่ทราบชื่อ",
      provider: l.provider,
      ...(await W.getNightSummary(env, l.line_user_id).catch(() => ({ sleep: null, recovery: null }))),
    })));
    return jsonResponse({ today: bkkToday(), people });
  }

  if (url.pathname === "/api/overview") {
    const days = Math.min(parseInt(url.searchParams.get("days") || "14", 10) || 14, 90);
    const dates = lastNDates(days);
    const today = bkkToday();
    const users = await getAllUsers(env);

    const out = [];
    for (const u of users) {
      const dailyRows = (await env.DB.prepare(
        `SELECT eaten_date, SUM(kcal) AS kcal FROM meals
         WHERE line_user_id = ? AND eaten_date >= ? GROUP BY eaten_date`
      ).bind(u.line_user_id, dates[0]).all()).results;
      const byDate = Object.fromEntries(dailyRows.map((r) => [r.eaten_date, r.kcal]));

      const mealsToday = (await env.DB.prepare(
        `SELECT name, kcal, protein_g, carb_g, fat_g, source FROM meals
         WHERE line_user_id = ? AND eaten_date = ? ORDER BY id`
      ).bind(u.line_user_id, today).all()).results;

      const weights = (await env.DB.prepare(
        `SELECT logged_date AS date, weight_kg FROM weights
         WHERE line_user_id = ? ORDER BY logged_date DESC LIMIT 60`
      ).bind(u.line_user_id).all()).results.reverse();

      out.push({
        id: u.line_user_id,
        name: u.display_name,
        target_kcal: u.target_kcal,
        target_protein_g: proteinTarget(u),
        goal_type: u.goal_type,
        today: await getDayTotals(env, u.line_user_id, today),
        meals_today: mealsToday,
        daily: dates.map((d) => ({ date: d, kcal: byDate[d] || 0 })),
        weights,
      });
    }
    return jsonResponse({ today, users: out });
  }

  // ข้อมูลสำหรับหน้า /workout — แยกจากฝั่งแคลอรี่คนละ endpoint คนละหน้า
  if (url.pathname === "/api/challenge") {
    const days = Math.min(parseInt(url.searchParams.get("days") || "14", 10) || 14, 90);
    const dates = lastNDates(days);
    const today = bkkToday();
    const weekStart = bkkDateOffset(-6);

    // มีโทเคน = เห็นแค่กลุ่มตัวเอง · ไม่มีโทเคนแต่มีรหัสรวม = เจ้าของ เห็นทุกกลุ่ม
    // เลือกจาก "มีสมาชิกชาเลนจ์อยู่จริง" แทนคอลัมน์ mode — หลังรวมสองโหมดเป็นทางเดียว ห้องแคลอรี่เดิม
    // (เช่น MCL FOOD) ก็เช็คอินออกกำลังกายได้แล้ว ควรโผล่ในหน้านี้ด้วยถ้ามีข้อมูลจริง
    let chats;
    if (groupToken) {
      const chatId = await chatIdForToken(env, groupToken);
      chats = chatId
        ? (await env.DB.prepare(
            `SELECT DISTINCT t.id, t.type FROM chat_targets t
               JOIN challenge_members m ON m.chat_id = t.id
              WHERE t.id = ?`
          ).bind(chatId).all()).results
        : [];
      if (!chats.length) return jsonResponse({ error: "unauthorized" }, 401);
    } else {
      chats = (await env.DB.prepare(
        `SELECT DISTINCT t.id, t.type FROM chat_targets t
           JOIN challenge_members m ON m.chat_id = t.id
          ORDER BY t.created_at`
      ).all()).results;
    }

    const out = [];
    for (const c of chats) {
      const members = (await env.DB.prepare(
        `SELECT line_user_id, display_name FROM challenge_members
         WHERE chat_id = ? AND active = 1 ORDER BY joined_at`
      ).bind(c.id).all()).results;

      // เช็คอินย้อนหลังในช่วงที่ขอ (นับจำนวนครั้งต่อวัน เผื่อวันไหนออกหลายรอบ)
      const grid = (await env.DB.prepare(
        `SELECT line_user_id, logged_date, COUNT(*) AS n FROM workouts
         WHERE chat_id = ? AND logged_date >= ? GROUP BY line_user_id, logged_date`
      ).bind(c.id, dates[0]).all()).results;
      const byUser = {};
      for (const r of grid) (byUser[r.line_user_id] ||= {})[r.logged_date] = r.n;

      const stats = (await env.DB.prepare(
        `SELECT line_user_id,
                COUNT(DISTINCT CASE WHEN logged_date >= ? THEN logged_date END) AS week_days,
                COUNT(DISTINCT logged_date) AS total_days
         FROM workouts WHERE chat_id = ? GROUP BY line_user_id`
      ).bind(weekStart, c.id).all()).results;
      const statOf = Object.fromEntries(stats.map((r) => [r.line_user_id, r]));

      const todayRows = (await env.DB.prepare(
        `SELECT line_user_id, activity, duration_min, kcal, source, created_at FROM workouts
         WHERE chat_id = ? AND logged_date = ? ORDER BY id`
      ).bind(c.id, today).all()).results;
      const nameOf = Object.fromEntries(members.map((m) => [m.line_user_id, m.display_name]));

      const memberOut = [];
      for (const m of members) {
        const mine = byUser[m.line_user_id] || {};
        memberOut.push({
          id: m.line_user_id,
          name: m.display_name,
          days: dates.map((d) => ({ date: d, n: mine[d] || 0 })),
          week_days: statOf[m.line_user_id]?.week_days || 0,
          total_days: statOf[m.line_user_id]?.total_days || 0,
          streak: await getStreak(env, c.id, m.line_user_id),
          done_today: (mine[today] || 0) > 0,
        });
      }

      out.push({
        id: c.id,
        type: c.type,
        name: await groupName(env, c),
        // ลิงก์เฉพาะกลุ่ม โชว์เฉพาะหน้ารวมของเจ้าของ — หน้ากลุ่มไม่ต้องเห็น (ตัวเองถืออยู่แล้ว)
        link: groupToken ? null : workoutLink(await getViewToken(env, c.id)),
        members: memberOut,
        today_log: todayRows.map((w) => ({
          name: nameOf[w.line_user_id] || "ไม่ทราบชื่อ",
          activity: w.activity,
          duration_min: w.duration_min,
          kcal: w.kcal,
          source: w.source,
          time: bkkTimeOf(w.created_at),
        })),
      });
    }
    return jsonResponse({ today, dates, chats: out, scope: groupToken ? "group" : "all" });
  }

  return jsonResponse({ error: "not found" }, 404);
}

// ---------- ลิงก์เฉพาะกลุ่ม ----------
// แต่ละกลุ่มมีโทเคนลับของตัวเอง เปิดหน้าสถิติได้เฉพาะข้อมูลกลุ่มตัวเอง กลุ่มอื่นเปิดไม่ได้
// (ใช้ตารางแยกแทนการ ALTER chat_targets เจ้าของจะได้ไม่ต้องรัน migration เอง)
let tokenTableReady = false;
async function ensureTokenTable(env) {
  if (tokenTableReady) return;
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS chat_view_tokens (
       chat_id TEXT PRIMARY KEY,
       token TEXT NOT NULL UNIQUE,
       created_at TEXT DEFAULT (datetime('now')))`
  ).run();
  tokenTableReady = true;
}

async function getViewToken(env, chatId) {
  await ensureTokenTable(env);
  const row = await env.DB.prepare(
    `SELECT token FROM chat_view_tokens WHERE chat_id = ?`
  ).bind(chatId).first();
  if (row?.token) return row.token;
  const token = crypto.randomUUID().replace(/-/g, "");
  await env.DB.prepare(
    `INSERT OR REPLACE INTO chat_view_tokens (chat_id, token) VALUES (?, ?)`
  ).bind(chatId, token).run();
  return token;
}

// ออกโทเคนใหม่ ลิงก์เดิมจะใช้ไม่ได้ทันที
async function resetViewToken(env, chatId) {
  await ensureTokenTable(env);
  const token = crypto.randomUUID().replace(/-/g, "");
  await env.DB.prepare(
    `INSERT OR REPLACE INTO chat_view_tokens (chat_id, token) VALUES (?, ?)`
  ).bind(chatId, token).run();
  return token;
}

async function chatIdForToken(env, token) {
  if (!token) return null;
  await ensureTokenTable(env);
  const row = await env.DB.prepare(
    `SELECT chat_id FROM chat_view_tokens WHERE token = ?`
  ).bind(token).first();
  return row?.chat_id || null;
}

function workoutLink(token) {
  return `${PUBLIC_ORIGIN}/workout?t=${token}`;
}

// ชื่อกลุ่มไม่ได้เก็บไว้ใน D1 — ถาม LINE ตอนเปิดหน้า (endpoint นี้ไม่กินโควตา push)
async function groupName(env, chat) {
  if (chat.type !== "group") return chat.type === "room" ? "ห้องแชท" : "แชทส่วนตัว";
  try {
    const r = await fetch(`${LINE_API}/group/${chat.id}/summary`, {
      headers: { Authorization: `Bearer ${sec(env, "LINE_CHANNEL_ACCESS_TOKEN")}` },
    });
    if (!r.ok) return "กลุ่มชาเลนจ์";
    return (await r.json()).groupName || "กลุ่มชาเลนจ์";
  } catch {
    return "กลุ่มชาเลนจ์";
  }
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

// ---------------------------------------------------------------- utils

async function countUsage(env, kind, label = "") {
  try {
    await env.DB.prepare(
      `INSERT INTO api_usage (day, kind, label, n) VALUES (?, ?, ?, 1)
       ON CONFLICT(day, kind, label) DO UPDATE SET n = n + 1`
    ).bind(bkkToday(), kind, label).run();
  } catch (e) {
    console.error("countUsage failed", e.message);
  }
}

async function fetchLineImage(env, messageId) {
  const res = await fetch(`${LINE_DATA_API}/message/${messageId}/content`, {
    headers: { Authorization: `Bearer ${sec(env, "LINE_CHANNEL_ACCESS_TOKEN")}` },
  });
  if (!res.ok) throw new Error(`LINE content fetch failed: ${res.status}`);
  return {
    mime: res.headers.get("content-type") || "image/jpeg",
    b64: bytesToBase64(new Uint8Array(await res.arrayBuffer())),
  };
}

// เวลาจาก created_at (UTC ในรูป 'YYYY-MM-DD HH:MM:SS') → HH:MM เวลาไทย
function bkkTimeOf(sqlUtc) {
  const d = new Date(String(sqlUtc).replace(" ", "T") + "Z");
  if (isNaN(d)) return "-";
  const bkk = new Date(d.getTime() + 7 * 3600 * 1000);
  return `${String(bkk.getUTCHours()).padStart(2, "0")}:${String(bkk.getUTCMinutes()).padStart(2, "0")}`;
}

// เหลืออีกกี่ชั่วโมงก่อนหมดวัน (เวลาไทย) — อย่างน้อย 1 เพื่อไม่ให้ข้อความอ่านแล้วแปลก
function hoursLeftToday() {
  const bkk = new Date(Date.now() + 7 * 3600 * 1000);
  const minsLeft = 24 * 60 - (bkk.getUTCHours() * 60 + bkk.getUTCMinutes());
  return Math.max(1, Math.round(minsLeft / 60));
}

// วันที่เวลาไทย ถอย/เดินหน้า n วัน (0 = วันนี้)
function bkkDateOffset(n) {
  return new Date(Date.now() + 7 * 3600 * 1000 + n * 86400 * 1000).toISOString().slice(0, 10);
}

const TH_MONTHS_SHORT = ["ม.ค.","ก.พ.","มี.ค.","เม.ย.","พ.ค.","มิ.ย.","ก.ค.","ส.ค.","ก.ย.","ต.ค.","พ.ย.","ธ.ค."];
function thaiDateText(d) {
  const [, m, day] = d.split("-").map(Number);
  return `${day} ${TH_MONTHS_SHORT[m - 1]}`;
}

// อ่านค่า secret แบบกันอักขระท้ายบรรทัดติดมา (เช่นตั้งผ่าน echo บน Windows จะแถม \r)
function sec(env, name) {
  return (env[name] || "").trim();
}

// เวลาไทย UTC+7 (ไม่มี DST)
function bkkToday() {
  return new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
}

function lastNDates(n) {
  const out = [];
  const now = Date.now() + 7 * 3600 * 1000;
  for (let i = n - 1; i >= 0; i--) {
    out.push(new Date(now - i * 86400 * 1000).toISOString().slice(0, 10));
  }
  return out;
}

function thaiDow(dateStr) {
  return ["อา", "จ", "อ", "พ", "พฤ", "ศ", "ส"][new Date(dateStr + "T00:00:00Z").getUTCDay()];
}

function fmtNum(n) {
  return Math.round(n).toLocaleString("en-US");
}

function round1(x) {
  return x == null ? null : Math.round(x * 10) / 10;
}

function bytesToBase64(bytes) {
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

// ================================================================ ส่วนออกกำลังกาย (เดิมคือโหมดชาเลนจ์)
// หลังรวมสองโหมดเป็นทางเดียว (handleUnifiedText/handleUnifiedImage) ฟังก์ชันกลุ่มนี้ทำงานได้ทุกห้อง
// ไม่ได้ผูกกับคอลัมน์ chat_targets.mode อีกต่อไป (คอลัมน์ยังอยู่ในสคีมาเฉย ๆ ใช้แค่ฝั่งสรุปการนอน)

const WORKOUT_SCHEMA = {
  type: "OBJECT",
  properties: {
    is_workout: { type: "BOOLEAN" },
    activity: { type: "STRING", description: "ประเภทกิจกรรมภาษาไทย เช่น เวทเทรนนิ่ง, วิ่ง, Body Pump, โยคะ" },
    duration_min: { type: "NUMBER", description: "ระยะเวลาเป็นนาที — ใส่เฉพาะที่ผู้ใช้บอกเองหรืออ่านได้จากหน้าจอในรูป ห้ามเดา" },
    kcal: { type: "NUMBER", description: "แคลอรี่ที่เผาผลาญ — ใส่เฉพาะที่อ่านได้จากหน้าจอในรูปหรือผู้ใช้บอกเอง (ใช้ active calories ถ้ามีทั้งสองค่า) ห้ามเดา" },
    has_screen_data: { type: "BOOLEAN", description: "true เมื่อรูปเป็นหน้าจอสรุปผลที่อ่านตัวเลขได้จริง (นาฬิกา/แอป/หน้าจอเครื่องออกกำลังกาย) — รูปยิม รองเท้า หรือเซลฟี่เฉย ๆ ให้ false" },
    note: { type: "STRING" },
  },
  required: ["is_workout"],
};

const WORKOUT_IMAGE_PROMPT = `ดูรูปนี้แล้วบอกว่าเป็นหลักฐานการออกกำลังกายหรือไม่

ตอบ 2 อย่าง:

1) is_workout — รูปนี้เกี่ยวกับการออกกำลังกายไหม (ยิม ลู่วิ่ง สนาม หน้าจอนาฬิกา ชุดออกกำลังกาย ฯลฯ)

2) has_screen_data — รูปนี้เป็น "หน้าจอสรุปผล" ที่อ่านตัวเลขได้จริงหรือไม่

   true เมื่อเป็นหน้าจอจากอุปกรณ์/แอปออกกำลังกาย เช่น Apple Watch, Whoop, Garmin, Polar, Fitbit,
   Coros, Suunto, Samsung Health, Zepp, Strava, Nike Run, Peloton, Hevy, Strong
   หรือหน้าจอเครื่องออกกำลังกาย (ลู่วิ่ง จักรยาน เครื่องเดินวงรี)
   **ขอแค่มีตัวเลขที่วัดผลได้อย่างน้อย 1 อย่างก็พอ ไม่จำเป็นต้องมีแคลอรี่**:
     - ระยะเวลา / duration / ช่วงเวลาเริ่ม-จบ (เช่น 0:50:00, 8:16 PM to 9:06 PM)
     - ระยะทาง · แคลอรี่ · หัวใจ (BPM) · โซนหัวใจ (Zone 1-5)
     - คะแนนความหนัก เช่น Strain, Effort, Training Load, Intensity
     - จำนวนเซ็ต/ครั้ง/น้ำหนักที่ยก
   หน้าจอกราฟหัวใจหรือหน้าสรุป strain ที่ไม่มีแคลอรี่ → **ยังนับเป็น true**

   false เฉพาะกรณี: รูปยิม รูปลู่วิ่งเปล่า ๆ รูปรองเท้า รูปวิว เซลฟี่ในชุดออกกำลังกาย
   หรือรูปที่เบลอ/เล็กจนอ่านตัวเลขไม่ออกจริง ๆ

ถ้าเห็นตัวเลขบนหน้าจอ ให้อ่านค่าจริงจากรูป (ระยะเวลาแปลงเป็นนาที, แคลอรี่เลือก active calories ถ้ามีทั้ง active และ total)
**ห้ามเดาตัวเลขเอง** ถ้าในรูปไม่มีเวลาหรือแคลอรี่ให้อ่าน ให้เว้น duration_min และ kcal ไว้ว่าง ๆ (ไม่ต้องใส่ค่า)
เมื่อ is_workout = true ต้องใส่ activity เป็นชื่อกิจกรรมภาษาไทยเสมอ ถ้าดูไม่ออกว่ากิจกรรมอะไรให้ใส่ว่า "ออกกำลังกาย"
ถ้าเป็นรูปอาหาร รูปวิว เซลฟี่ธรรมดา หรือรูปอื่นที่ไม่เกี่ยวกับการออกกำลังกาย ให้ is_workout = false`;

function workoutTextPrompt(text) {
  return `ผู้ใช้พิมพ์ข้อความในกลุ่มชาเลนจ์ออกกำลังกาย: "${text}"

ถ้าเป็นการรายงานว่าตัวเองออกกำลังกาย ให้ is_workout = true และใส่ activity เป็นชื่อกิจกรรมพร้อมปริมาณตามที่เขาพิมพ์มา (เช่น "ไดร์ฟกอล์ฟ 2 ถาด", "วิ่ง 5 กม.")

นับเป็นการรายงานทั้งหมดนี้ แม้ไม่บอกรายละเอียด:
- ระบุกิจกรรม: "วิ่ง 5 กม." "เล่นเวท 1 ชม." "โยคะ 45 นาที" "ไดร์ฟกอล์ฟ 2 ถาด" "ตีแบด 2 เกม"
- บอกว่าไปสถานที่ออกกำลังกายมา: "เข้ายิม 1 ชม." "ไปคลาสโยคะ 45 นาที" "ลงสระ 20 รอบ"
- บอกสั้น ๆ ว่าทำอะไรมา: "ว่ายน้ำมาแล้ว" "ซ้อมเสร็จแล้ว" "วิ่งเสร็จ"

แต่ถ้าบอกลอย ๆ ว่า "ออกกำลังกาย" / "ออกกำลังกายมาแล้ว" โดยไม่ระบุว่าทำกิจกรรมอะไร ให้ is_workout = false

**ห้ามเดาเวลาหรือแคลอรี่เอง** ใส่ duration_min เฉพาะเมื่อเขาบอกเวลามาชัด ๆ (เช่น "45 นาที", "1 ชม.")
และใส่ kcal เฉพาะเมื่อเขาบอกตัวเลขแคลอรี่มาเอง ถ้าไม่ได้บอก ให้เว้นว่างไว้ ไม่ต้องใส่ค่า
ถ้าเป็นบทสนทนาทั่วไป ทักทาย ถามคำถาม หรือชวนคุย ให้ is_workout = false`;
}

async function geminiWorkout(env, parts) {
  return geminiJson(env, parts, WORKOUT_SCHEMA);
}

async function getChatMode(env, chatId) {
  const row = await env.DB.prepare("SELECT mode FROM chat_targets WHERE id = ?").bind(chatId).first();
  return row?.mode || "calorie";
}

// ตอบว่าวันนั้นเช็คอินอะไรไว้บ้าง — อ่านอย่างเดียว ไม่แตะข้อมูลใคร
async function replyWorkoutHistory(env, event, chatId, targetUserId, days, askedBy) {
  const date = bkkDateOffset(-(days || 0));
  const rows = (await env.DB.prepare(
    `SELECT activity, duration_min, kcal FROM workouts
      WHERE chat_id = ? AND line_user_id = ? AND logged_date = ? ORDER BY id`
  ).bind(chatId, targetUserId, date).all()).results;

  const member = await env.DB.prepare(
    "SELECT display_name FROM challenge_members WHERE chat_id = ? AND line_user_id = ?"
  ).bind(chatId, targetUserId).first();
  const who = targetUserId === askedBy ? "คุณ" : (member?.display_name || "เขา");
  const when = `${dayWordTH(days || 0)} (${thaiDateText(date)})`;

  if (!rows.length) {
    return lineReply(env, event.replyToken,
      `${when} ยังไม่มีรายการของ${who}ครับ 🤔\n` +
      (targetUserId === askedBy
        ? 'ถ้าลืมลง พิมพ์ได้เลยเช่น "เมื่อวานวิ่ง 5 กม." (ย้อนหลังได้ถึง 14 วัน)'
        : 'ให้เจ้าตัวพิมพ์เอง หรือแท็กชื่อเขาพร้อมบอกว่าออกอะไรมาก็บันทึกแทนได้'));
  }

  const lines = rows.map((r, i) => {
    const bits = [];
    if (r.duration_min) bits.push(`${r.duration_min} นาที`);
    if (r.kcal) bits.push(`${r.kcal} kcal`);
    return `${i + 1}. ${r.activity}${bits.length ? " — " + bits.join(" · ") : ""}`;
  });
  const kcal = rows.reduce((n, r) => n + (r.kcal || 0), 0);
  const min = rows.reduce((n, r) => n + (r.duration_min || 0), 0);
  const total = [`รวม ${rows.length} รายการ`];
  if (min) total.push(`${min} นาที`);
  if (kcal) total.push(`${kcal} kcal`);

  return lineReply(env, event.replyToken,
    [`${who === "คุณ" ? "" : who + " "}${when} 💪`, "", ...lines, "", total.join(" · ")].join("\n"));
}

// บันทึกแทนเพื่อนที่ขี้เกียจพิมพ์เอง — แท็กชื่อเขาแล้วเล่าว่าเขาออกอะไรมา
// ใช้มาตรฐานเดียวกับบันทึกให้ตัวเอง (ต้องมีตัวเลข) และบอกในข้อความว่าใครเป็นคนบันทึกให้
async function logForMember(env, event, chatId, byUserId, forUserId, text, dateOverride) {
  const member = await env.DB.prepare(
    "SELECT display_name FROM challenge_members WHERE chat_id = ? AND line_user_id = ? AND active = 1"
  ).bind(chatId, forUserId).first();
  if (!member) {
    return lineReply(env, event.replyToken,
      'คนที่แท็กยังไม่ได้เข้าร่วมชาเลนจ์ครับ 🤔\nให้เจ้าตัวพิมพ์ "เข้าร่วม" ก่อน แล้วค่อยบันทึกแทนได้');
  }

  const result = await geminiWorkout(env, [{ text: workoutTextPrompt(text) }]);
  if (result?.__quota) return lineReply(env, event.replyToken, quotaText());
  if (!result?.is_workout) {
    return lineReply(env, event.replyToken,
      `ยังไม่เข้าใจว่า ${member.display_name} ออกอะไรมาครับ 🤔\n` +
      `ลองบอกให้ชัดขึ้น เช่น "@${member.display_name} เมื่อวานวิ่ง 5 กม."`);
  }

  const hasAmount = /\d/.test(parseBackdate(text).rest) || result.duration_min > 0 || result.kcal > 0;
  if (!hasAmount) {
    return lineReply(env, event.replyToken,
      J.pick(J.NEED_DETAIL)(member.display_name, String(result.activity || "ออกกำลังกาย").slice(0, 30)));
  }

  const byName = await fetchDisplayName(env, event.source);
  return saveWorkoutAndReply(env, event, chatId, forUserId, result, "text", dateOverride, byName);
}

// วิเคราะห์ข้อความแล้วบันทึกเช็คอิน — ใช้ทั้งข้อความปกติและตอนถูกแท็ก
// fromTag = true: ถ้าไม่ใช่เรื่องออกกำลังกาย คืน null ให้ผู้เรียกตอบช่วยเหลือแทน (เงียบไม่ได้ เพราะเขาเรียกเรา)
async function logWorkoutFromText(env, event, chatId, userId, text, dateOverride, fromTag = false) {
  const result = await geminiWorkout(env, [{ text: workoutTextPrompt(text) }]);
  if (result?.__quota) return lineReply(env, event.replyToken, quotaText());
  if (!result?.is_workout) return fromTag ? null : undefined; // คุยเล่นทั่วไป → เงียบไว้

  // ใช้มาตรฐานเดียวกับรูป: ต้องมีตัวเลขที่วัดได้ ไม่งั้นบอกอะไรก็เช็คอินได้หมด
  // ("วิ่ง 5 กม." ผ่าน · "วิดพื้น" ไม่ผ่าน) — นับรวมกรณีบอกเป็นคำ เช่น "ครึ่งชั่วโมง" ที่ AI ถอดเป็นนาทีให้
  // ดูจากข้อความที่ตัด "3 วันที่แล้ว" ออกแล้ว เลขบอกวันไม่ใช่ปริมาณการออกกำลังกาย
  const hasAmount = /\d/.test(parseBackdate(text).rest) || result.duration_min > 0 || result.kcal > 0;
  if (!hasAmount) {
    const name = await fetchDisplayName(env, event.source);
    return lineReply(env, event.replyToken,
      J.pick(J.NEED_DETAIL)(name, String(result.activity || "ออกกำลังกาย").slice(0, 30)));
  }
  return saveWorkoutAndReply(env, event, chatId, userId, result, "text", dateOverride);
}

// คำที่บอกว่ารายการนี้เป็นของวันก่อน ๆ (ส่งรูปย้อนหลัง / เพิ่งนึกได้ว่าลืมบันทึก)
// รองรับทั้ง "เมื่อวาน" "วานซืน" และ "3 วันที่แล้ว" / "เมื่อสองวันก่อน"
const THAI_NUM = { หนึ่ง: 1, สอง: 2, สาม: 3, สี่: 4, ห้า: 5, หก: 6, เจ็ด: 7, แปด: 8, เก้า: 9, สิบ: 10 };
const BACKDATE_RE = new RegExp(
  "(เมื่อวานซืน|วานซืน|เมื่อวาน(?:นี้)?|เมื่อคืน(?:นี้)?|วานนี้" +
  "|(?:เมื่อ\\s*)?(\\d{1,2}|" + Object.keys(THAI_NUM).join("|") + ")\\s*วัน(?:ที่)?(?:แล้ว|ก่อน))"
);
const YESTERDAY_HINT = BACKDATE_RE;

// คืนจำนวนวันที่ย้อนหลัง (0 = ไม่ได้พูดถึงวันก่อน) พร้อมข้อความที่ตัดคำบอกวันออกแล้ว
// ต้องตัดออกเพราะเลขใน "3 วันที่แล้ว" ไม่ใช่ปริมาณการออกกำลังกาย
// ถ้าไม่ตัด "3 วันที่แล้ววิ่ง" จะผ่านด่าน "ต้องมีตัวเลข" ทั้งที่ไม่ได้บอกว่าวิ่งเท่าไหร่
function parseBackdate(text) {
  const m = String(text).match(BACKDATE_RE);
  if (!m) return { days: 0, rest: text };
  let days;
  if (/ซืน/.test(m[1])) days = 2;
  else if (m[2]) days = THAI_NUM[m[2]] ?? parseInt(m[2], 10);
  else days = 1;
  if (!Number.isFinite(days) || days < 1) return { days: 0, rest: text };
  const rest = (text.slice(0, m.index) + " " + text.slice(m.index + m[0].length)).replace(/\s+/g, " ").trim();
  return { days: Math.min(days, 14), rest }; // เกิน 14 วันไม่มีประโยชน์ สถิติย้อนหลังแค่ 14 วัน
}
// คำเติมที่ตัดทิ้งได้ ใช้ดูว่าข้อความนั้น "พูดถึงเมื่อวานเฉย ๆ" หรือมีเนื้อหาอื่นด้วย
const FILLER = /อันนี้|อันนั้น|อันนี่|รูปนี้|ภาพนี้|คือ|นะ|น่ะ|ครับ|ค่ะ|คะ|จ้า|จ้ะ|รูป|ภาพ|ของ|เป็น|นี่|นั่น|ที่|ส่ง|โพสต์|แก้|จริง\s*ๆ|เมื่อ|วาน|คืน|[\s.!?]/g;

// ข้อความที่มีแต่คำว่า "ออกกำลัง(กาย)" ลอย ๆ ไม่ได้บอกว่าทำอะไร — ไม่นับเป็นเช็คอิน
// (เป็นคำสั่งเปิดโหมดด้วย และไม่มีข้อมูลพอจะบันทึกเป็นสถิติ)
function isVagueWorkoutWord(text) {
  if (text.length > 30) return false;
  const core = text.replace(/มาแล้ว|เสร็จแล้ว|เรียบร้อย|แล้ว|เสร็จ|มา|ครับ|ค่ะ|คะ|นะ|น่ะ|จ้า|จ้ะ|[\s.!?]/g, "");
  return /^(ออกกำลังกาย|ออกกำลัง|โหมดชาเลนจ์)$/.test(core);
}

// ตัดช่วงที่เป็นแท็ก @ชื่อ ออกจากข้อความ (ไล่จากท้ายมาหน้าเพื่อไม่ให้ index เพี้ยน)
function stripMentions(text, mentionees) {
  if (!mentionees?.length) return text;
  let out = text;
  [...mentionees].sort((a, b) => b.index - a.index).forEach((m) => {
    out = out.slice(0, m.index) + " " + out.slice(m.index + m.length);
  });
  return out.trim();
}

// ข้อความแบบ "อันนี้คือเมื่อคืน" = ขอย้ายรายการล่าสุด
// ส่วน "กินข้าวเมื่อวานอร่อยมาก" = คุยเล่น ต้องไม่ไปยุ่งกับข้อมูลใคร
function isBackdateOnly(text) {
  if (text.length > 40) return false;
  const { days, rest } = parseBackdate(text);
  return days > 0 && rest.replace(FILLER, "").trim() === "";
}

// "ถามว่าเช็คอินอะไรไว้" ≠ "เช็คอินใหม่"
// เจอจริง 26 ส.ค.: Erk แท็กบอทถามว่า "เมื่อวานผมออกกำลัง อะไรนะ"
// แล้วบอทตอบว่าไม่เข้าใจ เพราะข้อความไม่มีตัวเลขเลยตกด่านเช็คอิน
// ต้องเช็คก่อนทางบันทึกเสมอ ไม่งั้นคำถามจะถูกอ่านเป็นการรายงาน
const QUESTION_HINTS = /อะไร|บ้าง|กี่|เท่าไ|ไหม|มั้ย|มัย|หรือเปล่า|รึเปล่า|ยังไง|\?/;
const HISTORY_SUBJECT = /ออกกำลัง|ออกอะไร|ออกไร|เช็คอิน|บันทึก|ลงอะไร|ลงไร|กิจกรรม|เล่นอะไร/;
function isHistoryQuestion(text) {
  const { rest } = parseBackdate(text);
  // มีตัวเลข = กำลังรายงานว่าทำอะไรมา ไม่ใช่ถาม ("วิ่ง 5 กม. กี่แคล" ต้องยังเช็คอินได้)
  if (rest.length > 60 || /\d/.test(rest)) return false;
  return QUESTION_HINTS.test(rest) && HISTORY_SUBJECT.test(rest);
}

const dayWordTH = (days) =>
  days === 0 ? "วันนี้" : days === 1 ? "เมื่อวาน" : days === 2 ? "วานซืน" : `${days} วันที่แล้ว`;

// คำที่บ่งชี้ว่าอาจเป็นการรายงานออกกำลังกาย (กรองหยาบ ๆ ก่อนถาม AI)
const WORKOUT_HINTS = /วิ่ง|เดิน|เวท|ยกน้ำหนัก|ยิม|ฟิตเนส|โยคะ|พิลาทิส|ว่ายน้ำ|ปั่น|จักรยาน|คาร์ดิโอ|ซ้อม|ออกกำลัง|เต้น|กระโดดเชือก|ชกมวย|มวย|แบด|ฟุตบอล|บาส|เทนนิส|กอล์ฟ|ตีแบด|คลาส|บอดี้|สควอท|วิดพื้น|ซิทอัพ|แพลงก์|ลู่|ลาน|กม\.?|ก\.ม\.|กิโล|นาที|ชม\.?|ชั่วโมง|รอบ|เซ็ต|body\s*pump|workout|gym|run|walk|yoga|pilates|swim|bike|cardio|hiit|crossfit|weight|training|zumba|muay/i;

function looksLikeWorkout(text) {
  return WORKOUT_HINTS.test(text);
}


async function saveWorkoutAndReply(env, event, chatId, userId, result, source, dateOverride = null, loggedBy = null) {
  const day = dateOverride || bkkToday();
  const name = await ensureMember(env, chatId, userId, event.source);
  // บันทึกสำเร็จแล้ว เคลียร์ข้อความที่ค้างไว้ กันบริบทเก่าเอามาปนกับรอบถัดไป
  await clearScratch(env, chatId, userId);
  const already = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM workouts WHERE chat_id = ? AND line_user_id = ? AND logged_date = ?"
  ).bind(chatId, userId, day).first();

  const inserted = await env.DB.prepare(
    `INSERT INTO workouts (chat_id, line_user_id, activity, duration_min, kcal, source, message_id, logged_date)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
  ).bind(
    chatId, userId, String(result.activity || "ออกกำลังกาย").slice(0, 60),
    result.duration_min ? Math.round(result.duration_min) : null,
    result.kcal ? Math.round(result.kcal) : null,
    source, event.message?.id || null, day
  ).first();

  // ผูก id ข้อความที่บอทตอบไว้ด้วย จะได้ reply ที่ข้อความบอทแล้วแก้วันที่ได้เหมือนกัน
  const rememberReplyId = async (sent) => {
    const replyId = sent?.sentMessages?.[0]?.id;
    if (replyId && inserted?.id) {
      await env.DB.prepare("UPDATE workouts SET reply_message_id = ? WHERE id = ?")
        .bind(replyId, inserted.id).run().catch(() => {});
    }
  };

  const detail = [
    result.duration_min ? `${Math.round(result.duration_min)} นาที` : null,
    result.kcal ? `${fmtNum(result.kcal)} kcal` : null,
  ].filter(Boolean).join(" · ");

  // บันทึกแทนคนอื่นต้องบอกให้กลุ่มเห็นเสมอว่าใครเป็นคนบันทึก จะได้ไม่มีใครแอบลงให้เงียบ ๆ
  const byLine = loggedBy ? `(${loggedBy} บันทึกแทน${name ? " " + name : ""})` : null;

  if (dateOverride) {
    return lineReply(env, event.replyToken, [
      `${name ? name + " — " : ""}บันทึกย้อนหลังเป็นของวันที่ ${thaiDateText(day)} ให้แล้วครับ 📅`,
      `${result.activity || "ออกกำลังกาย"}${detail ? " — " + detail : ""}`,
      byLine,
      "",
      "ของวันนี้ยังไม่นับนะ ออกแล้วส่งมาได้เลย 💪",
    ].filter((l) => l !== null).join("\n")).then(rememberReplyId);
  }

  const streak = await getStreak(env, chatId, userId);
  const weekDays = await countDaysSince(env, chatId, userId, bkkDateOffset(-6));

  // ขึ้นต้นด้วยข้อมูลจริง ไม่ใช้ประโยคสำเร็จรูป — ข้อความจะได้ไม่ซ้ำกันเวลาหลายคนเช็คอินติด ๆ
  const round = already.n > 0 ? `รอบที่ ${already.n + 1} · ` : "";
  const lines = [
    `${name} ✅ ${round}${result.activity || "ออกกำลังกาย"}${detail ? " — " + detail : ""}`,
  ];

  const personal = [`7 วันล่าสุด ${weekDays}/7 วัน`];
  if (streak > 1) personal.push(`ต่อเนื่อง ${streak} วัน`);
  lines.push("", personal.join(" · "));

  // สถานะของกลุ่มวันนี้ พร้อมรายชื่อคนที่ยังไม่ออก
  const { done, missing } = await getTodayStatus(env, chatId);
  const total = done.length + missing.length;
  if (total) {
    lines.push("", `วันนี้ออกแล้ว ${done.length}/${total} คน`);
    lines.push(missing.length ? `ยังไม่ออก: ${nameList(missing)}` : "ครบทุกคนแล้ว 🎉");
  }

  return lineReply(env, event.replyToken, lines.join("\n")).then(rememberReplyId);
}

// ลบรายการเช็คอิน — เลือกเป้าหมายได้ 3 ทางเหมือนคำสั่งย้ายวัน
//   reply ที่รูป/ข้อความบอท → รายการนั้น · แท็กชื่อ → ของคนนั้น · ไม่ระบุ → ของตัวเอง
// ถ้าวันนั้นมีหลายรายการและไม่ได้ชี้เจาะจง จะโชว์รายการให้เลือกหมายเลขก่อน
async function deleteWorkout(env, event, chatId, senderId, opts = {}) {
  const today = bkkToday();
  const { index = null, quotedMessageId = null, mentionedIds = [] } = opts;
  const withName = `SELECT w.id, w.activity, w.duration_min, w.kcal, w.created_at, m.display_name
     FROM workouts w LEFT JOIN challenge_members m
       ON m.chat_id = w.chat_id AND m.line_user_id = w.line_user_id`;

  if (quotedMessageId) {
    const row = await env.DB.prepare(
      `${withName} WHERE w.chat_id = ? AND ? IN (w.message_id, w.reply_message_id) LIMIT 1`
    ).bind(chatId, quotedMessageId).first();
    if (row) return removeWorkoutRow(env, event, chatId, row);
  }

  const targetId = mentionedIds.find((u) => u && u !== senderId) || senderId;
  const rows = (await env.DB.prepare(
    `${withName} WHERE w.chat_id = ? AND w.line_user_id = ? AND w.logged_date = ? ORDER BY w.id`
  ).bind(chatId, targetId, today).all()).results;

  if (!rows.length) {
    return lineReply(env, event.replyToken,
      targetId === senderId
        ? "วันนี้คุณยังไม่มีรายการให้ลบครับ 🤔"
        : "วันนี้คนที่แท็กยังไม่มีรายการให้ลบครับ 🤔");
  }
  if (index) {
    const row = rows[index - 1];
    if (!row) return lineReply(env, event.replyToken, `มีแค่ ${rows.length} รายการครับ ระบุหมายเลข 1-${rows.length}`);
    return removeWorkoutRow(env, event, chatId, row);
  }
  if (rows.length === 1) return removeWorkoutRow(env, event, chatId, rows[0]);

  const who = rows[0].display_name || "คนนี้";
  const list = rows.map((r, i) => {
    const detail = [r.duration_min ? `${r.duration_min} นาที` : null, r.kcal ? `${fmtNum(r.kcal)} kcal` : null]
      .filter(Boolean).join(" · ");
    return `${i + 1}. ${r.activity}${detail ? " — " + detail : ""} (${bkkTimeOf(r.created_at)})`;
  });
  return lineReply(env, event.replyToken,
    `${who} มี ${rows.length} รายการวันนี้ ระบุหมายเลขที่จะลบด้วยครับ 🗑️\n\n${list.join("\n")}\n\n` +
    (targetId === senderId ? `พิมพ์: ลบ 1` : `พิมพ์: แท็กชื่อ แล้วตามด้วย ลบ 1`));
}

async function removeWorkoutRow(env, event, chatId, row) {
  await env.DB.prepare("DELETE FROM workouts WHERE id = ?").bind(row.id).run();
  const { done, missing } = await getTodayStatus(env, chatId);
  const who = row.display_name ? `ของ ${row.display_name} ` : "";
  return lineReply(env, event.replyToken, [
    `ลบ "${row.activity}" ${who}แล้วครับ 🗑️`,
    "",
    missing.length ? `เหลืออีก ${missing.length} คนที่ยังไม่ออกวันนี้` : "วันนี้ทุกคนเช็คอินครบแล้ว 🎉",
  ].join("\n"));
}

// ย้ายรายการเช็คอินไปเป็นของเมื่อวาน
// ถ้า reply (quote) มาที่ข้อความ/รูปไหน จะย้ายรายการของข้อความนั้น — ช่วยแก้ให้เพื่อนได้
// ถ้าไม่ได้ reply มา จะย้ายรายการล่าสุดของคนที่พิมพ์เอง
// เก็บวันเดิมไว้ก่อนย้าย เพื่อให้ "ย้ายกลับ" กู้คืนได้ — ย้ายผิดแล้วต้องแก้กลับได้เสมอ
let moveColumnsReady = false;
async function ensureMoveColumns(env) {
  if (moveColumnsReady) return;
  for (const sql of [
    `ALTER TABLE workouts ADD COLUMN prev_date TEXT`,
    `ALTER TABLE workouts ADD COLUMN moved_at TEXT`,
  ]) {
    try { await env.DB.prepare(sql).run(); } catch { /* มีอยู่แล้ว */ }
  }
  moveColumnsReady = true;
}

async function replyUndoMove(env, event, chatId) {
  await ensureMoveColumns(env);
  const last = await env.DB.prepare(
    `SELECT w.id, w.activity, w.logged_date, w.prev_date, m.display_name
       FROM workouts w LEFT JOIN challenge_members m
         ON m.chat_id = w.chat_id AND m.line_user_id = w.line_user_id
      WHERE w.chat_id = ? AND w.prev_date IS NOT NULL
      ORDER BY w.moved_at DESC LIMIT 1`
  ).bind(chatId).first();
  if (!last) {
    return lineReply(env, event.replyToken, "ไม่มีการย้ายวันที่ให้กู้คืนครับ 🤔");
  }
  await env.DB.prepare(
    `UPDATE workouts SET logged_date = ?, prev_date = NULL, moved_at = NULL WHERE id = ?`
  ).bind(last.prev_date, last.id).run();
  return lineReply(env, event.replyToken, [
    `กู้คืนแล้วครับ ↩️`,
    `"${last.activity}"${last.display_name ? " ของ " + last.display_name : ""} กลับไปเป็นวันที่ ${thaiDateText(last.prev_date)} ตามเดิม`,
  ].join("\n"));
}

async function moveLastWorkoutBack(env, event, chatId, userId, opts = {}) {
  await ensureMoveColumns(env);
  const today = bkkToday();
  const { days = 1, quotedMessageId = null, mentionedIds = [] } = opts;
  const targetDate = bkkDateOffset(-Math.max(1, days));

  // มองย้อนหลัง 7 วัน ไม่ใช่เฉพาะวันนี้ — คนมักนึกได้ทีหลังว่าลืมแก้วันของรายการเมื่อวาน
  // เรียงวันล่าสุดก่อน ถ้ามีของวันนี้ก็ยังได้ของวันนี้เหมือนเดิม
  const since = bkkDateOffset(-7);
  const latestOf = (uid) => env.DB.prepare(
    `SELECT w.id, w.activity, w.logged_date, m.display_name
     FROM workouts w LEFT JOIN challenge_members m
       ON m.chat_id = w.chat_id AND m.line_user_id = w.line_user_id
     WHERE w.chat_id = ? AND w.line_user_id = ? AND w.logged_date >= ?
     ORDER BY w.logged_date DESC, w.id DESC LIMIT 1`
  ).bind(chatId, uid, since).first();

  let target = null;

  // 1) reply (quote) มาที่รูปไหน → รายการของรูปนั้น
  if (quotedMessageId) {
    target = await env.DB.prepare(
      `SELECT w.id, w.activity, w.logged_date, m.display_name
       FROM workouts w LEFT JOIN challenge_members m
         ON m.chat_id = w.chat_id AND m.line_user_id = w.line_user_id
       WHERE w.chat_id = ? AND ? IN (w.message_id, w.reply_message_id) LIMIT 1`
    ).bind(chatId, quotedMessageId).first();
  }
  // 2) แท็กชื่อใครไว้ → รายการล่าสุดของคนแรกที่มีเช็คอินวันนี้ (ข้ามแท็กบอทเอง)
  for (const uid of mentionedIds) {
    if (target) break;
    if (uid === userId) continue;
    target = await latestOf(uid);
  }
  // 3) ไม่ได้ระบุใคร → รายการล่าสุดของคนที่พิมพ์
  if (!target) target = await latestOf(userId);

  // ถ้าไม่ได้ reply เจาะจงมา และเจ้าของรายการมีหลายรายการในช่วงนี้ = กำกวม
  // ห้ามเดา — เคยเดาผิดแล้วไปย้ายรายการที่วันถูกอยู่แล้วให้เพี้ยน (25 ส.ค.: ย้ายบาสแทนเดิน)
  if (target && !quotedMessageId) {
    const owner = mentionedIds.find((u) => u !== userId) || userId;
    const options = (await env.DB.prepare(
      `SELECT id, activity, duration_min, logged_date FROM workouts
        WHERE chat_id = ? AND line_user_id = ? AND logged_date >= ?
        ORDER BY logged_date DESC, id DESC LIMIT 5`
    ).bind(chatId, owner, since).all()).results;

    if (options.length > 1) {
      const who = target.display_name ? `ของ ${target.display_name} ` : "";
      return lineReply(env, event.replyToken, [
        `มีหลายรายการ${who}ผมเลยไม่กล้าเดาว่าอันไหนครับ 🤔`,
        "",
        ...options.map((o) => `• ${thaiDateText(o.logged_date)} — ${o.activity}${o.duration_min ? ` ${o.duration_min} นาที` : ""}`),
        "",
        `ให้ reply ที่รูปหรือข้อความของรายการนั้นโดยตรง แล้วพิมพ์คำบอกวันอีกที`,
        `หรือถ้ายังไม่เคยบันทึก พิมพ์ใหม่ทีเดียวจบ เช่น "2 วันที่แล้วเดิน 5 กม."`,
      ].join("\n"));
    }
  }

  if (!target) {
    // reply มาที่ข้อความที่ไม่เคยถูกเช็คอิน (เช่นข้อความที่ผมตอบว่าไม่เข้าใจ) ก็จะมาตกตรงนี้
    // LINE ไม่ให้อ่านเนื้อหาข้อความที่ถูก reply เลยเดาแทนไม่ได้ ต้องให้พิมพ์ใหม่
    const hint = quotedMessageId
      ? `ข้อความที่ reply ไปไม่เคยถูกเช็คอินไว้ เลยไม่มีอะไรให้ย้ายครับ`
      : `ไม่เจอรายการของคุณใน 7 วันที่ผ่านมา`;
    return lineReply(env, event.replyToken, [
      `${hint} 🤔`,
      "",
      `วิธีที่ง่ายที่สุดคือพิมพ์ใหม่ทีเดียวจบ พร้อมวันและตัวเลข เช่น`,
      `  "2 วันที่แล้วเดิน 5 กม. + ไดร์ฟกอล์ฟ 700 แคล"`,
      "",
      `ถ้าเป็นของเพื่อน ให้เจ้าตัวพิมพ์เอง หรือแท็กชื่อเขาแล้วตามด้วยคำบอกวัน`,
    ].join("\n"));
  }
  if (target.logged_date === targetDate) {
    return lineReply(env, event.replyToken,
      `"${target.activity}" ของ ${target.display_name || "คนนี้"} อยู่ที่วันที่ ${thaiDateText(targetDate)} อยู่แล้วครับ 👍`);
  }

  await env.DB.prepare(
    "UPDATE workouts SET logged_date = ?, prev_date = ?, moved_at = ? WHERE id = ?"
  ).bind(targetDate, target.logged_date, new Date().toISOString(), target.id).run();

  const { done, missing } = await getTodayStatus(env, chatId);
  const who = target.display_name ? `ของ ${target.display_name} ` : "";
  const when = days === 1 ? "ของเมื่อวาน" : `ของ ${days} วันที่แล้ว`;
  return lineReply(env, event.replyToken, [
    `ย้าย "${target.activity}" ${who}ไปเป็น${when} (${thaiDateText(targetDate)}) แล้วครับ 📅`,
    "",
    missing.length
      ? `วันนี้เลยยังไม่นับ — เหลืออีก ${missing.length} คนที่ยังไม่ออก`
      : "วันนี้ทุกคนเช็คอินครบแล้ว 🎉",
    "",
    'ย้ายผิดพิมพ์ "ย้ายกลับ" ได้เลย',
  ].join("\n"));
}

async function ensureMember(env, chatId, userId, source) {
  const existing = await env.DB.prepare(
    "SELECT display_name FROM challenge_members WHERE chat_id = ? AND line_user_id = ?"
  ).bind(chatId, userId).first();
  if (existing) {
    await env.DB.prepare(
      "UPDATE challenge_members SET active = 1 WHERE chat_id = ? AND line_user_id = ?"
    ).bind(chatId, userId).run();
    return existing.display_name;
  }
  const name = await fetchDisplayName(env, source);
  await env.DB.prepare(
    "INSERT INTO challenge_members (chat_id, line_user_id, display_name) VALUES (?, ?, ?)"
  ).bind(chatId, userId, name).run();
  return name;
}

async function joinChallenge(env, event, chatId, userId) {
  const name = await ensureMember(env, chatId, userId, event.source);
  const total = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM challenge_members WHERE chat_id = ? AND active = 1"
  ).bind(chatId).first();
  return lineReply(env, event.replyToken,
    `${J.pick(J.JOIN)(name, total.n)}\n\nออกกำลังกายเสร็จส่งรูปมาได้เลยครับ 📸`);
}

async function leaveChallenge(env, event, chatId, userId) {
  await env.DB.prepare(
    "UPDATE challenge_members SET active = 0 WHERE chat_id = ? AND line_user_id = ?"
  ).bind(chatId, userId).run();
  return lineReply(env, event.replyToken, J.pick(J.LEAVE));
}

// รายชื่อคนที่ออก/ยังไม่ออกวันนี้
async function getTodayStatus(env, chatId) {
  const today = bkkToday();
  const rows = (await env.DB.prepare(
    `SELECT m.line_user_id, m.display_name,
            (SELECT COUNT(*) FROM workouts w
              WHERE w.chat_id = m.chat_id AND w.line_user_id = m.line_user_id AND w.logged_date = ?) AS n
     FROM challenge_members m WHERE m.chat_id = ? AND m.active = 1
     ORDER BY m.joined_at`
  ).bind(today, chatId).all()).results;
  return {
    done: rows.filter((r) => r.n > 0),
    missing: rows.filter((r) => !r.n),
  };
}

// จำนวนวันที่ออกกำลังกาย (นับวันที่ไม่ซ้ำ) ตั้งแต่วันที่กำหนด
async function countDaysSince(env, chatId, userId, fromDate) {
  const row = await env.DB.prepare(
    `SELECT COUNT(DISTINCT logged_date) AS n FROM workouts
     WHERE chat_id = ? AND line_user_id = ? AND logged_date >= ?`
  ).bind(chatId, userId, fromDate).first();
  return row?.n || 0;
}

// รายชื่อแบบย่อ กันข้อความยาวเกินในกลุ่มใหญ่
function nameList(rows, max = 6) {
  const names = rows.slice(0, max).map((r) => r.display_name);
  const rest = rows.length - names.length;
  return names.join(", ") + (rest > 0 ? ` และอีก ${rest} คน` : "");
}

// จำนวนวันที่ออกติดต่อกัน (นับถึงวันนี้ หรือเมื่อวานถ้าวันนี้ยังไม่ออก)
async function getStreak(env, chatId, userId) {
  const rows = (await env.DB.prepare(
    `SELECT DISTINCT logged_date FROM workouts
     WHERE chat_id = ? AND line_user_id = ? ORDER BY logged_date DESC LIMIT 400`
  ).bind(chatId, userId).all()).results;
  if (!rows.length) return 0;
  const dates = new Set(rows.map((r) => r.logged_date));
  const start = dates.has(bkkToday()) ? 0 : 1;
  let streak = 0;
  for (let i = start; i < 400; i++) {
    if (!dates.has(bkkDateOffset(-i))) break;
    streak++;
  }
  return streak;
}

async function replyChallengeToday(env, event, chatId) {
  const { done, missing } = await getTodayStatus(env, chatId);
  if (!done.length && !missing.length) {
    return lineReply(env, event.replyToken,
      "ยังไม่มีใครเข้าร่วมชาเลนจ์เลยครับ\nพิมพ์ \"เข้าร่วม\" เพื่อสมัคร (พิมพ์กันคนละครั้ง)");
  }
  return lineReply(env, event.replyToken, todayStatusText(done, missing));
}

function todayStatusText(done, missing, withNudge = false) {
  const lines = [`เช็คชื่อวันนี้ (${thaiDateText(bkkToday())}) 📋`, ""];
  lines.push(`✅ ออกแล้ว ${done.length} คน`);
  if (done.length) lines.push("   " + done.map((m) => m.display_name).join(", "));
  lines.push("");
  if (missing.length) {
    lines.push(`⏳ ยังไม่ออก ${missing.length} คน`);
    lines.push("   " + missing.map((m) => m.display_name).join(", "));
    if (withNudge) lines.push("", `เหลือเวลาอีก ${hoursLeftToday()} ชั่วโมง ส่งรูปมาได้เลย 💪`);
  } else {
    lines.push(J.pick(J.ALL_DONE));
  }
  if (!done.length && missing.length) lines.push("", J.pick(J.NOBODY_YET));
  return lines.join("\n");
}

async function replyLeaderboard(env, event, chatId) {
  const weekStart = bkkDateOffset(-6);
  const rows = (await env.DB.prepare(
    `SELECT m.display_name, m.line_user_id,
            (SELECT COUNT(DISTINCT logged_date) FROM workouts w
              WHERE w.chat_id = m.chat_id AND w.line_user_id = m.line_user_id AND w.logged_date >= ?) AS week_days,
            (SELECT COUNT(DISTINCT logged_date) FROM workouts w
              WHERE w.chat_id = m.chat_id AND w.line_user_id = m.line_user_id) AS total_days
     FROM challenge_members m WHERE m.chat_id = ? AND m.active = 1
     ORDER BY week_days DESC, total_days DESC`
  ).bind(weekStart, chatId).all()).results;

  if (!rows.length) return lineReply(env, event.replyToken, "ยังไม่มีสมาชิกในชาเลนจ์ครับ พิมพ์ \"เข้าร่วม\" ได้เลย");

  const medals = ["🥇", "🥈", "🥉"];
  const lines = ["อันดับ 7 วันล่าสุด 🏆", ""];
  rows.forEach((r, i) => {
    const mark = r.week_days === 0 ? J.pick(J.RANK_TAIL) : medals[i] || `${i + 1}.`;
    lines.push(`${mark} ${r.display_name} — ${r.week_days}/7 วัน (รวม ${r.total_days})`);
  });
  return lineReply(env, event.replyToken, lines.join("\n"));
}

// ลิงก์หน้าสถิติเฉพาะกลุ่มนี้ — กลุ่มอื่นเปิดไม่ได้ เพราะคนละโทเคน
// reset = ออกโทเคนใหม่ ไว้ใช้ตอนลิงก์เก่าหลุดออกไปนอกกลุ่ม
async function replyDashboardLink(env, event, chatId, reset = false) {
  const token = reset ? await resetViewToken(env, chatId) : await getViewToken(env, chatId);
  return lineReply(env, event.replyToken, [
    reset ? "เปลี่ยนลิงก์ใหม่ให้แล้ว 🔄 ลิงก์เก่าใช้ไม่ได้อีกต่อไป" : "หน้าสถิติของกลุ่มนี้ 📊",
    workoutLink(token),
    "",
    "ลิงก์นี้เห็นเฉพาะข้อมูลกลุ่มนี้กลุ่มเดียว กลุ่มอื่นเปิดไม่ได้",
    "เปิดแล้วเบราว์เซอร์จำให้เลย ไม่ต้องใส่รหัสอะไร",
    reset ? "" : "ถ้าลิงก์หลุดออกไปนอกกลุ่ม พิมพ์ \"ลิงก์ใหม่\" เพื่อเปลี่ยนได้",
  ].filter(Boolean).join("\n"));
}

function challengeWelcomeText() {
  return [
    "เปิดโหมดชาเลนจ์ออกกำลังกายแล้วครับ 💪🔥",
    "",
    "ทุกคนในกลุ่มพิมพ์ \"เข้าร่วม\" คนละครั้งเพื่อสมัครก่อนนะครับ (คนเปิดโหมดก็ต้องพิมพ์ด้วยนะ)",
    "จากนั้นออกกำลังกายเสร็จก็ส่งรูปมาได้เลย — บอทอ่านรูปแล้วเช็คอินให้อัตโนมัติ",
    "",
    "ทุกวัน 22:00 ผมจะประกาศว่าใครยังไม่ออก ⏰",
    "อยากดูสถิติเป็นหน้าเว็บ พิมพ์ \"เว็บ\" เดี๋ยวส่งลิงก์ให้",
    "พิมพ์ \"คำสั่ง\" เพื่อดูวิธีใช้ทั้งหมด",
  ].join("\n");
}

// มีคนแท็กบอท — ถ้า reply มาที่รูปด้วย ให้ลองอ่านรูปนั้นให้ ไม่งั้นบอกวิธีใช้
// รวม replyWhenTagged (ออกกำลังกาย) เดิมเข้ากับทางอาหาร — ถูกแท็กต้องตอบเสมอ ไม่ว่าจะเป็นเรื่องไหน
async function replyWhenTaggedUnified(env, event, chatId, userId, user, restText) {
  const quotedId = event.message?.quotedMessageId || event.message?.quotedMessage?.id || null;

  if (quotedId) {
    const img = await fetchLineImage(env, quotedId).catch(() => null);
    if (img) {
      const workout = await geminiWorkout(env, [
        { inline_data: { mime_type: img.mime, data: img.b64 } },
        { text: WORKOUT_IMAGE_PROMPT },
      ]);
      if (workout?.__quota) return lineReply(env, event.replyToken, quotaText());
      if (workout?.is_workout && (workout.has_screen_data || workout.duration_min > 0 || workout.kcal > 0)) {
        return saveWorkoutAndReply(env, event, chatId, userId, workout, "image");
      }
      const food = await geminiEstimate(env, [
        { inline_data: { mime_type: img.mime, data: img.b64 } },
        { text: foodPromptForImage() },
      ]);
      if (food?.__quota) return lineReply(env, event.replyToken, quotaText());
      if (food?.is_food && food.items?.length) {
        return saveMealsAndReply(env, event, user, food, "image");
      }
      const seen = workout?.activity ? `"${String(workout.activity).slice(0, 30)}"` : "รูปนี้";
      return lineReply(env, event.replyToken,
        `อ่านแล้วครับ 👀 ${seen} ยังไม่แน่ใจว่าเป็นอาหารหรือการออกกำลังกายนะ\n\n` +
        `ถ้าเป็นออกกำลังกาย ต้องเป็นหน้าจอสรุปผลที่มีตัวเลข (เวลา/ระยะทาง/หัวใจ)\n` +
        `ถ้าเป็นอาหาร ลองพิมพ์ชื่อเมนูบอกผมแทนได้นะ`);
    }
  }

  if (restText && isHistoryQuestion(restText)) {
    return replyWorkoutHistory(env, event, chatId, userId, parseBackdate(restText).days, userId);
  }

  // แท็กมาพร้อมเล่าว่าออกกำลังกายอะไร — บันทึกให้เลย ไม่ต้องให้พิมพ์ใหม่
  // ("@Yes Cal เมื่อวานเดิน 5 km + ไดร์ฟกอล์ฟ 700 แคล" ต้องจบที่เช็คอิน ไม่ใช่ตอบงง)
  // true เมื่อข้อความมีสัญญาณว่าเป็นเรื่องออกกำลังกาย (คำที่เกี่ยว/มีเลข) แล้วให้ Gemini เช็คจริง
  // แต่ AI ฟันธงว่าไม่ใช่ — เอาไว้กันตอนลงท้ายไม่ให้เผลอไปตอบ "ยังไม่มีรายการให้แก้" กับข้อความ
  // คุยเล่นที่บังเอิญมีตัวเลขติดมา (เช่น "เก่งมากวันนี้ 55 ขำ ๆ") ซึ่งไม่ใช่การแก้ไขมื้ออาหารเลย
  let workoutRejectedByAI = false;
  const tryLogWorkoutTagged = async (candidate) => {
    if (!candidate || candidate.length > 200 || isVagueWorkoutWord(candidate) ||
        !(looksLikeWorkout(candidate) || /\d/.test(candidate))) {
      return null;
    }
    workoutRejectedByAI = true;
    if (isBackdateOnly(candidate)) {
      return moveLastWorkoutBack(env, event, chatId, userId, {
        days: parseBackdate(candidate).days,
        quotedMessageId: quotedId,
        mentionedIds: (event.message?.mention?.mentionees || []).map((m) => m.userId).filter(Boolean),
      });
    }
    const back = parseBackdate(candidate);
    return logWorkoutFromText(
      env, event, chatId, userId, candidate, back.days ? bkkDateOffset(-back.days) : null, true);
  };

  const direct = await tryLogWorkoutTagged(restText);
  if (direct !== null) return direct;

  // ข้อความที่แท็กมาไม่พอจะเช็คอิน — ลองรวมกับข้อความก่อนหน้าที่คนนี้เพิ่งพิมพ์ในห้องนี้เข้าด้วยกัน
  // เผื่อเล่ารายละเอียดแยกเป็นหลายข้อความก่อนมาแท็กปิดท้าย
  // (เจอจริง 27 ส.ค.: "Golf" + "Driving range 2 hr" + "@Yes Cal" คนละข้อความ)
  const buffered = await recentScratch(env, chatId, userId);
  if (buffered.length) {
    const combined = [...buffered, restText].filter(Boolean).join(" ").trim();
    const viaBuffer = await tryLogWorkoutTagged(combined);
    if (viaBuffer !== null) return viaBuffer;
  }

  // ไม่ใช่การออกกำลังกาย — ลองทางอาหาร: รายการใหม่ก่อน แล้วค่อยลองแก้มื้อเก่า
  if (restText && restText.length <= 200) {
    const food = await geminiEstimate(env, [{ text: foodPromptForText(restText) }]);
    if (food?.__quota) return lineReply(env, event.replyToken, quotaText());
    if (food?.is_food && food.items?.length) {
      return saveMealsAndReply(env, event, user, food, "text");
    }
  }
  if (restText && restText.length <= 80 && !workoutRejectedByAI) {
    return tryCorrectRecentMeal(env, event, user, restText, true);
  }

  return lineReply(env, event.replyToken, [
    "เรียกผมเหรอครับ 👀",
    "",
    restText ? `ที่พิมพ์มา ("${restText.slice(0, 40)}") ผมยังไม่เข้าใจว่าจะให้ทำอะไร` : "",
    "อยากให้อ่านรูปไหน — reply ที่รูปนั้นแล้วแท็กผมมาได้เลย 👉📸",
    "หรือพิมพ์ \"คำสั่ง\" ดูว่าผมทำอะไรได้บ้าง",
  ].filter(Boolean).join("\n"));
}

async function replyMembers(env, event, chatId) {
  const rows = (await env.DB.prepare(
    `SELECT display_name FROM challenge_members WHERE chat_id = ? AND active = 1 ORDER BY joined_at`
  ).bind(chatId).all()).results;
  if (!rows.length) {
    return lineReply(env, event.replyToken, "ยังไม่มีใครเข้าร่วมเลยครับ พิมพ์ \"เข้าร่วม\" ได้เลย 💪");
  }
  return lineReply(env, event.replyToken,
    `สมาชิกชาเลนจ์ ${rows.length} คน 👥\n` + rows.map((r, i) => `${i + 1}. ${r.display_name}`).join("\n") +
    `\n\nใครยังไม่ได้สมัครพิมพ์ "เข้าร่วม" · อยากถอนตัวพิมพ์ "ออกจากชาเลนจ์"`);
}

// เรียกเตือนแบบแท็กชื่อเองได้ ไม่ต้องรอ 22:00 (reply ไม่กินโควตาข้อความ)
async function replyNudge(env, event, chatId) {
  const { done, missing } = await getTodayStatus(env, chatId);
  if (!done.length && !missing.length) {
    return lineReply(env, event.replyToken, "ยังไม่มีใครเข้าร่วมชาเลนจ์เลยครับ พิมพ์ \"เข้าร่วม\" ก่อนนะ");
  }
  if (!missing.length) {
    return lineReply(env, event.replyToken, todayStatusText(done, missing));
  }
  const nudge = buildNudge(done, missing);
  return lineReply(env, event.replyToken, nudge.text, nudge.mention);
}


// สร้างข้อความเตือนแบบ @แท็กชื่อ (LINE จะเด้งแจ้งเตือนถึงคนนั้นโดยตรง)
// แท็กต้องอยู่ต้นข้อความ เพราะ index ที่ส่งให้ LINE นับจากตัวอักษรตัวแรก
function buildNudge(done, missing) {
  const tagged = missing.slice(0, 20); // LINE แท็กได้สูงสุด 20 คนต่อข้อความ
  let head = "";
  const mentionees = [];
  for (const m of tagged) {
    const label = "@" + m.display_name;
    mentionees.push({ index: head.length, length: label.length, userId: m.line_user_id });
    head += label + " ";
  }
  // ตัดช่องว่างท้ายแท็กทิ้ง (ตัดท้ายไม่กระทบ index ของแท็กที่อยู่ก่อนหน้า)
  const rest = tagged.length < missing.length ? ` และอีก ${missing.length - tagged.length} คน` : "";
  const text = `${head.trimEnd()}${rest}\n\n${J.pick(J.NUDGE)(hoursLeftToday())}\n\n` + todayStatusText(done, missing);
  return { text, mention: { mentionees } };
}

// เตือนคนที่ยังไม่ออกกำลังกาย — ทวงจริงจัง (แท็กชื่อ) ตอน 22:00 ทุกห้องชาเลนจ์ รวม MCL FOOD ด้วย
// เลือกจาก "มีสมาชิกชาเลนจ์อยู่จริง" แทนคอลัมน์ mode (ดูเหตุผลที่ /api/challenge)
async function pushChallengeReminder(env) {
  const groups = (await env.DB.prepare(
    `SELECT DISTINCT chat_id AS id FROM challenge_members`
  ).all()).results;

  for (const g of groups) {
    const { done, missing } = await getTodayStatus(env, g.id);
    if (!done.length && !missing.length) continue;

    if (!missing.length) {
      await linePush(env, g.id, todayStatusText(done, missing, true))
        .catch((e) => console.error("challenge push fail", e.message));
      continue;
    }
    const nudge = buildNudge(done, missing);
    await linePush(env, g.id, nudge.text, nudge.mention).catch(async (e) => {
      // แท็กไม่ผ่าน (เช่น มีคนออกจากกลุ่มไปแล้ว) → ส่งแบบข้อความธรรมดาแทน
      console.error("mention push failed, falling back", e.message);
      await linePush(env, g.id, todayStatusText(done, missing, true)).catch(() => {});
    });
  }
}

// คนในห้องนี้ที่ตั้งเป้าโปรตีนไว้แล้ว แต่วันนี้ยังกินไม่ถึง — ใช้เตือนตอน 20:00 (MCL FOOD เท่านั้น)
// ไม่ใช้ usersInChat ตรง ๆ เพราะ proteinTarget ต้องใช้ทั้ง target_protein_g และ weight_kg/goal_type
async function proteinShortfallList(env, chatId) {
  const users = await usersInChat(env, chatId);
  const today = bkkToday();
  const out = [];
  for (const u of users) {
    const target = proteinTarget(u);
    if (!target) continue;
    const totals = await getDayTotals(env, u.line_user_id, today);
    const eaten = Math.round(totals.protein_g || 0);
    if (eaten < target) out.push({ display_name: u.display_name, eaten, target });
  }
  return out;
}

// เตือนเบา ๆ ตอน 20:00 เฉพาะ MCL FOOD — ไม่แท็กชื่อ ไม่มีลิสต์คนที่ยังไม่ออก
// (เจ้าของขอแยกเป็น "เตือน" ก่อน แล้วค่อย "ทวง" จริงจังตอน 22:00 พร้อมกับกลุ่มอื่น)
// รวมเตือนโปรตีนที่ยังกินไม่ถึงเป้าไว้ในพุชเดียวกันนี้เลย (เจ้าของขอ "กินโปรตีนให้ถึงต่อวัน")
// — ไม่เพิ่มพุชใหม่แยกต่างหาก เพราะฝั่งแคลอรี่ตั้งใจไม่ push กันเปลืองโควตา ใช้ช่องที่มีอยู่แล้วแทน
// ข้ามทั้งหมดถ้าออกกำลังกายครบแล้วและไม่มีใครขาดโปรตีน กันแจ้งเตือนไปกวนคนที่ทำครบแล้ว
async function pushWorkoutRemindEarly(env, chatId) {
  const { missing } = await getTodayStatus(env, chatId);
  const proteinShort = await proteinShortfallList(env, chatId);
  if (!missing.length && !proteinShort.length) return;

  const lines = [];
  if (missing.length) lines.push(J.pick(J.REMIND_EARLY)(hoursLeftToday()));
  if (proteinShort.length) {
    lines.push(proteinShort
      .map((p) => `🥩 ${p.display_name} วันนี้กินโปรตีนไป ${p.eaten}/${p.target} g — ขาดอีก ${p.target - p.eaten} g`)
      .join("\n"));
  }
  await linePush(env, chatId, lines.join("\n\n"))
    .catch((e) => console.error("workout remind push fail", e.message));
}

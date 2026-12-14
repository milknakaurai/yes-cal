# Yes Cal — ส่งต่องานให้ dev คนถัดไป

วันที่ส่งต่อ: 14 ธ.ค. 2026 · HEAD ตอนส่งต่อ: `d5fb0e0` (branch `claude/line-calorie-tracker-jmgcyz`)
เทส `node scripts/e2e-test.mjs` ผ่าน 264/264 ข้อ

**อ่านไฟล์นี้ก่อนทำอะไรต่อ แล้วค่อยไปอ่าน `README.md` (คู่มือผู้ใช้/คำสั่งทั้งหมด) กับ `CLAUDE.md`
(ประวัติบั๊ก/เหตุผลการออกแบบแบบละเอียดทุกจุด — สำคัญมาก อย่าข้าม มีกับดักที่เคยพังมาแล้วหลายรอบ)**
ไฟล์นี้มีไว้แค่สรุปสถานะ ณ ตอนส่งไม้ต่อ ไม่ได้แทนที่สองไฟล์นั้น

## ระบบคืออะไร

LINE bot ภาษาไทย 2 โหมดในตัวเดียว รันบน Cloudflare Worker + D1 + Gemini
- **โหมดแคลอรี่** — นับแคล/โปรตีนจากข้อความและรูปอาหาร
- **โหมดชาเลนจ์** — เช็คอินออกกำลังกาย + ทวงตอน 22:00 ไทย
Production: `https://yes-cal.sales-a5c.workers.dev` · `DASHBOARD_KEY=yescal2569`

## ใครใช้งานจริงตอนนี้ (เช็คจาก D1 ล่าสุด)

เหลือ **Milk** กับ **Charlie:P** เป็นหลัก ใช้ทั้งกลุ่ม **MCL FOOD** (โหมดแคลอรี่ + เชื่อมนาฬิกา Whoop/Fitbit)
และกลุ่มชาเลนจ์ของทั้งคู่เอง (`C2012f8fff5c9eae60dac6f63cb27c1ae`)
คนอื่นที่เคยอยู่ในระบบ (Erk, Peach, Jenny T., Po, Laimon, Lek 🐲, Pream, tum, Wisith, แม่/Som Nakaurai)
เงียบไปหมดแล้วเป็นสัปดาห์ถึงเป็นเดือน — เจ้าของ (Milk) ตัดสินใจเก็บระบบไว้ใช้แค่ 2 คนนี้พอ

## งานค้างที่สำคัญที่สุดตอนนี้ — ยังไม่เสร็จ

เจ้าของสั่งว่า **"เอากลุ่มอื่นออกหมดเลย"** แล้วยืนยันภายหลังว่า **"เก็บแค่กลุ่ม 2"** (กลุ่มชาเลนจ์ของ Milk+Charlie เอง)
แปลว่าต้องเอาออก 3 กลุ่มนี้ — **เช็ค D1 แล้ว (14 ธ.ค.) ยังไม่มีกลุ่มไหนถูกเอาออกเลยสักกลุ่ม** (ยังอยู่ครบใน `chat_targets`):

| # | กลุ่ม | chatId |
|---|---|---|
| 1 | Lai & Kids | `Ca3b51fbcc1a11ed286f1eb4eca997a35` |
| 3 | กลุ่ม Lek 🐲 / Pream / tum | `Cf4bd21b140c2cbf685cddf1bc96907c0` |
| 4 | กลุ่มครอบครัว (Som Nakaurai / แอ้ Inter) | `Cd7c205cfba8ba51753907bfd242a87ae` |

**ห้ามเอากลุ่ม #2 ออก** — `C2012f8fff5c9eae60dac6f63cb27c1ae` คือกลุ่มชาเลนจ์ของ Milk+Charlie เอง เจ้าของสั่งเก็บไว้ชัดเจนแล้ว

Endpoint ทำเสร็จและ deploy แล้ว (`/api/leave-group?key=<DASHBOARD_KEY>&chatId=<id>` — ดูรายละเอียดใน `CLAUDE.md`
หัวข้อ "ให้บอทออกจากกลุ่ม/ห้องที่เลิกใช้แล้ว") **แต่ยังไม่มีใครกดลิงก์จริง** เพราะ session ของ Claude
เข้าถึง `*.workers.dev` ตรง ๆ ไม่ได้ (เครือข่ายถูกบล็อกไว้) ต้องให้เจ้าของเปิดลิงก์เอง หรือ dev คนถัดไป
ที่มี network access ยิง request เอง — เปิดแล้วควรเห็น `{"ok":true,"left":"<chatId>","type":"group"}`

ลิงก์ (ใส่ key ไว้ให้แล้ว ไม่ต้องแก้):
```
https://yes-cal.sales-a5c.workers.dev/api/leave-group?key=yescal2569&chatId=Ca3b51fbcc1a11ed286f1eb4eca997a35
https://yes-cal.sales-a5c.workers.dev/api/leave-group?key=yescal2569&chatId=Cf4bd21b140c2cbf685cddf1bc96907c0
https://yes-cal.sales-a5c.workers.dev/api/leave-group?key=yescal2569&chatId=Cd7c205cfba8ba51753907bfd242a87ae
```
ทำครบแล้วเช็คยืนยันด้วย query นี้ (ควรเหลือแถวเดียวคือกลุ่ม #2):
```sql
SELECT id, type, mode FROM chat_targets WHERE id IN (
  'Ca3b51fbcc1a11ed286f1eb4eca997a35','C2012f8fff5c9eae60dac6f63cb27c1ae',
  'Cf4bd21b140c2cbf685cddf1bc96907c0','Cd7c205cfba8ba51753907bfd242a87ae'
);
```
**หมายเหตุ:** endpoint นี้ลบแค่แถว `chat_targets` (เลิกทวง/เลิกขึ้นหน้าเว็บ) ไม่ได้ลบ `workouts`/`meals`/
`challenge_members`/`chat_people` ของกลุ่มนั้น ตั้งใจเก็บไว้เป็นประวัติ — ถ้าเจ้าของอยากลบข้อมูลจริง ๆ ด้วย
ต้องถามแยกต่างหากก่อน ห้ามลบเองโดยไม่ถาม (มีกำกับไว้ใน `CLAUDE.md` แล้ว)

## เหตุการณ์สำคัญที่เพิ่งแก้ไปในช่วงนี้ (เผื่อเจอซ้ำ)

รายละเอียดเต็มอยู่ใน `CLAUDE.md` แต่สรุปเร็ว ๆ ให้:

1. **บอทตอบ "มีปัญหาชั่วคราว" ทุกข้อความรวด** — สาเหตุคือฟังก์ชัน "จำ" เล็ก ๆ (`rememberChatTarget`
   ฯลฯ ที่รันก่อนแทบทุกข้อความ) พังแล้วลากทั้งข้อความลงไปด้วย แก้แล้วด้วยการห่อ try/catch ให้พังเงียบ ๆ
   และสร้างตาราง `error_log` เก็บ error จริงไว้ย้อนดูได้ (Cloudflare ไม่เก็บ console.error ให้)
   เช็คได้ที่ `/api/health` field `recent_errors`
2. **บั๊กร้ายแรงที่เจ้าของเจอเอง**: พิมพ์ "ซิงก์" (sync นาฬิกา) คนเดียวไปกวาด sync ให้ทุกคนในระบบทั้งหมด
   ทุกครั้ง (ไม่ได้กรองเฉพาะคนพิมพ์) ทำให้ยิง query D1 เปลืองมาก — แก้แล้ว ตอนนี้กรองเฉพาะคนพิมพ์
   + มี cooldown 30 วิ/คน (cron ที่ sync ทุก 3 ชม. ยังตั้งใจ sync ทุกคนเหมือนเดิม ไม่ใช่บั๊ก)
3. เพิ่ม `/api/leave-group` (ดูหัวข้อด้านบน)

## ข้อควรระวังหลัก (ย่อจาก CLAUDE.md — อ่านตัวเต็มก่อนแก้โค้ด)

- ทำงานบน branch `claude/line-calorie-tracker-jmgcyz` เท่านั้น, commit + push ทุกครั้ง, ห้าม commit secret
- รัน `node scripts/e2e-test.mjs` ก่อน deploy ทุกครั้ง (จำลอง D1 ด้วย SQLite ในหน่วยความจำ)
- ฟังก์ชัน "จำ" ตัวใหม่ (ถ้ามี) ต้องห่อ try/catch ไม่ให้พังลากฟีเจอร์หลัก ยกเว้นฟังก์ชันที่กันข้อมูลรั่วข้ามห้อง
  (เช่น `usersInChat`/`chatMembers`) ห้ามกลืน error ทิ้งเงียบ ๆ
- โหมดแคลอรี่/ชาเลนจ์ต้องแยกข้อมูลตามห้องแชทเสมอ อย่าใช้ `getAllUsers()` ตอบในแชท
- เครือข่ายของ Claude session (ถ้าใช้ Claude ทำงานต่อ) เข้าถึง `*.workers.dev` / `api.cloudflare.com`
  ไม่ได้ถ้า environment ตั้งเป็น Trusted — ต้องให้เจ้าของเปลี่ยนเป็น Full/Custom หรือให้เจ้าของกดลิงก์เอง

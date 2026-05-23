# oilkiss

เว็บแอปแสดงราคาน้ำมันโลกและสิงคโปร์/เอเชียแบบเรียลไทม์ พร้อมแจ้งเตือนราคาผ่าน Telegram

A zero-dependency Node.js webapp showing live world & Singapore/Asia oil prices, with Telegram price-move alerts.

## ราคาที่แสดง
- **โลก:** WTI Crude, Brent Crude, RBOB Gasoline, Natural Gas
- **สิงคโปร์/เอเชีย:** Brent (เกณฑ์อ้างอิงหลัก) + Heating Oil/Gasoil

ข้อมูลจาก Yahoo Finance (ไม่ต้องใช้ API key)

## การแจ้งเตือน Telegram
ส่งข้อความเมื่อราคาขึ้นหรือลงเกิน threshold (ดีฟอลต์ ±1% เทียบราคาปิดวันก่อน) เช็คทุก 5 นาที, cooldown 6 ชม. ต่อ symbol

## รันบนเครื่อง (local)
```bash
npm start          # หรือ: node server.js
# เปิด http://localhost:3000  (หรือกำหนด PORT=3737 node server.js)
```
สำหรับการแจ้งเตือน: คัดลอก `alerts.example.json` เป็น `alerts.json` แล้วใส่ bot token + chat id

## รันบน cloud (Koyeb / Render / Fly.io ฯลฯ)
- Build/run: `npm start`
- ตั้งค่า Environment Variables (อย่า commit token):
  - `TELEGRAM_BOT_TOKEN` — bot token จาก @BotFather
  - `TELEGRAM_CHAT_ID` — chat id ของกลุ่ม/แชต
  - (ออปชัน) `ALERT_THRESHOLD_PCT`, `ALERT_COOLDOWN_HOURS`, `ALERT_CHECK_INTERVAL_MIN`, `ALERT_WATCH_SYMBOLS`
  - (ออปชัน) `CRON_SECRET` — ป้องกัน endpoint `/api/cron/check` (ดูด้านล่าง)
- แพลตฟอร์มจะกำหนด `PORT` ให้เอง (โค้ดอ่าน `process.env.PORT`)

## free host ที่ sleep (เช่น Render free)
host ฟรีที่หลับเมื่อไม่มี traffic จะทำให้ `setInterval` ของ alert loop หยุด แก้ด้วย external cron
(เช่น [cron-job.org](https://cron-job.org)) ยิง `GET /api/cron/check` ทุก ~10 นาที — ทั้งปลุก service
และสั่งเช็ค/ส่ง alert แทน setInterval
- ตั้ง `CRON_SECRET` ใน env แล้วเรียก `https://<app>/api/cron/check?key=<CRON_SECRET>`
- ไม่ตั้ง secret ก็เรียกได้เลย: `https://<app>/api/cron/check`

## API
- `GET /api/prices` — ราคาทั้งหมด (JSON)
- `GET /api/alerts/status` — สถานะการแจ้งเตือน
- `GET /api/alerts/test` — ส่งข้อความทดสอบไป Telegram
- `GET /api/cron/check` — สั่งเช็คราคา + ส่ง alert ทันที (สำหรับ external cron)

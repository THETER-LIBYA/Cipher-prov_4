# CIPHER X PRO

منصة تداول احترافية متكاملة متعددة المستخدمين (Next.js 15 + TypeScript + Supabase PostgreSQL) تدعم **التداول التجريبي المعزول (Paper Trading)** و**التداول الحقيقي المتحقق (Live Trading)** عبر منصتي **Binance** و**MEXC** (Spot & Futures)، مع نظام اشتراكات وأكواد تفعيل مجزّأة (Hashed)، ومحرك خلفي مستمر 24/7 بقفل موزع ذري، ولوحة إدارة مركزية مستقلة على المسار `/admin`.

---

## المعمارية والضمانات الإنتاجية

- **عزل تام بين Paper و Live:**
  - محافظ وجداول وإعدادات منفصلة (`cx_wallets` / `cx_paper_trades` / `cx_bot_settings` مقابل `cx_live_settings` / `cx_live_positions` / `cx_live_orders` / `cx_live_account_snapshots`).
  - لا يُرسل أي أمر تداول حقيقي إلا بعد التفعيل الصريح لوضع `LIVE` واجتياز فحص الاستعداد الإلزامي (Fail-Closed Pre-Flight Check).
- **فحص استعداد صارم مغلق الفشل (Fail-Closed Live Pre-Flight):**
  - التحقق من اشتراك نشط وصلاحية `allowLive`، عدم وجود إيقاف طارئ، تشفير مفاتيح API، وصول فعلي للمنصة مع نجاح جلب الأرصدة والمراكز والأوامر المفتوحة وسعر السوق وحداثة الطوابع الزمنية.
- **إغلاق ومزامنة متحققان (Verified Close & Atomic SL/TP Sync):**
  - دعم حالات المراكز `OPEN` و`CLOSING` و`PARTIALLY_CLOSED` و`CLOSED` و`CLOSE_FAILED` و`EMERGENCY` و`LIQUIDATED`.
  - لا يُسجَّل المركز `CLOSED` إلا بعد تأكيد التنفيذ الفعلي وتصفير الكمية على المنصة.
  - تثبيت أمر `STOP_MARKET` الجديد بالكمية المتبقية الكاملة قبل إلغاء أمر `SL` القديم أثناء الإغلاق الجزئي أو الامتلاء الجزئي، مع إغلاق طارئ فوري عند تعذر الحماية.
- **عزل مصادر بيانات المنصات (Binance / MEXC Isolation):**
  - جلب الشموع، الأسعار، دفتر الأوامر، أحجام 24 ساعة، ومعدلات التمويل حصرياً من المنصة النشطة دون أي Fallback صامت إلى منصة أخرى.
  - بيئة `Testnet` مدعومة رسمياً عبر **Binance Futures / Spot Testnet**؛ بينما تعمل `MEXC` عند تفعيل `isTestnet` بوضع **`read-only-public-feed`** لقراءة السوق العام فقط مع حظر الطلبات الخاصة بصورة مغلقة.
- **قفل موزع ذري للعامل الخلفي (Distributed Fencing Lock):**
  - إدارة تنسيق العامل الخلفي في PostgreSQL عبر 5 دوال `SECURITY DEFINER` مزودة بـ `fencing_token` لمنع تضارب العمليات بين أكثر من حاوية أو خادم.
- **تشفير مفاتيح المنصات وتدوير المفاتيح:**
  - تشفير `AES-256-GCM` باستخدام `EXCHANGE_SECRETS_KEY` (إلزامي عند تشغيل التداول الحقيقي في الإنتاج) مع دعم `EXCHANGE_SECRETS_KEY_VERSION` و`EXCHANGE_SECRETS_PREVIOUS_KEY` لإعادة التشفير التلقائي دون انقطاع.

---

## هيكلة مجلدات المشروع (فصل الواجهة عن الخلفية)

- **`frontend/` — ملفات الواجهة الأمامية (UI & Client):**
  - `frontend/components/`: جميع مكونات التداول ولوحة الإدارة (`CipherXApp.tsx`, `WalletAutoTab.tsx`, `SignalsTab.tsx`, `MarketTab.tsx`, `ChartTab.tsx`, `PerformanceTab.tsx`, `LiveTradingPanel.tsx`, `SettingsTab.tsx`, `admin/AdminDashboard.tsx`, ...).
  - `frontend/client/`: محرك السوق على المتصفح، المنسّقات، التصدير، التخزين المحلي (`IndexedDB`) وخطافات PWA.
  - `frontend/hooks/` و`frontend/utils.ts`: الخطافات المساعدة وأدوات التنسيق.
- **`backend/` — ملفات الخلفية والعامل (Server & Worker):**
  - `backend/server/`: مستودعات البيانات (`repository.ts`, `platform-repo.ts`)، محرك التداول الحقيقي والمحرك الخلفي (`live-engine.ts`, `background-engine.ts`)، الحماية والتحقق (`auth-guard.ts`, `live-execution-guard.ts`, `portfolio-guard.ts`)، التشفير (`crypto-vault.ts`)، خدمة الإدارة والاشتراكات، ومحولات المنصات (`adapters/`).
  - `backend/worker.ts`: عملية العامل المستقل 24/7 (`npm run worker`).
- **`shared/` — المحرك الكمي والأنواع المشتركة:**
  - `shared/cx-engine/`: المؤشرات، تحليل SMC، تدفق الأوامر، حسابات التخطيط، Backtest، التحليلات، والأنواع المشتركة.
- **`app/` — مسارات Next.js 15 App Router:**
  - `app/page.tsx` و`app/admin/page.tsx`: نقاط الدخول للواجهة ولوحة الإدارة.
  - `app/api/**`: جميع نقاط نهاية API الخلفية.
- **`supabase/schema.sql`:**
  - ملف SQL واحد موحّد ونهائي جاهز للتشغيل المباشر في أي مشروع Supabase جديد.

---

## التشغيل والإعداد خطوة بخطوة

### 1. تثبيت الاعتماديات

```bash
npm install
```

### 2. إعداد المتغيرات البيئية (`.env.local` أو بيئة النشر)

انسخ `.env.example` إلى `.env.local` واضبط القيم المطلوبة:

| المتغير | الوصف | الحالة في الإنتاج |
| --- | --- | --- |
| `APP_URL` | عنوان التطبيق المنشور (`https://...`) | موصى به |
| `NEXT_PUBLIC_SUPABASE_URL` | رابط مشروع Supabase | إلزامي للتخزين المركزي |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | مفتاح Supabase العام (`anon`) | إلزامي مع Supabase |
| `SUPABASE_SERVICE_ROLE_KEY` | مفتاح الخدمة (`service_role`) | **إلزامي في الإنتاج** |
| `REQUIRE_DISTRIBUTED_LOCK` | فرض القفل الموزع لـ Supabase (`true`/`false`) | مفعّل تلقائياً في الإنتاج |
| `SESSION_SECRET` | مفتاح توقيع جلسات المستخدمين والإدارة (`HMAC-SHA256`) | **إلزامي في الإنتاج** |
| `EXCHANGE_SECRETS_KEY` | مفتاح تشفير مفاتيح API (`32+` حرف أو Hex-64) — مطلوب قبل تفعيل LIVE | مطلوب للتداول الحقيقي |
| `EXCHANGE_SECRETS_KEY_VERSION` | رقم نسخة مفتاح التشفير الحالية (افتراضي `"1"`) | اختياري |
| `EXCHANGE_SECRETS_PREVIOUS_KEY` | مفاتيح التشفير السابقة مفصولة بفاصلة أثناء التدوير | اختياري |
| `ADMIN_PASSCODE` | كلمة مرور ثابتة للوحة الإدارة (أو اتركه فارغاً للتهيئة عبر واجهة `/admin`) | موصى به |
| `ADMIN_BOOTSTRAP_TOKEN` | رمز التهيئة الأولي لإنشاء كلمة مرور المشرف أول مرة | عند عدم تعيين `ADMIN_PASSCODE` |
| `INITIAL_ADMIN_USER_IDS` | قائمة معرّفات مستخدمين تُمنح دور `admin` تلقائياً | اختياري |
| `NEXT_PUBLIC_VAPID_PUBLIC_KEY` | المفتاح العام لإشعارات Web Push | اختياري |
| `VAPID_PRIVATE_KEY` | المفتاح الخاص لإشعارات Web Push | اختياري |
| `VAPID_SUBJECT` | بريد التعريف لإشعارات VAPID (مثل `mailto:admin@cipherxpro.local`) | اختياري |

---

### 3. إعداد قاعدة بيانات Supabase (`supabase/schema.sql`)

افتح **Supabase SQL Editor** ونفّذ محتوى الملف `supabase/schema.sql` بالكامل (يدعم إعادة التشغيل المتكرر بأمان تام — Idempotent).

ينشئ السكربت ويتحقق من:
- **24 جدولاً أساسياً:**
  - التداول التجريبي والمحرك: `cx_wallets`, `cx_wallet_ledger`, `cx_paper_trades`, `cx_bot_settings`, `cx_notifications`, `cx_push_subscriptions`, `cx_signals`, `cx_engine_state`, `cx_engine_logs`, `cx_signal_analytics`, `cx_strategy_weights`.
  - المنصة والاشتراكات والتداول الحقيقي والأمان: `cx_profiles`, `cx_subscription_plans`, `cx_activation_codes`, `cx_subscriptions`, `cx_activation_events`, `cx_exchange_connections`, `cx_live_settings`, `cx_live_account_snapshots`, `cx_live_positions`, `cx_live_orders`, `cx_payment_records`, `cx_audit_logs`, `cx_worker_locks`.
- **سياسات Row Level Security (RLS)** لجميع الجداول.
- **5 دوال ذرية (`SECURITY DEFINER`) مقصورة على `service_role`:**
  1. `cx_apply_wallet_op(...)` — عمليات المحفظة التجريبية الذرية مع Idempotency.
  2. `cx_acquire_worker_lock(p_lock_key, p_owner_id, p_ttl_ms)` — استئجار القفل الموزع مع `fencing_token`.
  3. `cx_renew_worker_lock(p_lock_key, p_owner_id, p_ttl_ms, p_fencing_token)` — تجديد المهلة.
  4. `cx_release_worker_lock(p_lock_key, p_owner_id, p_fencing_token)` — تحرير القفل.
  5. `cx_verify_worker_lock(p_lock_key, p_owner_id, p_fencing_token)` — التحقق من حيازة القفل.

يمكنك فحص جاهزية الجداول والدوال مباشرة من تبويب **الإعدادات** في التطبيق أو عبر `GET /api/supabase/status`.

---

### 4. التشغيل والنشر على خادم واحد (Next.js / Vercel)

يعمل التطبيق بالكامل على **خادم واحد موحّد** (`app/` + `app/api/*` + الواجهة)، بحيث يمكنك نشره مباشرة على **Vercel** أو تشغيله محلياً عبر Node.js دون فصل الواجهة عن الخلفية:

```bash
npm run dev       # تشغيل خادم Next.js الموحّد على المنفذ 3000
npm run build     # بناء الإنتاج الموحّد
npm run start     # تشغيل خادم الإنتاج على المنفذ 3000
```

> **ملاحظة اختيارية للعامل الخلفي المستقل والاختبارات:** يتطلب تشغيل `npm run worker` أو `bun test` وجود [Bun](https://bun.sh) مثبتاً على النظام (بينما لا يحتاج خادم Next.js الرئيسي أو النشر على Vercel إلى Bun).

---

## لوحة الإدارة المركزية (`/admin`)

توفر `/admin` لوحة إدارة معزولة تماماً عن حسابات المتداولين، محمية بملف تعريف `HttpOnly` خاص بالإدارة ومعدل محاولات (`Rate Limiting`) وسجل تدقيق:

1. **النظرة العامة والمراقبة (`overview`):** مؤشرات المستخدمين، الاشتراكات، الصفقات الحقيقية، المنصات المربوطة، الإيراد الموثق، حالة العامل الخلفي، حالة Supabase، وأحدث الأحداث الحرجة.
2. **إدارة المستخدمين (`users`):** بحث وتصفية وترتيب، عرض ملف تفصيلي شامل (المنصات، الاشتراكات، أحداث التفعيل، المراكز والأوامر للقراءة فقط، المدفوعات، سجلات التدقيق)، تعليق/تفعيل/حظر، تمديد الاشتراك، تغيير الباقة، وإبطال جلسات الأجهزة. *(لا يسمح بتعديل أرصدة المنصات الحقيقية بأي حال)*.
3. **الباقات والاشتراكات (`plans`):** إنشاء وتحرير باقات الاشتراك وتحديد صلاحيات `Paper / Live / AutoTrade / EarlyEntry / Analytics / Notifications` والمنصات المسموحة وحدود الأجهزة والاستراتيجيات.
4. **أكواد التفعيل (`codes`):** توليد أكواد فردية أو دفعات (حتى 200 كود) بأنواع (`paid`, `trial`, `free`, `vip`, `custom`)؛ تُعرض الأكواد الأصلية **مرة واحدة فقط عند الإنشاء** وتُخزن مجزأة (`SHA-256`)، مع دعم الإلغاء، التعليق، التفعيل، التمديد، إعادة التوليد، الحذف، والتصدير إلى CSV.
5. **التحليلات (`analytics`):** توزيع المشتركين والأكواد والعملات الأكثر تداولاً في الوضع الحقيقي.
6. **المالية والإيرادات (`finance`):** احتساب الإيراد من السجلات المدفوعة الموثقة فقط (`Paid`) واستبعاد الأكواد المجانية والترويجية (`$0`)، مع تسجيل الدفعات اليدوية.
7. **سجل التدقيق الأمني (`audit`):** تتبع كل عمليات الدخول والتداول وإجراءات المشرف مع التصفية حسب المستخدم أو الإجراء.
8. **أمان الإدارة (`security`):** تدوير كلمة مرور لوحة الإدارة وتجديد الجلسة (عند عدم إدارتها عبر `ADMIN_PASSCODE`).

### أول تسجيل دخول إلى `/admin`

- إذا كان `ADMIN_PASSCODE` محدداً في البيئة: استخدمه مباشرة للدخول.
- إذا لم يكن محدداً: في الزيارة الأولى ستظهر شاشة التهيئة الأولى؛ استخدم قيمة `ADMIN_BOOTSTRAP_TOKEN` (أو الرمز المولد تلقائياً على الخادم في `.data/admin-bootstrap.token`) لتعيين كلمة مرور الإدارة الأولى.

---

## PWA والعمل دون اتصال

- التطبيق مهيأ كـ **Progressive Web App** عبر `app/manifest.ts` و`public/sw.js` مع أيقونات متكاملة ودعم إشعارات Push.
- يتجاوز `sw.js` مسارات `/api/*` كلياً لضمان عدم تخزين بيانات التداول الحقيقي أو الإدارة مؤقتاً، بينما يحفظ البيانات المرجعية محلياً عبر `IndexedDB` في `frontend/client/offline-store.ts`.

---

## الاختبارات والتحقق من الجودة

```bash
bun test             # تشغيل جميع مجموعات الاختبارات (بما فيها اختبارات PostgreSQL عبر PGlite)
npx tsc --noEmit     # فحص أنواع TypeScript الصارم
npm run lint         # فحص ESLint على كامل المشروع
npm run build        # التحقق من بناء الإنتاج الكامل لـ Next.js
```

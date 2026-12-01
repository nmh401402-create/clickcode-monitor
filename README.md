# ClickCode Monitor — סוכן ניטור

רץ ב-GitHub Actions כל 5 דקות (גם כשהמחשב כבוי). לא מעיר את Render מעבר ל-`/health` אחד.

## מה הוא עושה
- בודק: האתר, Render (נפילה, האטה, התעוררות), Supabase, תיבות IMAP (לפי התראות פתוחות), הודעות נכנסות, דפי הסטטוס של Vercel/Supabase/Resend.
- קודים: איחור (מעל 20 שניות), "הגיע ולא נמסר" (אצלנו), "לא הגיעה הודעה" (חברת תקשורת/משרד החינוך), לקוח שפסק לקבל קודים.
- הודעות בלי בעלים (נשמרו אבל לא מופיעות בפורטל של אף לקוח): התראה עם כמות ושעות, ושורה בדוחות. ההתראה נשלחת כבר בבדיקה הראשונה, ובודקת את מה שהגיע מאז הבדיקה הקודמת (עד 24 שעות), בלי הודעת "חזר לתקין".
- שים לב (נמדד 30/11/2026): למרות התזמון של כל 5 דקות, GitHub הריץ בפועל בערך כל 7 שעות (עד 12).
- התראה מיידית בנפילה חמורה (טלגרם + מייל), הודעת "חזר לתקין", דוח יומי 19:00, דוח שבועי חמישי 22:00.
- בטלגרם אפשר לשלוח: `מצב` / `היום` / `שבוע`.
- לא שומר ולא מדפיס קודים, מספרי טלפון או סיסמאות.

## מה לא נמדד עדיין
הצלחת ההזרקה בתוך אתר משרד החינוך (שלב 2, עם גרסת התוסף הבאה).

## התקנה (פעם אחת — מי שמבצע: בעל הפרויקט)
1. Supabase → SQL Editor: להריץ את `backend/26_otp_events.sql`.
2. לפרסם את השרת עם הקוד החדש (דחיפה ל-main).
3. טלגרם: לדבר עם `@BotFather`, `/newbot`, לשמור את ה-token. לשלוח לבוט הודעה כלשהי, ואז לפתוח בדפדפן
   `https://api.telegram.org/bot<TOKEN>/getUpdates` ולמצוא `"chat":{"id":...}` — זה ה-CHAT_ID.
4. ריפו חדש ב-GitHub (מומלץ ציבורי, כדי ש-Actions יהיה חינם), להעתיק אליו את תוכן התיקייה הזו.
5. Settings → Secrets and variables → Actions → להוסיף:
   `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `RESEND_API_KEY`, `ALERT_EMAIL_TO`.
6. Actions → clickcode-monitor → Run workflow, ולוודא שמגיעה הודעה.

בריפו פרטי: להחליף `LISTEN_SECONDS` ל-`'0'` ולשנות את ה-cron ל-`*/20` (בגלל מכסת הדקות החינמית). אז תשובות הבוט יתעכבו.

## בדיקה מקומית בלי לשלוח כלום
`SUPABASE_URL=... SUPABASE_SERVICE_KEY=... node src/main.js --dry` (מדפיס למסך בלבד).

## הרצה ב-Supabase (במקום התזמון של GitHub)
הקוד זהה: `src/runner.js` משותף. `src/edge.js` היא הכניסה של Supabase.

1. בניית קובץ אחד להדבקה (מתוך `monitoring/`):
   `../node_modules/.bin/esbuild supabase/functions/monitor/index.ts --bundle --format=esm --platform=neutral --charset=utf8 --outfile=supabase/dist/monitor.js`
2. Supabase → Edge Functions → פונקציה חדשה בעורך, בשם `monitor`, להדביק את הקובץ, ולכבות **Verify JWT**.
3. Edge Functions → Secrets: `MONITOR_SECRET` (אקראי, לפחות 24 תווים: אותיות/ספרות), `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `RESEND_API_KEY`, `ALERT_EMAIL_TO`.
4. SQL Editor: להריץ את `supabase/schedule.sql` צעד אחר צעד.
5. אחרי שרואים הרצות תקינות: ב-`.github/workflows/monitor.yml` של ריפו הניטור לשנות ל-`node src/main.js --watchdog`. את זה לעשות מיד אחרי צעד 3 ב-SQL, כי אחרי חיבור הכפתורים GitHub לא יכול לקרוא מהטלגרם.

ביטול: `select cron.unschedule('clickcode-monitor');`, קריאה עם `?action=unset`, והחזרת פקודת ה-workflow.
מגבלה: לפונקציה יש 2 שניות מעבד. במדידה מקומית (30/11-01/12/2026) עד כ-30 אלף הודעות זה נכנס בקושי בדוח; ב-60 אלף הדוח השבועי חורג.


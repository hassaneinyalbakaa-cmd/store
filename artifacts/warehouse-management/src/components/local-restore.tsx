import { useState } from 'react';
import { Button, Notice } from '@/components/ui';

type RestorePreview = {
  filename: string;
  backup_date: string;
  date_source: 'snapshot' | 'file_modified';
  size_bytes: number;
  schema_version: number;
  warehouses: number;
  items: number;
  integrity: 'ok';
};

declare global {
  interface Window {
    warehouseDesktop?: {
      initialize: (password: string) => Promise<boolean>;
      previewRestore: () => Promise<RestorePreview | null>;
      restore: (confirmation: string) => Promise<{ cancelled?: boolean; restored?: boolean }>;
    };
  }
}

export function LocalRestore() {
  const [preview, setPreview] = useState<RestorePreview | null>(null);
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const desktop = window.warehouseDesktop;
  if (!desktop) return null;

  async function choose() {
    setBusy(true); setError(''); setPreview(null); setConfirmation('');
    try { setPreview(await desktop!.previewRestore()); }
    catch (err) { setError(err instanceof Error ? err.message : 'تعذر فحص النسخة.'); }
    finally { setBusy(false); }
  }
  async function restore() {
    setBusy(true); setError('');
    try {
      const result = await desktop!.restore(confirmation);
      if (!result.cancelled && !result.restored) {
        setPreview(null); setConfirmation('');
        setError('لم تكتمل الاستعادة. أعد معاينة النسخة قبل المحاولة مجددًا.');
      }
    } catch (err) { setError(err instanceof Error ? err.message : 'تعذرت الاستعادة.'); }
    finally { setBusy(false); }
  }

  return <section className="space-y-4 rounded-lg border border-border bg-card p-5" aria-label="استعادة نسخة محلية">
    <h2 className="text-lg font-bold">استعادة بيانات هذا الجهاز</h2>
    <p className="text-sm leading-6 text-muted-foreground">
      للمدير فقط: اختر نسخة SQLite لفحص سلامتها وإصدارها قبل الاستبدال. لا تتغير أي بيانات أو نسخ في Replit.
      ستُحفظ نسخة أمان تلقائيًا في مجلد backups قبل الاستعادة.
    </p>
    <Button variant="secondary" testId="button-preview-local-restore" onClick={choose} disabled={busy}>
      {busy ? 'جارٍ تنفيذ العملية...' : 'اختيار نسخة وفحصها'}
    </Button>
    {error && <Notice tone="error">{error}</Notice>}
    {preview && <div className="space-y-4" aria-live="polite">
      <dl className="grid gap-3 text-sm sm:grid-cols-2">
        <div><dt className="text-muted-foreground">ملف النسخة</dt><dd className="break-all">{preview.filename}</dd></div>
        <div><dt className="text-muted-foreground">{preview.date_source === 'snapshot' ? 'تاريخ إنشاء النسخة' : 'آخر تعديل للملف (تاريخ الإنشاء غير مسجل)'}</dt><dd>{new Date(preview.backup_date).toLocaleString('ar')}</dd></div>
        <div><dt className="text-muted-foreground">الحجم</dt><dd>{(preview.size_bytes / 1024 / 1024).toFixed(2)} MB</dd></div>
        <div><dt className="text-muted-foreground">إصدار القاعدة</dt><dd>{preview.schema_version} — متوافق</dd></div>
        <div><dt className="text-muted-foreground">فحص السلامة والترابط</dt><dd>اجتاز الفحص</dd></div>
        <div><dt className="text-muted-foreground">محتوى النسخة</dt><dd>{preview.warehouses} مخزن / {preview.items} صنف</dd></div>
      </dl>
      <Notice tone="info">ستفقد التغييرات الأحدث من النسخة في القاعدة النشطة، وتبقى محفوظة في نسخة الأمان.
        سيُعاد تشغيل الخدمة وتسجيل خروجك؛ استخدم كلمة مرور حساب مدير موجود في النسخة المستعادة.
        لا تغلق البرنامج أثناء الاستعادة. تنتهي صلاحية المعاينة بعد ساعة.</Notice>
      <label className="block space-y-2 text-sm">
        <span>للتأكيد اكتب: استبدال بيانات الجهاز</span>
        <input className="block w-full rounded-md border border-border bg-background p-3"
          value={confirmation} onChange={event => setConfirmation(event.target.value)}
          disabled={busy} autoComplete="off" data-testid="input-restore-confirmation" />
      </label>
      <div className="flex gap-3">
        <Button testId="button-confirm-local-restore" onClick={restore} disabled={busy || confirmation !== 'استبدال بيانات الجهاز'}>استعادة واستبدال البيانات</Button>
        <Button variant="ghost" testId="button-cancel-local-restore" onClick={() => { setPreview(null); setConfirmation(''); }} disabled={busy}>إلغاء</Button>
      </div>
    </div>}
  </section>;
}

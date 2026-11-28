'use client';

import React from 'react';
import { Download, Share, Smartphone, WifiOff } from 'lucide-react';
import { fmtDt } from '@/frontend/client/formatters';
import { useOnlineStatus, usePWAInstall } from '@/frontend/client/use-pwa';
import NeonModal from './NeonModal';

export function PWAInstallButton() {
  const { isInstalled, canPrompt, promptInstall, showIOSGuide, setShowIOSGuide, isIOS } =
    usePWAInstall();

  if (isInstalled) return null;

  return (
    <>
      <button
        type="button"
        onClick={promptInstall}
        className="modebtn"
        style={{
          borderColor: canPrompt ? 'rgba(0, 229, 255, 0.72)' : 'rgba(0, 229, 255, 0.34)',
          background: canPrompt
            ? 'linear-gradient(135deg, rgba(0, 229, 255, 0.22), rgba(0, 120, 220, 0.16))'
            : 'rgba(8, 22, 48, 0.76)',
          boxShadow: canPrompt ? '0 0 14px rgba(0, 229, 255, 0.24)' : undefined,
        }}
        title="تثبيت التطبيق على الجهاز"
      >
        <Download size={14} />
        <span className="hidden sm:inline">تثبيت التطبيق</span>
      </button>

      <NeonModal
        open={showIOSGuide}
        onClose={() => setShowIOSGuide(false)}
        title="تثبيت CIPHER X PRO على جهازك"
        subtitle="تجربة تطبيق أصلية سريعة مع دعم الإشعارات والوضع غير المتصل"
        icon={<Smartphone size={18} />}
        tone="cyan"
        maxWidth={440}
        footer={
          <button type="button" className="btn pri" onClick={() => setShowIOSGuide(false)}>
            فهمت
          </button>
        }
      >
        {isIOS ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="tile">
              <div className="l">الخطوة 1</div>
              <div style={{ fontSize: 13, marginTop: 3 }}>
                اضغط على أيقونة المشاركة <Share size={13} style={{ display: 'inline', color: 'var(--cyan)' }} /> في شريط Safari بالأسفل.
              </div>
            </div>
            <div className="tile">
              <div className="l">الخطوة 2</div>
              <div style={{ fontSize: 13, marginTop: 3 }}>
                اختر <strong style={{ color: 'var(--cyan)' }}>«إضافة إلى الشاشة الرئيسية» (Add to Home Screen)</strong>.
              </div>
            </div>
            <div className="tile">
              <div className="l">الخطوة 3</div>
              <div style={{ fontSize: 13, marginTop: 3 }}>
                افتح التطبيق من الشاشة الرئيسية لتفعيل إشعارات Push الفورية.
              </div>
            </div>
          </div>
        ) : (
          <div className="card cx-card-cyan" style={{ marginBottom: 0 }}>
            <div style={{ fontSize: 13.5, lineHeight: 1.85, color: 'var(--tx)' }}>
              يمكنك تثبيت التطبيق من شريط العنوان في المتصفح (أيقونة التثبيت) أو من قائمة المتصفح ←{' '}
              <strong style={{ color: 'var(--cyan)' }}>تثبيت التطبيق (Install App)</strong> للعمل كتطبيق مستقل على الهاتف والكمبيوتر.
            </div>
          </div>
        )}
      </NeonModal>
    </>
  );
}

export function OfflineBanner({ lastUpdatedAt }: { lastUpdatedAt: string | null }) {
  const online = useOnlineStatus();
  if (online) return null;

  return (
    <div
      className="card cx-card-gold"
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
        marginTop: 10,
        marginBottom: 4,
        padding: '10px 14px',
        flexWrap: 'wrap',
      }}
    >
      <div className="row" style={{ gap: 8, color: '#ffe58f' }}>
        <WifiOff size={16} />
        <span style={{ fontSize: 12.5 }}>
          <b>وضع عدم الاتصال (Offline):</b> يتم عرض آخر البيانات المحفوظة محلياً.
        </span>
      </div>
      <span className="num gold" style={{ fontSize: 11.5 }}>
        {lastUpdatedAt ? `آخر تحديث: ${fmtDt(lastUpdatedAt)}` : 'لا توجد لقطة محفوظة بعد'}
      </span>
    </div>
  );
}

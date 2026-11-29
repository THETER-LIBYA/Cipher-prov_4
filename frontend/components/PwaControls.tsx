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
        title="Install App on Device"
      >
        <Download size={14} />
        <span className="hidden sm:inline">Install App</span>
      </button>

      <NeonModal
        open={showIOSGuide}
        onClose={() => setShowIOSGuide(false)}
        title="Install CIPHER X PRO on Your Device"
        subtitle="Fast native-like experience with instant push notifications and offline support"
        icon={<Smartphone size={18} />}
        tone="cyan"
        maxWidth={440}
        footer={
          <button type="button" className="btn pri" onClick={() => setShowIOSGuide(false)}>
            Got It
          </button>
        }
      >
        {isIOS ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="tile">
              <div className="l">Step 1</div>
              <div style={{ fontSize: 13, marginTop: 3 }}>
                Tap the Share icon <Share size={13} style={{ display: 'inline', color: 'var(--cyan)' }} /> in the Safari bottom bar.
              </div>
            </div>
            <div className="tile">
              <div className="l">Step 2</div>
              <div style={{ fontSize: 13, marginTop: 3 }}>
                Select <strong style={{ color: 'var(--cyan)' }}>Add to Home Screen</strong>.
              </div>
            </div>
            <div className="tile">
              <div className="l">Step 3</div>
              <div style={{ fontSize: 13, marginTop: 3 }}>
                Launch the app from your Home Screen to enable instant Push alerts.
              </div>
            </div>
          </div>
        ) : (
          <div className="card cx-card-cyan" style={{ marginBottom: 0 }}>
            <div style={{ fontSize: 13.5, lineHeight: 1.85, color: 'var(--tx)' }}>
              You can install the app from your browser address bar (Install icon) or browser menu{' '}
              <strong style={{ color: 'var(--cyan)' }}>Install App</strong> to run as a standalone app on mobile and desktop.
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
          <b>Offline Mode:</b> Showing the latest locally cached snapshot.
        </span>
      </div>
      <span className="num gold" style={{ fontSize: 11.5 }}>
        {lastUpdatedAt ? `Last update: ${fmtDt(lastUpdatedAt)}` : 'No cached snapshot yet'}
      </span>
    </div>
  );
}

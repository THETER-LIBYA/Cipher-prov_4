'use client';

import React, { useEffect } from 'react';
import { AlertTriangle, RefreshCw, RotateCcw } from 'lucide-react';

export default function AppError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error('[CIPHER X PRO] Client error boundary caught:', error);
  }, [error]);

  const handleResetCacheAndReload = async () => {
    try {
      if (typeof window !== 'undefined') {
        window.localStorage.removeItem('cxp.signals.v1');
        window.localStorage.removeItem('cxp.settings.v1');
        if ('indexedDB' in window) {
          await new Promise<void>((resolve) => {
            try {
              const req = window.indexedDB.deleteDatabase('cipher-x-pro-offline');
              req.onsuccess = () => resolve();
              req.onerror = () => resolve();
              req.onblocked = () => resolve();
            } catch {
              resolve();
            }
          });
        }
        window.location.reload();
      }
    } catch {
      reset();
    }
  };

  return (
    <div
      style={{
        minHeight: '100vh',
        display: 'grid',
        placeItems: 'center',
        padding: 20,
        background: '#020614',
        color: '#e6f0ff',
      }}
    >
      <div
        className="card cx-card-red"
        style={{ maxWidth: 460, width: '100%', padding: 22, textAlign: 'center' }}
      >
        <div
          style={{
            width: 52,
            height: 52,
            borderRadius: '50%',
            display: 'grid',
            placeItems: 'center',
            margin: '0 auto 12px',
            background: 'rgba(255, 45, 85, 0.14)',
            border: '1px solid rgba(255, 45, 85, 0.45)',
          }}
        >
          <AlertTriangle size={24} color="#ff5e7a" />
        </div>
        <h2 style={{ margin: '0 0 8px', fontSize: 18 }}>CIPHER X PRO — Display Recovery</h2>
        <p className="hint" style={{ marginBottom: 16, lineHeight: 1.6 }}>
          A temporary rendering issue occurred while syncing market data. Your account, settings, and
          positions on the server are unaffected.
        </p>
        <div className="row" style={{ justifyContent: 'center', gap: 10, flexWrap: 'wrap' }}>
          <button type="button" className="btn pri sm" onClick={() => reset()}>
            <RefreshCw size={14} />
            <span>Retry View</span>
          </button>
          <button type="button" className="btn sm red" onClick={handleResetCacheAndReload}>
            <RotateCcw size={14} />
            <span>Clear Local Cache & Reload</span>
          </button>
        </div>
      </div>
    </div>
  );
}

'use client';

import React, { useEffect } from 'react';
import { AlertTriangle, RefreshCw, RotateCcw } from 'lucide-react';

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error('[CIPHER X PRO] Global error boundary caught:', error);
  }, [error]);

  const handleResetCacheAndReload = () => {
    try {
      if (typeof window !== 'undefined') {
        window.localStorage.removeItem('cxp.signals.v1');
        window.localStorage.removeItem('cxp.settings.v1');
        window.location.reload();
      }
    } catch {
      reset();
    }
  };

  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: '100vh',
          display: 'grid',
          placeItems: 'center',
          padding: 20,
          background: '#020614',
          color: '#e6f0ff',
          fontFamily: 'system-ui, -apple-system, sans-serif',
        }}
      >
        <div
          style={{
            maxWidth: 460,
            width: '100%',
            padding: 24,
            borderRadius: 16,
            background: '#081229',
            border: '1px solid rgba(255, 45, 85, 0.45)',
            textAlign: 'center',
          }}
        >
          <AlertTriangle size={28} color="#ff5e7a" style={{ margin: '0 auto 12px' }} />
          <h2 style={{ margin: '0 0 8px', fontSize: 18 }}>CIPHER X PRO — Recovery</h2>
          <p style={{ margin: '0 0 18px', fontSize: 13.5, color: '#a8c0e0', lineHeight: 1.6 }}>
            A client-side error occurred while loading the terminal. Your server account and open
            positions remain intact.
          </p>
          <div style={{ display: 'flex', justifyContent: 'center', gap: 10, flexWrap: 'wrap' }}>
            <button
              type="button"
              onClick={() => reset()}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '9px 14px',
                borderRadius: 10,
                border: '1px solid rgba(0, 229, 255, 0.5)',
                background: 'rgba(0, 229, 255, 0.14)',
                color: '#fff',
                cursor: 'pointer',
              }}
            >
              <RefreshCw size={14} />
              <span>Retry</span>
            </button>
            <button
              type="button"
              onClick={handleResetCacheAndReload}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '9px 14px',
                borderRadius: 10,
                border: '1px solid rgba(255, 45, 85, 0.5)',
                background: 'rgba(255, 45, 85, 0.16)',
                color: '#fff',
                cursor: 'pointer',
              }}
            >
              <RotateCcw size={14} />
              <span>Clear Cache & Reload</span>
            </button>
          </div>
        </div>
      </body>
    </html>
  );
}

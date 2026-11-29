'use client';

import React, { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Link2,
  RefreshCw,
  ShieldAlert,
  Trash2,
  Unplug,
} from 'lucide-react';
import type {
  ExchangeConnectionPublic,
  ExchangeId,
  ExchangeMarketType,
} from '@/shared/cx-engine/types';
import { fmtDt } from '@/frontend/client/formatters';
import NeonModal from './NeonModal';

interface ExchangeConnectionsCardProps {
  connections: ExchangeConnectionPublic[];
  allowedExchanges: ExchangeId[];
  allowLive: boolean;
  activeConnectionId: string | null;
  onRefreshLive: () => Promise<void>;
  onSelectActiveConnection?: (connectionId: string) => Promise<void>;
  onToast: (msg: string, kind?: 'long' | 'short' | 'bad' | 'info') => void;
}

const STATUS_LABEL: Record<string, { label: string; cls: string }> = {
  CONNECTED: { label: 'Connected', cls: 'b-open' },
  CONNECTING: { label: 'Connecting', cls: 'b-good' },
  NOT_CONNECTED: { label: 'Disconnected', cls: 'b-watch' },
  CONNECTION_ERROR: { label: 'Connection Error', cls: 'b-pend' },
  API_INVALID: { label: 'Invalid API Key', cls: 'b-short' },
  PERMISSION_ERROR: { label: 'Permission Error', cls: 'b-short' },
};

export default function ExchangeConnectionsCard({
  connections,
  allowedExchanges,
  allowLive,
  activeConnectionId,
  onRefreshLive,
  onSelectActiveConnection,
  onToast,
}: ExchangeConnectionsCardProps) {
  const [exchange, setExchange] = useState<ExchangeId>('binance');
  const [marketType, setMarketType] = useState<ExchangeMarketType>('futures');
  const [isTestnet, setIsTestnet] = useState(false);
  const [label, setLabel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [apiSecret, setApiSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [testBanner, setTestBanner] = useState<{ ok: boolean; msg: string; warning?: string | null } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const exchangePermitted = allowedExchanges.includes(exchange);

  const handleTestOrSave = async (action: 'test_connection' | 'save_connection') => {
    if (!apiKey.trim() || !apiSecret.trim()) {
      onToast('Enter API Key and Secret Key first', 'bad');
      return;
    }
    setBusy(true);
    setTestBanner(null);
    try {
      const res = await fetch('/api/exchanges', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action,
          exchange,
          marketType,
          isTestnet: exchange === 'binance' ? isTestnet : false,
          label: label.trim() || undefined,
          apiKey: apiKey.trim(),
          apiSecret: apiSecret.trim(),
        }),
      });
      const json = await res.json();
      const tr = json.testResult;
      if (json.ok) {
        const msg =
          action === 'test_connection'
            ? `Verified: ${exchange.toUpperCase()} (${marketType.toUpperCase()})`
            : `Encrypted and saved ${exchange.toUpperCase()} connection ✔`;
        setTestBanner({ ok: true, msg, warning: tr?.permissions?.warning });
        onToast(msg, 'info');
        if (action === 'save_connection') {
          setApiKey('');
          setApiSecret('');
          setLabel('');
        }
        await onRefreshLive();
      } else {
        const errMsg = json.error || tr?.error || 'Exchange connection failed';
        setTestBanner({ ok: false, msg: errMsg, warning: tr?.permissions?.warning });
        onToast(errMsg, 'bad');
      }
    } catch {
      onToast('Unable to reach exchange server', 'bad');
    } finally {
      setBusy(false);
    }
  };

  const handleRetest = async (connId: string) => {
    setBusy(true);
    try {
      const res = await fetch('/api/exchanges', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'retest_connection', connectionId: connId }),
      });
      const json = await res.json();
      if (json.ok) {
        onToast('Connection verified & synced ✔', 'info');
      } else {
        onToast(json.error || 'Connection re-test failed', 'bad');
      }
      await onRefreshLive();
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async (connId: string) => {
    setBusy(true);
    try {
      const res = await fetch('/api/exchanges', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'disconnect', connectionId: connId }),
      });
      const json = await res.json();
      setConfirmDeleteId(null);
      if (json.ok) {
        onToast('Exchange disconnected and encrypted keys wiped', 'info');
        await onRefreshLive();
      } else {
        onToast(json.error || 'Failed to disconnect', 'bad');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card cx-card-cyan">
      <div className="row sb wrap" style={{ marginBottom: 8 }}>
        <div className="row">
          <Link2 size={17} color="var(--cyan)" />
          <h3 style={{ margin: 0 }}>Official Exchange Connections (Binance & MEXC)</h3>
        </div>
        <span className={`b ${allowLive ? 'b-open' : 'b-watch'}`}>
          {allowLive ? 'Live Trading Enabled' : 'Live Trading Not Included in Plan'}
        </span>
      </div>

      <p className="hint" style={{ marginBottom: 10 }}>
        API keys are encrypted server-side using AES-256-GCM, never stored in the browser or localStorage, and never revealed after saving. Always keep Withdraw permission disabled.
      </p>

      {/* New / Update Exchange Form */}
      <div className="grid g3" style={{ gap: 8 }}>
        <div>
          <label className="f" style={{ marginTop: 0 }}>Exchange</label>
          <select value={exchange} onChange={(e) => setExchange(e.target.value as ExchangeId)}>
            <option value="binance">Binance (Official REST)</option>
            <option value="mexc">MEXC (Official REST)</option>
          </select>
        </div>
        <div>
          <label className="f" style={{ marginTop: 0 }}>Market Type</label>
          <select value={marketType} onChange={(e) => setMarketType(e.target.value as ExchangeMarketType)}>
            <option value="futures">Futures</option>
            <option value="spot">Spot</option>
          </select>
        </div>
        <div>
          <label className="f" style={{ marginTop: 0 }}>Label (Optional)</label>
          <input
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder={`${exchange.toUpperCase()} ${marketType.toUpperCase()}`}
            style={{ direction: 'ltr', textAlign: 'left' }}
          />
        </div>
      </div>

      {exchange === 'binance' && (
        <div className="tog" style={{ borderBottom: 0, paddingBottom: 2 }}>
          <div>
            <b>Binance Testnet Environment (Risk-Free Testing)</b>
            <div className="hint">Clearly labeled and never treated as real funds</div>
          </div>
          <div className={`sw ${isTestnet ? 'on' : ''}`} onClick={() => setIsTestnet((v) => !v)} />
        </div>
      )}

      {exchange === 'mexc' && (
        <div className="warn" style={{ marginTop: 6 }}>
          MEXC Note: Connects strictly to the official production API (Spot v3 / Contract v1); MEXC does not provide a trading Testnet (public market feeds are read-only; use Binance Testnet for risk-free live order testing).
        </div>
      )}

      {!exchangePermitted && (
        <div className="warn" style={{ marginTop: 6 }}>
          Your current subscription plan does not allow {exchange.toUpperCase()} connections. Upgrade or select an allowed exchange.
        </div>
      )}

      <div className="grid g2" style={{ gap: 8, marginTop: 8 }}>
        <div>
          <label className="f" style={{ marginTop: 0 }}>API Key</label>
          <input
            type="password"
            autoComplete="off"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder="Enter API Key"
          />
        </div>
        <div>
          <label className="f" style={{ marginTop: 0 }}>API Secret</label>
          <input
            type="password"
            autoComplete="off"
            value={apiSecret}
            onChange={(e) => setApiSecret(e.target.value)}
            placeholder="Enter Secret Key"
          />
        </div>
      </div>

      {testBanner && (
        <div
          className="warn"
          style={{
            marginTop: 10,
            borderColor: testBanner.ok ? 'rgba(0,255,136,0.45)' : 'rgba(255,45,85,0.45)',
            color: testBanner.ok ? 'var(--green)' : '#ff9eb0',
            background: testBanner.ok ? 'rgba(0,255,136,0.08)' : 'rgba(255,45,85,0.08)',
          }}
        >
          <div className="row" style={{ gap: 6 }}>
            {testBanner.ok ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />}
            <span>{testBanner.msg}</span>
          </div>
          {testBanner.warning && (
            <div style={{ marginTop: 4, color: 'var(--gold)', fontSize: 11.5 }}>{testBanner.warning}</div>
          )}
        </div>
      )}

      <div className="row wrap" style={{ marginTop: 10, gap: 8 }}>
        <button
          type="button"
          className="btn sm"
          disabled={busy || !exchangePermitted}
          onClick={() => handleTestOrSave('test_connection')}
        >
          <RefreshCw size={13} />
          <span>{busy ? 'Testing…' : 'TEST CONNECTION'}</span>
        </button>
        <button
          type="button"
          className="btn sm pri"
          disabled={busy || !exchangePermitted}
          onClick={() => handleTestOrSave('save_connection')}
        >
          <CheckCircle2 size={13} />
          <span>SAVE CONNECTION (Encrypt & Store)</span>
        </button>
      </div>

      {/* Saved Connections List */}
      <div className="sep" style={{ marginTop: 14 }} />
      <h3 style={{ fontSize: 12.5, marginBottom: 8 }}>
        Connected Accounts ({connections.length})
      </h3>

      {connections.length === 0 ? (
        <div className="empty" style={{ padding: 12 }}>
          No exchange accounts connected yet.
        </div>
      ) : (
        <div className="grid" style={{ gap: 8 }}>
          {connections.map((c) => {
            const st = STATUS_LABEL[c.status] || { label: c.status, cls: 'b-watch' };
            const isActive = activeConnectionId === c.id;
            return (
              <div
                key={c.id}
                className="tile"
                style={{
                  padding: 10,
                  borderColor: isActive ? 'var(--cyan)' : 'var(--bd)',
                }}
              >
                <div className="row sb wrap" style={{ gap: 6 }}>
                  <div className="row wrap" style={{ gap: 6 }}>
                    <b style={{ fontSize: 13 }}>{c.label}</b>
                    <span className={`b ${st.cls}`}>{st.label}</span>
                    {c.isTestnet && <span className="b b-pend">TESTNET</span>}
                    {isActive && <span className="b b-strong">Active Account</span>}
                  </div>
                  <span className="num dim" style={{ fontSize: 11.5 }}>
                    {c.apiKeyMasked}
                  </span>
                </div>

                <div className="row wrap hint" style={{ marginTop: 6, gap: 10, fontSize: 11 }}>
                  <span>Read: {c.permissions.canRead ? 'Yes' : 'No'}</span>
                  <span>Trade: {c.permissions.canTrade ? 'Yes' : 'No'}</span>
                  <span style={{ color: c.permissions.canWithdraw ? 'var(--red)' : 'var(--green)' }}>
                    Withdraw: {c.permissions.canWithdraw ? 'Enabled (Risk!)' : 'Disabled (Safe)'}
                  </span>
                  {c.lastConnectedAt && <span>Last sync: {fmtDt(c.lastConnectedAt)}</span>}
                </div>

                {c.permissions.warning && (
                  <div className="warn" style={{ marginTop: 6, fontSize: 11.5 }}>
                    <ShieldAlert size={13} style={{ display: 'inline', marginInlineEnd: 4 }} />
                    {c.permissions.warning}
                  </div>
                )}
                {c.lastError && (
                  <div className="hint neg" style={{ marginTop: 4 }}>
                    Last error: {c.lastError}
                  </div>
                )}

                <div className="row wrap" style={{ marginTop: 8, gap: 6 }}>
                  {onSelectActiveConnection && !isActive && c.status === 'CONNECTED' && (
                    <button
                      type="button"
                      className="btn sm green"
                      disabled={busy}
                      onClick={() => onSelectActiveConnection(c.id)}
                    >
                      Set as Active Live Account
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn sm"
                    disabled={busy}
                    onClick={() => handleRetest(c.id)}
                  >
                    <RefreshCw size={12} />
                    <span>RE-TEST</span>
                  </button>
                  <button
                    type="button"
                    className="btn sm red"
                    disabled={busy}
                    onClick={() => setConfirmDeleteId(c.id)}
                  >
                    <Unplug size={12} />
                    <span>DISCONNECT</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <NeonModal
        open={Boolean(confirmDeleteId)}
        onClose={() => setConfirmDeleteId(null)}
        title="Confirm Disconnect & Wipe Keys"
        subtitle="The encrypted API Key and Secret will be permanently deleted from the server"
        icon={<ShieldAlert size={19} />}
        tone="red"
        maxWidth={420}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setConfirmDeleteId(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn red"
              disabled={busy || !confirmDeleteId}
              onClick={() => confirmDeleteId && handleDisconnect(confirmDeleteId)}
            >
              <Trash2 size={14} />
              <span>Disconnect & Delete</span>
            </button>
          </>
        }
      >
        <div className="card cx-card-red" style={{ marginBottom: 0, padding: 12 }}>
          <div className="hint" style={{ color: '#ffd5de' }}>
            Once disconnected, the engine will no longer send new orders to this exchange until you reconnect it.
          </div>
        </div>
      </NeonModal>
    </div>
  );
}

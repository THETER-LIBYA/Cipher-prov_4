'use client';

import React, { useState } from 'react';
import { Bell, BellRing, CheckCheck, Send, ShieldAlert, Sparkles, X } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import type { AppNotification } from '@/shared/cx-engine/types';
import { fmtAgo } from '@/frontend/client/formatters';
import { subscribeWebPush, unsubscribeWebPush } from '@/frontend/client/use-pwa';

interface NotificationsDrawerProps {
  open: boolean;
  onClose: () => void;
  notifications: AppNotification[];
  pushSubscribed: boolean;
  onPushChange: (subscribed: boolean) => void;
  onMarkAllRead: () => Promise<void>;
  onTestPush: () => Promise<void>;
}

const EVENT_LABELS: Record<string, string> = {
  SIGNAL_NEW: 'New Signal',
  TRADE_OPEN: 'Trade Open',
  TRADE_CLOSE: 'Trade Close',
  TP_HIT: 'TP Hit',
  SL_HIT: 'SL Hit',
  LIQ_WARNING: 'Liquidation Risk',
  LIQUIDATED: 'Liquidated',
  ENGINE_ERROR: 'Engine Error',
  TRADE_REJECTED: 'Guard Rejected',
  EMERGENCY_STOP: 'Emergency Stop',
  FUNDING: 'Funding Fee',
  INFO: 'Alert',
};

export default function NotificationsDrawer({
  open,
  onClose,
  notifications,
  pushSubscribed,
  onPushChange,
  onMarkAllRead,
  onTestPush,
}: NotificationsDrawerProps) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  const handleTogglePush = async () => {
    setBusy(true);
    setMsg('');
    try {
      if (pushSubscribed) {
        await unsubscribeWebPush();
        onPushChange(false);
        setMsg('Push notifications unsubscribed.');
      } else {
        const res = await subscribeWebPush();
        if (res.ok) {
          onPushChange(true);
          setMsg('Background push notifications enabled ✔');
        } else {
          setMsg(res.error || 'Unable to enable push notifications');
        }
      }
    } finally {
      setBusy(false);
    }
  };

  const unreadCount = notifications.filter((n) => !n.isRead).length;

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16 }}
          className="cx-drawer-backdrop"
          style={{ display: 'flex', justifyContent: 'flex-end' }}
          onClick={onClose}
        >
          <motion.div
            initial={{ x: 34, opacity: 0 }}
            animate={{ x: 0, opacity: 1 }}
            exit={{ x: 34, opacity: 0 }}
            transition={{ duration: 0.18, ease: 'easeOut' }}
            style={{
              width: 'min(440px, 100vw)',
              height: '100%',
              background: 'linear-gradient(180deg, #06132b 0%, #020816 100%)',
              borderInlineStart: '1.5px solid rgba(0, 229, 255, 0.45)',
              boxShadow: '0 0 42px rgba(0, 229, 255, 0.18)',
              padding: 16,
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
              overflowY: 'auto',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header */}
            <div className="row sb" style={{ paddingBottom: 8, borderBottom: '1px solid rgba(0,229,255,0.16)' }}>
              <div className="row" style={{ gap: 10 }}>
                <div className="cx-modal-icon cx-modal-icon-cyan">
                  <Bell size={18} />
                </div>
                <div>
                  <div style={{ color: '#f4f9ff', fontWeight: 800, fontSize: 15 }}>
                    Notifications & Alerts Center
                  </div>
                  <div className="hint" style={{ margin: 0 }}>
                    {unreadCount > 0 ? `${unreadCount} unread alert${unreadCount === 1 ? '' : 's'}` : 'All alerts read'}
                  </div>
                </div>
              </div>
              <button type="button" className="cx-icon-btn" onClick={onClose} aria-label="Close">
                <X size={16} />
              </button>
            </div>

            {/* Web Push Control Card */}
            <div className="card cx-card-cyan" style={{ marginBottom: 0 }}>
              <div className="row sb wrap" style={{ gap: 10 }}>
                <div style={{ flex: 1, minWidth: 180 }}>
                  <div className="row" style={{ gap: 6, marginBottom: 3 }}>
                    <Sparkles size={14} color="var(--cyan)" />
                    <strong style={{ fontSize: 13 }}>Instant Push Notifications</strong>
                  </div>
                  <div className="hint">
                    Delivered even when the app is closed: trade opens/closes, targets, stop losses, and critical alerts.
                  </div>
                </div>
                <button
                  type="button"
                  className={`btn sm ${pushSubscribed ? 'red' : 'green'}`}
                  disabled={busy}
                  onClick={handleTogglePush}
                >
                  <BellRing size={14} />
                  <span>{pushSubscribed ? 'Disable Push' : 'Enable Push'}</span>
                </button>
              </div>
              <div className="row wrap" style={{ marginTop: 10, gap: 8 }}>
                <button type="button" className="btn sm pri" onClick={onTestPush} style={{ flex: 1 }}>
                  <Send size={13} />
                  <span>Test Alert</span>
                </button>
                <button type="button" className="btn sm" onClick={onMarkAllRead} style={{ flex: 1 }}>
                  <CheckCheck size={13} />
                  <span>Mark All Read</span>
                </button>
              </div>
              {msg && (
                <div
                  className="hint"
                  style={{
                    color: 'var(--cyan)',
                    marginTop: 8,
                    padding: '6px 10px',
                    borderRadius: 10,
                    background: 'rgba(0,229,255,0.08)',
                    border: '1px solid rgba(0,229,255,0.24)',
                  }}
                >
                  {msg}
                </div>
              )}
            </div>

            {/* Notifications List */}
            {notifications.length === 0 ? (
              <div className="card cx-card-purple empty" style={{ marginBottom: 0 }}>
                <ShieldAlert size={22} color="var(--purple)" style={{ margin: '0 auto 8px' }} />
                <div>No notifications recorded yet.</div>
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {notifications.map((n) => {
                  const toneCls =
                    n.severity === 'danger'
                      ? 'cx-card-red'
                      : n.severity === 'success'
                        ? 'cx-card-green'
                        : n.severity === 'warning'
                          ? 'cx-card-gold'
                          : 'cx-card-cyan';
                  const badgeCls =
                    n.severity === 'danger'
                      ? 'b-short'
                      : n.severity === 'success'
                        ? 'b-open'
                        : n.severity === 'warning'
                          ? 'b-pend'
                          : 'b-good';
                  return (
                    <div
                      key={n.id}
                      className={`card ${toneCls}`}
                      style={{
                        marginBottom: 0,
                        padding: 12,
                        opacity: n.isRead ? 0.72 : 1,
                      }}
                    >
                      <div className="row sb">
                        <span className={`b ${badgeCls}`}>
                          {EVENT_LABELS[n.eventType] || n.eventType}
                        </span>
                        <span className="hint num">{fmtAgo(n.createdAt)}</span>
                      </div>
                      <div style={{ fontWeight: 700, marginTop: 6, fontSize: 13.5, color: '#f4f9ff' }}>
                        {n.title}
                      </div>
                      <div className="hint" style={{ color: 'var(--tx2)', marginTop: 3 }}>
                        {n.body}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

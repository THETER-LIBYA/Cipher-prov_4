'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  BarChart3,
  Bell,
  CheckCircle2,
  ChevronDown,
  Clock,
  Coins,
  Cpu,
  LineChart,
  Menu,
  Server,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Wallet,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import { motion } from 'motion/react';
import { MODES } from '@/shared/cx-engine/analyzer';
import type {
  AppNotification,
  BotSettings,
  EngineLogEntry,
  EqualAllocationPlan,
  ExchangeConnectionPublic,
  LiveAccountSnapshot,
  LiveOrderRecord,
  LivePositionRecord,
  LiveTradingSettings,
  PaperPosition,
  PaperWallet,
  PublicTelegramActivationConfig,
  WalletLedgerEntry,
  WorkerStatusRecord,
} from '@/shared/cx-engine/types';
import type { LivePreFlightReport } from '@/backend/server/live-execution-guard';
import type { ResolvedAccessState } from '@/backend/server/subscription-service';
import { getClientEngine, type ToastItem } from '@/frontend/client/market-engine';
import {
  loadOfflineSnapshot,
  saveOfflineSnapshot,
  type OfflineMarketSummary,
} from '@/frontend/client/offline-store';
import {
  checkWebPushSubscribed,
  syncExistingWebPushSubscription,
  useOnlineStatus,
} from '@/frontend/client/use-pwa';
import ActivationGate from './ActivationGate';
import ChartTab from './ChartTab';
import MarketTab from './MarketTab';
import NeonModal from './NeonModal';
import NotificationsDrawer from './NotificationsDrawer';
import PerformanceTab from './PerformanceTab';
import { OfflineBanner, PWAInstallButton } from './PwaControls';
import SettingsTab from './SettingsTab';
import SignalsTab from './SignalsTab';
import WalletAutoTab from './WalletAutoTab';

type TabKey = 'signals' | 'market' | 'chart' | 'wallet' | 'perf' | 'settings';

function getBrowserDeviceId(): string {
  if (typeof window === 'undefined') return 'web-device';
  try {
    const key = 'cx_device_id';
    let id = window.localStorage.getItem(key);
    if (!id) {
      id = `dev-${Math.random().toString(36).slice(2, 10)}`;
      window.localStorage.setItem(key, id);
    }
    return id;
  } catch {
    return 'web-device';
  }
}

function CipherBrandMark() {
  return (
    <svg
      width="34"
      height="34"
      viewBox="0 0 40 40"
      fill="none"
      aria-hidden="true"
      style={{ flexShrink: 0, filter: 'drop-shadow(0 0 10px rgba(0, 229, 255, 0.45))' }}
    >
      <defs>
        <linearGradient id="cx-blue-slash" x1="4" y1="6" x2="34" y2="34" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#00f0ff" />
          <stop offset="100%" stopColor="#0066ff" />
        </linearGradient>
        <linearGradient id="cx-gold-slash" x1="34" y1="6" x2="6" y2="34" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#ffe14d" />
          <stop offset="100%" stopColor="#ff7b00" />
        </linearGradient>
      </defs>
      <path d="M5 7L15.5 7L24 19.5L13.5 33H4.5L16.5 19.5L5 7Z" fill="url(#cx-blue-slash)" />
      <path d="M35 7H26L14 21.5L23.5 33H35L23.5 19.5L35 7Z" fill="url(#cx-gold-slash)" />
    </svg>
  );
}

export default function CipherXApp() {
  const [engine] = useState(() => getClientEngine());
  const [nowMs, setNowMs] = useState(0);

  const online = useOnlineStatus();
  const [page, setPage] = useState<TabKey>('signals');
  const [bootHidden, setBootHidden] = useState(false);
  const [scanPhase, setScanPhase] = useState<'idle' | 'boot' | 'ready' | 'error'>('idle');
  const [scanMsg, setScanMsg] = useState('');
  const [scanProg, setScanProg] = useState(0);
  const [scanBusy, setScanBusy] = useState(false);
  const [scanGeo, setScanGeo] = useState(false);

  const [tickVersion, setTickVersion] = useState(0);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [notifOpen, setNotifOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [modeModalOpen, setModeModalOpen] = useState(false);
  const [liveConfirmStep, setLiveConfirmStep] = useState(false);
  const [modeSwitchBusy, setModeSwitchBusy] = useState(false);
  const [autoToggleBusy, setAutoToggleBusy] = useState(false);
  const [pushSubscribed, setPushSubscribed] = useState(false);

  const [access, setAccess] = useState<ResolvedAccessState | null>(null);
  const [accessLoaded, setAccessLoaded] = useState(false);
  const [telegramActivation, setTelegramActivation] = useState<PublicTelegramActivationConfig | null>(null);
  const [liveSettings, setLiveSettings] = useState<LiveTradingSettings | null>(null);
  const [connections, setConnections] = useState<ExchangeConnectionPublic[]>([]);
  const [liveSnapshot, setLiveSnapshot] = useState<LiveAccountSnapshot | null>(null);
  const [livePositions, setLivePositions] = useState<LivePositionRecord[]>([]);
  const [liveOrders, setLiveOrders] = useState<LiveOrderRecord[]>([]);
  const [livePreFlight, setLivePreFlight] = useState<LivePreFlightReport | null>(null);

  const [wallet, setWallet] = useState<PaperWallet | null>(null);
  const [trades, setTrades] = useState<PaperPosition[]>([]);
  const [ledger, setLedger] = useState<WalletLedgerEntry[]>([]);
  const [botSettings, setBotSettings] = useState<BotSettings | null>(null);
  const [engineStatus, setEngineStatus] = useState<any>(null);
  const [allocation, setAllocation] = useState<EqualAllocationPlan | null>(null);
  const [workerState, setWorkerState] = useState<WorkerStatusRecord | null>(null);
  const [engineLogs, setEngineLogs] = useState<EngineLogEntry[]>([]);
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [offlineMarket, setOfflineMarket] = useState<OfflineMarketSummary[]>([]);
  const [lastOfflineAt, setLastOfflineAt] = useState<string | null>(null);
  const initialServerSyncRef = useRef(false);
  const tradingModeRef = useRef<'PAPER' | 'LIVE'>('PAPER');

  const addToast = useCallback(
    (title: string, kind: ToastItem['kind'] = 'info', sig?: any) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setToasts((prev) => [...prev.slice(-2), { id, kind, title, sig }]);
      setTimeout(() => {
        setToasts((prev) => prev.filter((x) => x.id !== id));
      }, 8500);
    },
    []
  );

  const persistOffline = useCallback(
    async (override?: {
      wallet?: PaperWallet | null;
      trades?: PaperPosition[];
      ledger?: WalletLedgerEntry[];
      botSettings?: BotSettings | null;
      notifications?: AppNotification[];
    }) => {
      const marketSummary: OfflineMarketSummary[] = engine.storeState.universe
        .map((sym) => {
          const r = engine.rec(sym);
          if (!r.ready) return null;
          return {
            sym,
            price: r.price,
            chg: r.chg,
            vol: r.vol,
            funding: r.funding,
            score: r.report?.score,
            dir: r.report?.dir,
            tier: r.report?.tier,
            regime: r.report?.regime?.type,
            rsi: r.report?.state?.trigger?.rsi,
          };
        })
        .filter(Boolean) as OfflineMarketSummary[];

      const snap = await saveOfflineSnapshot({
        wallet: override?.wallet ?? wallet ?? undefined,
        trades: override?.trades ?? trades,
        ledger: override?.ledger ?? ledger,
        botSettings: override?.botSettings ?? botSettings ?? undefined,
        notifications: override?.notifications ?? notifications,
        signals: engine.getSignals(),
        market: marketSummary.length ? marketSummary : offlineMarket,
      });
      setLastOfflineAt(snap.lastUpdatedAt);
    },
    [botSettings, engine, ledger, notifications, offlineMarket, trades, wallet]
  );

  const refreshLiveState = useCallback(async () => {
    try {
      const res = await fetch('/api/live-trading', { cache: 'no-store' });
      const json = await res.json();
      if (json.ok) {
        if (json.access) {
          setAccess(json.access);
          setAccessLoaded(true);
        }
        if (json.liveSettings) setLiveSettings(json.liveSettings);
        if (Array.isArray(json.connections)) setConnections(json.connections);
        setLiveSnapshot(json.snapshot ?? null);
        if (Array.isArray(json.positions)) setLivePositions(json.positions);
        if (Array.isArray(json.orders)) setLiveOrders(json.orders);
        if (json.preFlight) setLivePreFlight(json.preFlight);

        const conns = Array.isArray(json.connections) ? json.connections : [];
        const conn = conns.find((c: ExchangeConnectionPublic) => c.id === json.liveSettings?.activeConnectionId) || null;
        engine.setLiveContext({
          tradingMode: json.liveSettings?.tradingMode === 'LIVE' ? 'LIVE' : 'PAPER',
          exchange: conn?.exchange || 'binance',
          marketType: conn?.marketType || 'futures',
          isTestnet: Boolean(conn?.isTestnet),
          connectionId: json.liveSettings?.activeConnectionId || null,
          equityUsdt: json.snapshot?.totalBalanceUsdt,
          maxLeverage: json.liveSettings?.maxLeverage,
          riskPct: json.liveSettings?.riskPct,
          minLiqSafetyPct: json.liveSettings?.minLiqSafetyPct,
          maxSpreadBps: json.liveSettings?.maxSpreadBps,
          allowedSymbols: json.liveSettings?.allowedSymbols || [],
        });
      }
    } catch {
      // Transient fetch failure
    }
  }, [engine]);

  const refreshServerState = useCallback(async () => {
    try {
      const devId = getBrowserDeviceId();
      if (!initialServerSyncRef.current) {
        const sessRes = await fetch(
          `/api/auth/session?issue=1&deviceId=${encodeURIComponent(devId)}`,
          { cache: 'no-store' }
        ).catch(() => null);
        if (sessRes && sessRes.ok) {
          const sessJson = await sessRes.json().catch(() => null);
          if (sessJson?.telegramActivation) {
            setTelegramActivation(sessJson.telegramActivation);
          }
          if (sessJson?.access) {
            setAccess(sessJson.access);
            setAccessLoaded(true);
          }
        }
        syncExistingWebPushSubscription().then(setPushSubscribed).catch(() => undefined);
      }
      const liveUrl =
        tradingModeRef.current === 'LIVE'
          ? '/api/live-trading?sync=1'
          : '/api/live-trading';
      const [pRes, nRes, lRes, sRes, aRes] = await Promise.all([
        fetch('/api/portfolio', { cache: 'no-store' }),
        fetch('/api/notifications', { cache: 'no-store' }),
        fetch(liveUrl, { cache: 'no-store' }),
        !initialServerSyncRef.current
          ? fetch('/api/signals', { cache: 'no-store' })
          : Promise.resolve(null),
        fetch('/api/analytics', { cache: 'no-store' }).catch(() => null),
      ]);
      const pJson = await pRes.json();
      const nJson = await nRes.json();
      const lJson = await lRes.json().catch(() => null);
      const aJson = aRes && aRes.ok ? await aRes.json().catch(() => null) : null;

      if (lJson?.ok) {
        if (lJson.access) {
          setAccess(lJson.access);
          setAccessLoaded(true);
        }
        if (lJson.liveSettings) {
          setLiveSettings(lJson.liveSettings);
          tradingModeRef.current = lJson.liveSettings.tradingMode === 'LIVE' ? 'LIVE' : 'PAPER';
        }
        if (Array.isArray(lJson.connections)) setConnections(lJson.connections);
        setLiveSnapshot(lJson.snapshot ?? null);
        if (Array.isArray(lJson.positions)) setLivePositions(lJson.positions);
        if (Array.isArray(lJson.orders)) setLiveOrders(lJson.orders);
        if (lJson.preFlight) setLivePreFlight(lJson.preFlight);

        const conns = Array.isArray(lJson.connections) ? lJson.connections : [];
        const conn = conns.find((c: ExchangeConnectionPublic) => c.id === lJson.liveSettings?.activeConnectionId) || null;
        engine.setLiveContext({
          tradingMode: lJson.liveSettings?.tradingMode === 'LIVE' ? 'LIVE' : 'PAPER',
          exchange: conn?.exchange || 'binance',
          marketType: conn?.marketType || 'futures',
          isTestnet: Boolean(conn?.isTestnet),
          connectionId: lJson.liveSettings?.activeConnectionId || null,
          equityUsdt: lJson.snapshot?.totalBalanceUsdt,
          maxLeverage: lJson.liveSettings?.maxLeverage,
          riskPct: lJson.liveSettings?.riskPct,
          minLiqSafetyPct: lJson.liveSettings?.minLiqSafetyPct,
          maxSpreadBps: lJson.liveSettings?.maxSpreadBps,
          allowedSymbols: lJson.liveSettings?.allowedSymbols || [],
        });
      } else {
        setAccessLoaded(true);
      }
      if (aJson?.ok && aJson.report?.adaptiveProfile) {
        engine.setAdaptiveProfile(aJson.report.adaptiveProfile);
        if (aJson.classicWeights || aJson.activeWeights) {
          engine.applyServerBotSettings({
            ...(aJson.activeWeights ? { earlyWeights: aJson.activeWeights } : {}),
            ...(aJson.classicWeights ? { classicWeights: aJson.classicWeights } : {}),
          });
        }
      }

      const serverIsLive = lJson?.liveSettings?.tradingMode === 'LIVE';
      if (pJson?.ok) {
        setWallet(pJson.wallet ?? null);
        setTrades(Array.isArray(pJson.trades) ? pJson.trades : []);
        setLedger(Array.isArray(pJson.ledger) ? pJson.ledger : []);
        setBotSettings(pJson.settings ?? null);
        setEngineStatus(pJson.engine ?? null);
        if (pJson.allocation) setAllocation(pJson.allocation);
        if (pJson.workerState) setWorkerState(pJson.workerState);
        if (Array.isArray(pJson.engineLogs)) setEngineLogs(pJson.engineLogs);
        if (!initialServerSyncRef.current) {
          engine.applyServerBotSettings(
            pJson.settings,
            serverIsLive ? lJson?.snapshot?.totalBalanceUsdt : pJson.wallet?.balanceUsdt
          );
        } else if (pJson.settings) {
          const cur = engine.getSettings();
          const syncPatch: Partial<BotSettings> = {};
          if (pJson.settings.emergencyStopped && cur.executionMode !== 'MANUAL') {
            syncPatch.executionMode = 'MANUAL';
            syncPatch.autoTradeEnabled = false;
          }
          if (
            pJson.settings.earlyWeights &&
            JSON.stringify(pJson.settings.earlyWeights) !== JSON.stringify(cur.earlyWeights)
          ) {
            syncPatch.earlyWeights = pJson.settings.earlyWeights;
          }
          if (
            pJson.settings.classicWeights &&
            JSON.stringify(pJson.settings.classicWeights) !== JSON.stringify(cur.classicWeights)
          ) {
            syncPatch.classicWeights = pJson.settings.classicWeights;
          }
          if (Object.keys(syncPatch).length > 0) {
            engine.applyServerBotSettings(syncPatch);
          }
        }
      }
      if (nJson?.ok) {
        setNotifications(Array.isArray(nJson.notifications) ? nJson.notifications : []);
      }
      if (sRes) {
        const sJson = await sRes.json().catch(() => null);
        if (sJson?.ok && Array.isArray(sJson.signals)) {
          engine.mergeRemoteSignals(sJson.signals);
        }
        initialServerSyncRef.current = true;
      }
      await persistOffline({
        wallet: pJson.ok ? pJson.wallet : undefined,
        trades: pJson.ok ? pJson.trades : undefined,
        ledger: pJson.ok ? pJson.ledger : undefined,
        botSettings: pJson.ok ? pJson.settings : undefined,
        notifications: nJson.ok ? nJson.notifications : undefined,
      });
    } catch {
      setAccessLoaded(true);
    }
  }, [engine, persistOffline]);

  const persistOfflineRef = useRef(persistOffline);
  useEffect(() => {
    persistOfflineRef.current = persistOffline;
  }, [persistOffline]);

  const refreshServerRef = useRef(refreshServerState);
  useEffect(() => {
    refreshServerRef.current = refreshServerState;
  }, [refreshServerState]);

  useEffect(() => {
    loadOfflineSnapshot().then((snap) => {
      if (!snap) return;
      if (snap.wallet) setWallet(snap.wallet);
      if (Array.isArray(snap.trades)) setTrades(snap.trades);
      if (Array.isArray(snap.ledger)) setLedger(snap.ledger);
      if (snap.botSettings) setBotSettings(snap.botSettings);
      if (Array.isArray(snap.notifications)) setNotifications(snap.notifications);
      if (Array.isArray(snap.market)) setOfflineMarket(snap.market);
      if (snap.lastUpdatedAt) setLastOfflineAt(snap.lastUpdatedAt);
      if (!navigator.onLine) {
        setBootHidden(true);
      }
    }).catch(() => undefined);

    checkWebPushSubscribed().then(setPushSubscribed);
    const bootTimer = setTimeout(() => {
      refreshServerRef.current();
    }, 0);

    const bump = () => setTickVersion((v) => v + 1);
    const unsubs = [
      engine.bus.on('scan-state', (s: any) => {
        setScanPhase(s.phase);
        setScanMsg(s.msg);
        setScanProg(s.progress);
        setScanBusy(Boolean(s.busy));
        setScanGeo(Boolean(s.geo));
      }),
      engine.bus.on('boot-done', () => {
        setBootHidden(true);
        bump();
        persistOfflineRef.current();
      }),
      engine.bus.on('toast', (t: ToastItem) => addToast(t.title, t.kind, t.sig)),
      engine.bus.on('signal', bump),
      engine.bus.on('signal-update', bump),
      engine.bus.on('signals-changed', bump),
      engine.bus.on('cycle', () => {
        bump();
        persistOfflineRef.current();
      }),
      engine.bus.on('prices', bump),
      engine.bus.on('active', bump),
      engine.bus.on('settings', bump),
      engine.bus.on('report', bump),
      engine.bus.on('ws-state', bump),
      engine.bus.on('tick', () => setTickVersion((v) => v + 1)),
      engine.bus.on('depth', bump),
    ];

    engine.initOnce();

    const pollId = setInterval(() => {
      setNowMs(Date.now());
      refreshServerRef.current();
    }, 8000);

    return () => {
      clearTimeout(bootTimer);
      unsubs.forEach((fn) => fn());
      clearInterval(pollId);
    };
  }, [addToast, engine]);

  const navigateTab = (tab: TabKey) => {
    setPage(tab);
    setDrawerOpen(false);
    setModeModalOpen(false);
    setLiveConfirmStep(false);
    if (typeof window !== 'undefined') window.scrollTo(0, 0);
  };

  const handleOpenChart = (sym: string) => {
    engine.setActive(sym);
    navigateTab('chart');
  };

  const handleSwitchTradingMode = async (target: 'PAPER' | 'LIVE') => {
    if (modeSwitchBusy) return;
    if (target === 'LIVE' && !liveConfirmStep) {
      setLiveConfirmStep(true);
      return;
    }
    setModeSwitchBusy(true);
    try {
      const res = await fetch('/api/live-trading', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          target === 'LIVE'
            ? {
                action: 'switch_mode',
                targetMode: 'LIVE',
                connectionId: liveSettings?.activeConnectionId,
                confirmLive: true,
              }
            : {
                action: 'switch_mode',
                targetMode: 'PAPER',
                keepOpenManaged: liveSettings?.manageOpenOnLiveOff ?? true,
              }
        ),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.ok) {
        addToast(
          json?.error ||
            (target === 'LIVE'
              ? 'Unable to enable LIVE — verify all pre-flight safety checks in Wallet'
              : 'Unable to switch to PAPER mode'),
          'bad'
        );
        return;
      }
      addToast(
        target === 'LIVE'
          ? 'LIVE Trading Mode enabled'
          : 'Switched to isolated PAPER Trading Mode ✔',
        target === 'LIVE' ? 'short' : 'info'
      );
      setModeModalOpen(false);
      setLiveConfirmStep(false);
      await refreshServerState();
    } catch {
      addToast('Unable to reach server to switch trading mode', 'bad');
    } finally {
      setModeSwitchBusy(false);
    }
  };

  const handleToggleAutoMode = async () => {
    if (autoToggleBusy) return;
    const inLiveMode = liveSettings?.tradingMode === 'LIVE';
    const currentlyAuto = inLiveMode
      ? Boolean(liveSettings?.autoTradeEnabled) && !liveSettings?.liveEmergencyStopped
      : botSettings?.executionMode === 'AUTO' && !botSettings?.emergencyStopped;
    const nextMode = currentlyAuto ? 'MANUAL' : 'AUTO';
    if (inLiveMode && nextMode === 'AUTO' && liveSettings?.liveEmergencyStopped) {
      addToast('Clear LIVE EMERGENCY STOP in Wallet before enabling LIVE Auto', 'bad');
      return;
    }
    setAutoToggleBusy(true);
    try {
      if (inLiveMode) {
        const [liveRes, paperRes] = await Promise.all([
          fetch('/api/live-trading', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action: 'update_live_settings',
              settings: { autoTradeEnabled: nextMode === 'AUTO' },
            }),
          }),
          fetch('/api/auto-trade', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action: 'update_settings',
              settings: {
                executionMode: nextMode,
                autoTradeEnabled: nextMode === 'AUTO',
              },
            }),
          }),
        ]);
        const liveJson = await liveRes.json().catch(() => null);
        const paperJson = await paperRes.json().catch(() => null);
        if (!liveRes.ok || !liveJson?.ok) {
          addToast(liveJson?.error || 'Unable to toggle LIVE auto-execution mode', 'bad');
          return;
        }
        if (liveJson.liveSettings) setLiveSettings(liveJson.liveSettings);
        if (paperJson?.settings) setBotSettings(paperJson.settings);
        engine.applyServerBotSettings({
          executionMode: nextMode,
          autoTradeEnabled: nextMode === 'AUTO',
        });
        addToast(
          nextMode === 'AUTO'
            ? 'LIVE Auto Execution (AUTO) enabled ✔'
            : 'LIVE Auto Execution paused (MANUAL)',
          nextMode === 'AUTO' ? 'long' : 'info'
        );
        await refreshServerState();
        return;
      }

      const res = await fetch('/api/auto-trade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'update_settings',
          settings: {
            executionMode: nextMode,
            autoTradeEnabled: nextMode === 'AUTO',
          },
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.ok) {
        addToast(json?.error || json?.reason || 'Unable to switch auto-execution mode', 'bad');
        return;
      }
      if (json.settings) setBotSettings(json.settings);
      engine.applyServerBotSettings({
        executionMode: nextMode,
        autoTradeEnabled: nextMode === 'AUTO',
      });
      addToast(
        nextMode === 'AUTO'
          ? 'Auto Execution (AUTO) enabled ✔'
          : 'Switched to Manual Execution (MANUAL)',
        'info'
      );
      await refreshServerState();
    } catch {
      addToast('Unable to reach server to toggle execution mode', 'bad');
    } finally {
      setAutoToggleBusy(false);
    }
  };

  const handleExecutePaper = async (sym: string, evaluation?: any) => {
    try {
      const res = await fetch('/api/portfolio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'open_manual',
          symbol: sym,
          evaluation,
          meta: engine.rec(sym).meta,
        }),
      });
      const json = await res.json();
      if (!json.ok) {
        addToast(json.reason || json.error || 'Failed to open paper trade', 'bad');
      } else {
        addToast(`Opened Paper position on ${sym} ✔`, 'info');
        await refreshServerState();
      }
    } catch {
      addToast('Unable to reach paper portfolio server', 'bad');
    }
  };

  const handleExecuteLive = async (sym: string, evaluation?: any) => {
    try {
      const clientOrderId = `cx-ui-${sym}-${Date.now().toString(36)}`;
      const res = await fetch('/api/live-trading', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'execute_live',
          symbol: sym,
          evaluation,
          clientOrderId,
        }),
      });
      const json = await res.json();
      if (!json.ok) {
        addToast(json.reason || json.error || 'Live execution guard rejected order', 'bad');
      } else {
        if (json.snapshot) {
          setLiveSnapshot(json.snapshot);
          engine.setLiveContext({ equityUsdt: json.snapshot.totalBalanceUsdt });
        }
        if (Array.isArray(json.positions)) setLivePositions(json.positions);
        if (Array.isArray(json.orders)) setLiveOrders(json.orders);
        addToast(`Submitted LIVE order on ${sym} ✔`, 'long');
        await refreshServerState();
      }
    } catch {
      addToast('Unable to reach live trading engine', 'bad');
    }
  };

  const handleMarkAllRead = async () => {
    await fetch('/api/notifications', { method: 'PATCH' }).catch(() => undefined);
    setNotifications((prev) => prev.map((n) => ({ ...n, isRead: true })));
  };

  const handleTestPush = async () => {
    const res = await fetch('/api/notifications', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        eventType: 'INFO',
        severity: 'info',
        title: 'CIPHER X PRO Push Test',
        body: 'Push notifications are connected and working!',
      }),
    });
    if (res.ok) {
      addToast('Test notification sent ✔', 'info');
      refreshServerState();
    }
  };

  const a = engine.apiState;
  const f = engine.wsStatus();
  const restCls = a.geo ? 'bad' : nowMs > 0 && nowMs < a.banUntil ? 'warn' : a.ok ? 'ok' : '';
  const wsCls =
    f.market === 'open' && f.healthy
      ? 'ok'
      : f.market === 'connecting'
        ? 'warn'
        : f.market === 'closed'
          ? 'bad'
          : '';

  const tfs = engine.tfs();
  const modeCfg = engine.getSettings().mode;
  const nLiveSignals = engine.getLiveSignals().length;
  const readyCoins = engine.storeState.universe.filter((sym) => engine.rec(sym).ready).length;
  const universeTotal = engine.storeState.universe.length || engine.getSettings().universe;
  const engineRunning = scanPhase === 'ready' || workerState?.workerStatus === 'RUNNING';
  const openPaperCount = trades.filter((t) => t.status === 'OPEN' || t.status === 'PENDING').length;
  const openLiveCount = livePositions.filter(
    (p) =>
      p.status === 'OPEN' ||
      p.status === 'CLOSING' ||
      p.status === 'PARTIALLY_CLOSED' ||
      p.status === 'CLOSE_FAILED' ||
      p.status === 'EMERGENCY'
  ).length;
  const unreadNotifs = notifications.filter((n) => !n.isRead).length;
  const activeTradingMode = liveSettings?.tradingMode || 'PAPER';
  const activeConn = connections.find((c) => c.id === liveSettings?.activeConnectionId) || null;
  const isAutoExecution =
    activeTradingMode === 'LIVE'
      ? Boolean(liveSettings?.autoTradeEnabled) && !liveSettings?.liveEmergencyStopped
      : botSettings?.executionMode === 'AUTO' && !botSettings?.emergencyStopped;

  const navItems: { k: TabKey; label: string; icon: React.ReactNode; badge?: number }[] = [
    { k: 'market', label: 'Markets', icon: <BarChart3 size={20} /> },
    { k: 'chart', label: 'Chart', icon: <LineChart size={20} /> },
    { k: 'signals', label: 'Signals', icon: <Zap size={20} />, badge: nLiveSignals },
    {
      k: 'wallet',
      label: 'Wallet',
      icon: <Wallet size={20} />,
      badge: activeTradingMode === 'LIVE' ? openLiveCount : openPaperCount,
    },
    { k: 'perf', label: 'Perf', icon: <Clock size={20} /> },
    { k: 'settings', label: 'Settings', icon: <Settings size={20} /> },
  ];

  // Enforce Activation Gate for users without active subscription access
  if (accessLoaded && access && !access.hasAccess) {
    return (
      <>
        <ActivationGate
          access={access}
          telegramActivation={telegramActivation}
          onActivated={refreshServerState}
        />
        <div className="toasts">
          {toasts.map((t) => (
            <div key={t.id} className={`toast ${t.kind}`}>
              {t.title}
            </div>
          ))}
        </div>
      </>
    );
  }

  return (
    <>
      {/* Boot Splash Overlay */}
      {!bootHidden && (
        <div className="boot">
          <div className="logo">CIPHER X PRO</div>
          <div className="mut">
            {scanPhase === 'error' ? 'Unable to reach Binance Futures' : scanMsg || 'Initializing…'}
          </div>
          <div className="pb">
            <i style={{ width: `${Math.round(scanProg * 100)}%` }} />
          </div>
          {scanPhase === 'error' && (
            <>
              <div className="hint" style={{ maxWidth: 420 }}>
                {scanGeo
                  ? 'Exchange connection blocked from this region/IP (HTTP 451/403). Try another network or configure a proxy in Settings.'
                  : `${scanMsg} — Check your internet connection and retry.`}
              </div>
              <div className="row wrap" style={{ justifyContent: 'center' }}>
                <button type="button" className="btn pri" onClick={() => engine.boot()}>
                  Retry
                </button>
                <button type="button" className="btn" onClick={() => setBootHidden(true)}>
                  View Cached Snapshot
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {/* Slide-out Quick Navigation Drawer */}
      {drawerOpen && (
        <>
          <div className="cx-drawer-backdrop" onClick={() => setDrawerOpen(false)} />
          <aside className="cx-drawer" aria-label="Quick Menu">
            <div className="row sb">
              <div className="row" style={{ gap: 8 }}>
                <CipherBrandMark />
                <div>
                  <div className="brand" style={{ fontSize: 15 }}>
                    CIPHER <span className="x-gold">X</span> PRO
                  </div>
                  <div className="cx-brand-sub">Advanced Trading AI</div>
                </div>
              </div>
              <button
                type="button"
                className="cx-icon-btn"
                onClick={() => setDrawerOpen(false)}
                aria-label="Close Menu"
              >
                <X size={16} />
              </button>
            </div>

            <div className="tile">
              <div className="kv">
                <span>Timeframe & Strategy</span>
                <span className="cy num">
                  {modeCfg === 'early' ? 'EARLY' : MODES[modeCfg]?.label || modeCfg} · {tfs.trigger}
                </span>
              </div>
              <div className="kv">
                <span>Exchange Feed</span>
                <span className="row" style={{ gap: 8 }}>
                  <span className="stat">
                    <span className={`dot ${restCls}`} /> REST
                  </span>
                  <span className="stat">
                    <span className={`dot ${wsCls}`} /> WS
                  </span>
                </span>
              </div>
              {access?.subscription && access.daysRemaining != null && (
                <div className="kv">
                  <span>Active Subscription</span>
                  <span className="gold num">{access.daysRemaining}d left</span>
                </div>
              )}
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {navItems.map((item) => (
                <button
                  key={item.k}
                  type="button"
                  className={`cx-drawer-item ${page === item.k ? 'on' : ''}`}
                  onClick={() => navigateTab(item.k)}
                >
                  <span className="row" style={{ gap: 8 }}>
                    {item.icon}
                    <span>{item.label}</span>
                  </span>
                  {item.badge != null && item.badge > 0 && (
                    <span className="b b-good">{item.badge}</span>
                  )}
                </button>
              ))}
            </div>

            <div style={{ marginTop: 'auto', display: 'flex', justifyContent: 'center' }}>
              <PWAInstallButton />
            </div>
          </aside>
        </>
      )}

      <div className="app">
        {/* Sticky Cyber Command Header */}
        <header className="top">
          <div className="cx-topbar-row">
            <div className="cx-topbar-left">
              <button
                type="button"
                className="cx-icon-btn"
                onClick={() => setDrawerOpen(true)}
                aria-label="Menu"
                title="Menu"
              >
                <Menu size={18} />
              </button>
              <div className="stat" title="Exchange connection health">
                <span className={`dot ${restCls}`} />
                <span className={`dot ${wsCls}`} />
              </div>
            </div>

            <div className="cx-brand-lockup" onClick={() => navigateTab('signals')} style={{ cursor: 'pointer' }}>
              <CipherBrandMark />
              <div className="cx-brand-text">
                <div className="brand">
                  CIPHER <span className="x-gold">X</span> PRO
                </div>
                <div className="cx-brand-sub">Advanced Trading AI</div>
              </div>
            </div>

            <div className="cx-topbar-right">
              <PWAInstallButton />
              <button
                type="button"
                className="cx-shield-btn"
                style={
                  activeTradingMode === 'LIVE'
                    ? {
                        borderColor: 'rgba(255,45,85,0.75)',
                        background:
                          'radial-gradient(circle at center, rgba(255,45,85,0.24), rgba(30,6,14,0.9))',
                        color: '#ff6b85',
                        boxShadow: '0 0 18px rgba(255,45,85,0.34)',
                      }
                    : undefined
                }
                onClick={() => {
                  setLiveConfirmStep(false);
                  setModeModalOpen(true);
                }}
                title="Account Guard & PAPER/LIVE Switch"
                aria-label="Account Guard & Trading Mode"
              >
                {activeTradingMode === 'LIVE' ? <ShieldAlert size={18} /> : <ShieldCheck size={18} />}
              </button>
              <button
                type="button"
                className="cx-icon-btn"
                onClick={() => setNotifOpen(true)}
                title="Notifications"
                aria-label="Notifications"
              >
                <Bell size={18} />
                {unreadNotifs > 0 && <span className="cx-bell-badge">{unreadNotifs}</span>}
              </button>
            </div>
          </div>

          {/* Secondary Action Pill Bar (PAPER/LIVE + AUTO/MANUAL) */}
          <div className="cx-action-pills">
            <button
              type="button"
              className={activeTradingMode === 'LIVE' ? 'cx-pill-live' : 'cx-pill-paper'}
              onClick={() => {
                setLiveConfirmStep(false);
                setModeModalOpen(true);
              }}
              title="Safely switch between Paper and Live Trading"
            >
              <span className="row" style={{ gap: 7 }}>
                <BarChart3 size={16} />
                <span className="cx-pill-en">{activeTradingMode}</span>
              </span>
              <span className="cx-pill-ar">
                {activeTradingMode === 'LIVE' ? 'Live Account' : 'Paper Sandbox'}
              </span>
              <ChevronDown size={14} />
            </button>

            <button
              type="button"
              className={isAutoExecution ? 'cx-pill-auto' : 'cx-pill-manual'}
              onClick={handleToggleAutoMode}
              disabled={autoToggleBusy}
              title="Toggle Auto or Manual Execution"
            >
              <span className="row" style={{ gap: 7 }}>
                <Zap size={16} />
                <span className="cx-pill-en">{isAutoExecution ? 'AUTO' : 'MANUAL'}</span>
              </span>
              <span className="cx-pill-ar">
                {autoToggleBusy ? 'Updating…' : isAutoExecution ? 'Auto Bot' : 'Manual Only'}
              </span>
              <ChevronDown size={14} />
            </button>
          </div>

          {/* Mandatory Persistent Top Control Telemetry Strip */}
          <div className="cx-top-telemetry" aria-label="Live System Telemetry">
            <div className="cx-tel-item" title="Active trigger timeframe">
              <Zap size={12} color="#ffd700" style={{ flexShrink: 0 }} />
              <span>TF</span>
              <span className="cx-tel-val cy">{tfs.trigger}</span>
            </div>

            <div
              className={`cx-tel-item ${activeTradingMode === 'LIVE' ? 'is-live' : 'is-paper'}`}
              title="Strict isolation between Paper and Live wallets"
            >
              <Cpu size={12} style={{ flexShrink: 0 }} />
              <span className="cx-tel-val">
                {isAutoExecution ? 'AUTO' : 'MANUAL'} · {activeTradingMode}
              </span>
            </div>

            <div className="cx-tel-item" title="Coins actively scanned">
              <Coins size={12} color="#ffd700" style={{ flexShrink: 0 }} />
              <span className="cx-tel-val">
                {readyCoins || universeTotal} Pairs
              </span>
            </div>

            <div className="cx-tel-item" title="Exchange & Engine status">
              <Server size={12} color="#00e5ff" style={{ flexShrink: 0 }} />
              <span className="cx-tel-val">REST/WS</span>
              <span className={`dot ${wsCls || restCls || 'warn'}`} />
              <span style={{ fontSize: 10.5, color: engineRunning ? '#00ff88' : '#ffb86c' }}>
                {scanBusy ? 'Scanning' : engineRunning ? 'Running' : 'Booting'}
              </span>
            </div>
          </div>

          <div className="progress">
            <i
              style={{
                width: scanPhase === 'boot' ? `${scanProg * 100}%` : scanBusy ? '60%' : '0%',
              }}
            />
          </div>
        </header>

        {/* Persistent Sticky LIVE Trading Indicator */}
        {activeTradingMode === 'LIVE' && (
          <div
            style={{
              background: 'linear-gradient(90deg, rgba(255,45,85,0.20), rgba(255,140,0,0.14))',
              borderBottom: '1px solid rgba(255,45,85,0.48)',
              padding: '7px 14px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              flexWrap: 'wrap',
              fontSize: 12,
            }}
          >
            <div className="row" style={{ gap: 8 }}>
              <AlertTriangle size={15} color="#ff5e7a" />
              <strong style={{ color: '#ffb3c0' }}>LIVE Trading Mode Active</strong>
              {activeConn && (
                <span className="b b-open">
                  {activeConn.exchange.toUpperCase()} · {activeConn.marketType}
                  {activeConn.isTestnet ? ' (Testnet)' : ' (Real Funds)'}
                </span>
              )}
              {liveSettings?.liveEmergencyStopped && (
                <span className="b b-short">LIVE EMERGENCY STOP</span>
              )}
            </div>
            <div className="row wrap" style={{ gap: 10 }}>
              {liveSnapshot && (
                <span className="num" style={{ fontSize: 11.5, color: '#ffe3e8' }}>
                  Avail: <b>${Number(liveSnapshot.availableBalanceUsdt ?? 0).toFixed(2)}</b> · Total:{' '}
                  <b>${Number(liveSnapshot.totalBalanceUsdt ?? 0).toFixed(2)}</b>{' '}
                  <span
                    style={{
                      color:
                        Number(liveSnapshot.unrealizedPnlUsdt ?? 0) >= 0 ? 'var(--green)' : '#ff7b93',
                    }}
                  >
                    ({Number(liveSnapshot.unrealizedPnlUsdt ?? 0) >= 0 ? '+' : ''}
                    ${Number(liveSnapshot.unrealizedPnlUsdt ?? 0).toFixed(2)} uPnL)
                  </span>
                </span>
              )}
              <span className="mut">Open Live Positions: {openLiveCount}</span>
              <button
                type="button"
                className="btn sm red"
                onClick={() => navigateTab('wallet')}
              >
                Guard & Wallet Panel
              </button>
            </div>
          </div>
        )}

        <OfflineBanner lastUpdatedAt={lastOfflineAt} />

        {/* Active Tab Page */}
        <main>
          <motion.div
            key={page}
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.14 }}
            className="page"
          >
            {page === 'signals' && (
              <SignalsTab
                engine={engine}
                wallet={wallet}
                botSettings={botSettings}
                openPositions={trades.filter((t) => t.status === 'OPEN' || t.status === 'PENDING')}
                tradingMode={activeTradingMode}
                liveSnapshot={liveSnapshot}
                livePositions={livePositions}
                liveSettings={liveSettings}
                activeConnection={activeConn}
                restCls={restCls}
                wsCls={wsCls}
                workerState={workerState}
                autoToggleBusy={autoToggleBusy}
                onToggleAutoMode={handleToggleAutoMode}
                onOpenChart={handleOpenChart}
                onOpenMarket={() => navigateTab('market')}
                onOpenSettings={() => navigateTab('settings')}
                onOpenWallet={() => navigateTab('wallet')}
                onExecutePaper={handleExecutePaper}
                onExecuteLive={handleExecuteLive}
                onToast={(m, k) => addToast(m, k)}
                tickVersion={tickVersion}
              />
            )}
            {page === 'market' && (
              <MarketTab
                engine={engine}
                offlineMarket={!online || engine.storeState.universe.length === 0 ? offlineMarket : undefined}
                onOpenChart={handleOpenChart}
                tickVersion={tickVersion}
              />
            )}
            {page === 'chart' && (
              <ChartTab
                engine={engine}
                openPositions={trades.filter((t) => t.status === 'OPEN' || t.status === 'PENDING')}
                tradingMode={activeTradingMode}
                liveSnapshot={liveSnapshot}
                livePositions={livePositions}
                activeConnection={activeConn}
                onOpenWallet={() => navigateTab('wallet')}
                onExecutePaper={handleExecutePaper}
                onExecuteLive={handleExecuteLive}
                onToast={(m, k) => addToast(m, k)}
                tickVersion={tickVersion}
              />
            )}
            {page === 'wallet' && (
              <WalletAutoTab
                engine={engine}
                wallet={wallet}
                trades={trades}
                ledger={ledger}
                botSettings={botSettings}
                engineStatus={engineStatus}
                allocation={allocation}
                workerState={workerState}
                engineLogs={engineLogs}
                access={access}
                liveSettings={liveSettings}
                connections={connections}
                liveSnapshot={liveSnapshot}
                livePositions={livePositions}
                liveOrders={liveOrders}
                livePreFlight={livePreFlight}
                onRefresh={refreshServerState}
                onRefreshLive={refreshLiveState}
                onOpenChart={handleOpenChart}
                onToast={(m, k) => addToast(m, k)}
                tickVersion={tickVersion}
              />
            )}
            {page === 'perf' && (
              <PerformanceTab
                engine={engine}
                tradingMode={activeTradingMode}
                livePositions={livePositions}
                liveSnapshot={liveSnapshot}
                onToast={(m, k) => addToast(m, k)}
                onWeightsUpdated={refreshServerState}
              />
            )}
            {page === 'settings' && (
              <SettingsTab
                engine={engine}
                wallet={wallet}
                botSettings={botSettings}
                access={access}
                tradingMode={activeTradingMode}
                liveSettings={liveSettings}
                liveSnapshot={liveSnapshot}
                activeConnection={activeConn}
                onOpenWallet={() => navigateTab('wallet')}
                pushSubscribed={pushSubscribed}
                onPushChange={setPushSubscribed}
                lastOfflineAt={lastOfflineAt}
                onToast={(m, k) => addToast(m, k)}
                onModeChanged={() => setBootHidden(false)}
                onSettingsSynced={refreshServerState}
              />
            )}
          </motion.div>
        </main>
      </div>

      {/* Neon Bottom Navigation Dock */}
      <nav className="nav">
        <div className="in">
          {navItems.map((item) => (
            <button
              key={item.k}
              type="button"
              className={page === item.k ? 'on' : ''}
              onClick={() => navigateTab(item.k)}
            >
              {item.icon}
              <span>{item.label}</span>
              {item.badge != null && item.badge > 0 && <b className="badge">{item.badge}</b>}
            </button>
          ))}
        </div>
      </nav>

      {/* Toasts */}
      <div className="toasts">
        {toasts.map((t) => (
          <div
            key={t.id}
            className={`toast ${t.kind}`}
            onClick={() => {
              setToasts((prev) => prev.filter((x) => x.id !== t.id));
              if (t.sig) navigateTab('signals');
            }}
          >
            {t.title}
          </div>
        ))}
      </div>

      {/* Notifications Drawer */}
      <NotificationsDrawer
        open={notifOpen}
        onClose={() => setNotifOpen(false)}
        notifications={notifications}
        pushSubscribed={pushSubscribed}
        onPushChange={setPushSubscribed}
        onMarkAllRead={handleMarkAllRead}
        onTestPush={handleTestPush}
      />

      {/* Unified PAPER / LIVE Mode Switch & Confirmation Modal */}
      <NeonModal
        open={modeModalOpen}
        onClose={() => {
          setModeModalOpen(false);
          setLiveConfirmStep(false);
        }}
        title={
          liveConfirmStep
            ? 'Final Confirmation to Enable LIVE Trading'
            : 'Trading Mode — PAPER vs LIVE'
        }
        subtitle="Strict isolation between Paper sandbox and live exchange funds"
        icon={
          activeTradingMode === 'LIVE' || liveConfirmStep ? (
            <ShieldAlert size={19} />
          ) : (
            <ShieldCheck size={19} />
          )
        }
        tone={activeTradingMode === 'LIVE' || liveConfirmStep ? 'red' : 'green'}
        maxWidth={500}
        footer={
          <>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setModeModalOpen(false);
                setLiveConfirmStep(false);
              }}
            >
              Close
            </button>
            <button
              type="button"
              className="btn pri"
              onClick={() => navigateTab('wallet')}
            >
              <Wallet size={15} />
              <span>Open Wallet & Exchanges</span>
            </button>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="grid g2" style={{ gap: 10 }}>
            <div
              className={`card ${activeTradingMode === 'PAPER' ? 'cx-card-green' : ''}`}
              style={{ marginBottom: 0, padding: 12 }}
            >
              <div className="row sb">
                <span className="b b-open">PAPER</span>
                {activeTradingMode === 'PAPER' && <span className="pos" style={{ fontSize: 11, fontWeight: 700 }}>Active</span>}
              </div>
              <div style={{ fontWeight: 700, marginTop: 6 }}>Isolated Paper Sandbox</div>
              <div className="hint" style={{ marginTop: 4 }}>
                Realistic simulation with zero exchange orders or real capital risk.
              </div>
              {activeTradingMode === 'LIVE' && (
                <button
                  type="button"
                  className="btn green sm"
                  style={{ width: '100%', marginTop: 10 }}
                  disabled={modeSwitchBusy}
                  onClick={() => handleSwitchTradingMode('PAPER')}
                >
                  Safe Switch to PAPER
                </button>
              )}
            </div>

            <div
              className={`card ${activeTradingMode === 'LIVE' ? 'cx-card-red' : ''}`}
              style={{ marginBottom: 0, padding: 12 }}
            >
              <div className="row sb">
                <span className="b b-short">LIVE</span>
                {activeTradingMode === 'LIVE' && <span className="neg" style={{ fontSize: 11, fontWeight: 700 }}>Active</span>}
              </div>
              <div style={{ fontWeight: 700, marginTop: 6 }}>Live Exchange Execution</div>
              <div className="hint" style={{ marginTop: 4 }}>
                {activeConn
                  ? `${activeConn.exchange.toUpperCase()} · ${activeConn.marketType}${activeConn.isTestnet ? ' (Testnet)' : ' (Real Funds)'}`
                  : 'Requires a connected exchange account and full pre-flight clearance.'}
              </div>
              {activeTradingMode === 'PAPER' && (
                <button
                  type="button"
                  className="btn red sm"
                  style={{ width: '100%', marginTop: 10 }}
                  disabled={modeSwitchBusy || !livePreFlight?.ready}
                  onClick={() => handleSwitchTradingMode('LIVE')}
                >
                  {liveConfirmStep ? 'Confirm Enable LIVE Now' : 'Request LIVE Activation'}
                </button>
              )}
            </div>
          </div>

          {liveConfirmStep && activeTradingMode === 'PAPER' && (
            <div className="card cx-card-red" style={{ marginBottom: 0, padding: 12 }}>
              <div className="row" style={{ gap: 8, color: '#ff9eb0', marginBottom: 6 }}>
                <AlertTriangle size={16} />
                <strong>Mandatory Warning Before Enabling LIVE Trading</strong>
              </div>
              <div className="hint" style={{ color: '#ffd5de' }}>
                Once enabled, orders will execute directly on your connected exchange account with real capital and backend SL/TP protection. Click “Confirm Enable LIVE Now” to proceed.
              </div>
            </div>
          )}

          {livePreFlight && (
            <div className="card cx-card-cyan" style={{ marginBottom: 0, padding: 12 }}>
              <div className="row sb" style={{ marginBottom: 8 }}>
                <strong style={{ fontSize: 12.5 }}>LIVE Pre-Flight Readiness</strong>
                <span className={`b ${livePreFlight.ready ? 'b-open' : 'b-pend'}`}>
                  {livePreFlight.ready ? 'Ready ✔' : 'Incomplete'}
                </span>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                {livePreFlight.checks.slice(0, 6).map((chk) => (
                  <div key={chk.key} className="row sb" style={{ fontSize: 11.5 }}>
                    <span className="row" style={{ gap: 6 }}>
                      {chk.ok ? (
                        <CheckCircle2 size={13} color="var(--green)" />
                      ) : (
                        <XCircle size={13} color="var(--red)" />
                      )}
                      <span>{chk.label}</span>
                    </span>
                    <span className={chk.ok ? 'pos' : 'neg'}>
                      {chk.ok ? 'Pass' : 'Required'}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </NeonModal>
    </>
  );
}

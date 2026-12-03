-- ============================================================================
-- CIPHER X PRO — Unified Final Production PostgreSQL Schema (V9.1)
-- Single idempotent script ready for a brand-new Supabase project (or re-runs).
-- Paste once into Supabase SQL Editor and run.
-- Covers: 24 tables, composite indexes, RLS policies, default plans seed,
--         and 5 atomic SECURITY DEFINER RPC functions (service_role only).
-- ============================================================================

DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pgcrypto;
EXCEPTION WHEN feature_not_supported OR undefined_file OR insufficient_privilege THEN
  NULL;
END $$;

-- ============================================================================
-- SECTION 1: Paper Trading, Signals & Background Engine Tables (1 - 11)
-- ============================================================================

-- 1. User Paper Trading Wallets (Default 10,000 USDT)
CREATE TABLE IF NOT EXISTS public.cx_wallets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL UNIQUE,
  balance_usdt NUMERIC(18, 6) NOT NULL DEFAULT 10000.000000,
  locked_margin_usdt NUMERIC(18, 6) NOT NULL DEFAULT 0.000000,
  realized_pnl_usdt NUMERIC(18, 6) NOT NULL DEFAULT 0.000000,
  total_fees_usdt NUMERIC(18, 6) NOT NULL DEFAULT 0.000000,
  total_funding_usdt NUMERIC(18, 6) NOT NULL DEFAULT 0.000000,
  daily_pnl_usdt NUMERIC(18, 6) NOT NULL DEFAULT 0.000000,
  daily_reset_date DATE NOT NULL DEFAULT CURRENT_DATE,
  initial_balance_usdt NUMERIC(18, 6) NOT NULL DEFAULT 10000.000000,
  simulation_run_id TEXT DEFAULT 'run-1',
  reset_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Immutable Wallet Financial Ledger with Idempotency Keys
CREATE TABLE IF NOT EXISTS public.cx_wallet_ledger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  op_type TEXT NOT NULL,
  symbol TEXT,
  position_id TEXT,
  amount_usdt NUMERIC(18, 6) NOT NULL,
  balance_after_usdt NUMERIC(18, 6) NOT NULL,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cx_wallet_ledger_idem_uniq UNIQUE (user_id, idempotency_key)
);

-- 3. Paper Positions & Trade History
CREATE TABLE IF NOT EXISTS public.cx_paper_trades (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('LONG', 'SHORT')),
  order_type TEXT NOT NULL CHECK (order_type IN ('MARKET', 'LIMIT')),
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'OPEN', 'CLOSED', 'CANCELLED', 'LIQUIDATED')),
  score INTEGER NOT NULL DEFAULT 0,
  tier TEXT NOT NULL DEFAULT 'GOOD',
  mode TEXT NOT NULL DEFAULT 'intraday',
  entry_kind TEXT DEFAULT 'CONFIRMED_ENTRY',
  entry_price NUMERIC(20, 8) NOT NULL,
  stop_loss NUMERIC(20, 8) NOT NULL,
  stop_current NUMERIC(20, 8) NOT NULL,
  liq_price NUMERIC(20, 8) NOT NULL,
  mark_price_last NUMERIC(20, 8),
  maintenance_margin_rate NUMERIC(10, 6) NOT NULL DEFAULT 0.005,
  maintenance_margin_usdt NUMERIC(18, 6) NOT NULL DEFAULT 0,
  leverage NUMERIC(8, 2) NOT NULL,
  qty NUMERIC(20, 8) NOT NULL,
  remaining_qty NUMERIC(20, 8) NOT NULL,
  notional_usdt NUMERIC(18, 6) NOT NULL,
  margin_usdt NUMERIC(18, 6) NOT NULL,
  tps_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  fees_usdt NUMERIC(18, 6) NOT NULL DEFAULT 0,
  slippage_usdt NUMERIC(18, 6) NOT NULL DEFAULT 0,
  funding_usdt NUMERIC(18, 6) NOT NULL DEFAULT 0,
  realized_pnl_usdt NUMERIC(18, 6) NOT NULL DEFAULT 0,
  net_pnl_usdt NUMERIC(18, 6) NOT NULL DEFAULT 0,
  r_multiple NUMERIC(10, 4),
  outcome TEXT,
  exit_price NUMERIC(20, 8),
  last_funding_ts BIGINT DEFAULT 0,
  safety_buffer_pct NUMERIC(8, 4) NOT NULL DEFAULT 0,
  liq_warning_sent BOOLEAN NOT NULL DEFAULT FALSE,
  simulation_run_id TEXT DEFAULT 'run-1',
  opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  filled_at TIMESTAMPTZ,
  closed_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  archived_at TIMESTAMPTZ,
  meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT cx_paper_trades_idem_uniq UNIQUE (user_id, idempotency_key)
);

-- 4. Auto-Trading, Risk Shield & Strategy Settings (Paper)
CREATE TABLE IF NOT EXISTS public.cx_bot_settings (
  user_id TEXT PRIMARY KEY,
  auto_trade_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  execution_mode TEXT NOT NULL DEFAULT 'MANUAL',
  emergency_stopped BOOLEAN NOT NULL DEFAULT FALSE,
  emergency_reason TEXT,
  mode TEXT NOT NULL DEFAULT 'intraday',
  risk_pct NUMERIC(6, 3) NOT NULL DEFAULT 1.000,
  max_leverage INTEGER NOT NULL DEFAULT 15,
  max_open_positions INTEGER NOT NULL DEFAULT 4,
  max_portfolio_heat_pct NUMERIC(6, 3) NOT NULL DEFAULT 6.000,
  max_same_side_positions INTEGER NOT NULL DEFAULT 3,
  equal_allocation_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  cash_reserve_pct NUMERIC(6, 2) NOT NULL DEFAULT 10.00,
  btc_filter_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  min_volume_usdt NUMERIC(18, 2) NOT NULL DEFAULT 25000000,
  max_spread_bps NUMERIC(8, 2) NOT NULL DEFAULT 8.00,
  daily_loss_limit_usdt NUMERIC(18, 6) NOT NULL DEFAULT 500.000000,
  daily_loss_limit_pct NUMERIC(6, 3) NOT NULL DEFAULT 5.000,
  min_liq_safety_pct NUMERIC(6, 3) NOT NULL DEFAULT 25.000,
  allowed_symbols JSONB NOT NULL DEFAULT '["BTCUSDT","ETHUSDT","SOLUSDT","BNBUSDT","XRPUSDT"]'::jsonb,
  min_tier TEXT NOT NULL DEFAULT 'GOOD',
  min_score INTEGER NOT NULL DEFAULT 70,
  strong_score INTEGER NOT NULL DEFAULT 80,
  watch_score INTEGER NOT NULL DEFAULT 62,
  early_trigger_tf TEXT NOT NULL DEFAULT '15m',
  tp_pcts_json JSONB NOT NULL DEFAULT '[40, 35, 25]'::jsonb,
  limit_expire_bars INTEGER NOT NULL DEFAULT 8,
  cancel_chased_atr NUMERIC(6, 2) NOT NULL DEFAULT 2.40,
  allow_reentry BOOLEAN NOT NULL DEFAULT TRUE,
  reentry_cooldown_bars INTEGER NOT NULL DEFAULT 6,
  trailing_stop_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  taker_fee NUMERIC(10, 6) NOT NULL DEFAULT 0.0005,
  maker_fee NUMERIC(10, 6) NOT NULL DEFAULT 0.0002,
  slippage NUMERIC(10, 6) NOT NULL DEFAULT 0.0002,
  smart_profit_shield BOOLEAN NOT NULL DEFAULT TRUE,
  smart_tp_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  smart_tp_min_r NUMERIC(6, 3) NOT NULL DEFAULT 0.600,
  smart_tp_partial_pct INTEGER NOT NULL DEFAULT 50,
  smart_tp_sensitivity TEXT NOT NULL DEFAULT 'balanced',
  filter_flags_json JSONB NOT NULL DEFAULT '{"useFvg":true,"useOb":true,"useChochBos":true,"useMomentum":true,"useOrderFlow":true,"btcShockBlock":true}'::jsonb,
  notify_prefs_json JSONB NOT NULL DEFAULT '{"browser":true,"push":true,"sound":true,"onOpen":true,"onClose":true,"onRisk":true,"onError":true}'::jsonb,
  early_weights_json JSONB,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. In-App & Push Notifications Log
CREATE TABLE IF NOT EXISTS public.cx_notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info',
  symbol TEXT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. Web Push Subscriptions
CREATE TABLE IF NOT EXISTS public.cx_push_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 7. Signals History
CREATE TABLE IF NOT EXISTS public.cx_signals (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  payload JSONB NOT NULL,
  status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 8. Persistent Worker & Engine Heartbeat State
CREATE TABLE IF NOT EXISTS public.cx_engine_state (
  user_id TEXT PRIMARY KEY,
  worker_id TEXT NOT NULL DEFAULT 'main-worker',
  worker_status TEXT NOT NULL DEFAULT 'STOPPED',
  execution_mode TEXT NOT NULL DEFAULT 'MANUAL',
  last_heartbeat_at TIMESTAMPTZ,
  last_scan_at TIMESTAMPTZ,
  last_signal_eval_at TIMESTAMPTZ,
  last_trade_exec_at TIMESTAMPTZ,
  started_at TIMESTAMPTZ,
  symbols_scanned INTEGER NOT NULL DEFAULT 0,
  active_signals_count INTEGER NOT NULL DEFAULT 0,
  open_positions_count INTEGER NOT NULL DEFAULT 0,
  pending_orders_count INTEGER NOT NULL DEFAULT 0,
  trades_today INTEGER NOT NULL DEFAULT 0,
  cycles_completed INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  consecutive_errors INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 9. Backend Engine Decision & Diagnostic Logs
CREATE TABLE IF NOT EXISTS public.cx_engine_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  level TEXT NOT NULL DEFAULT 'INFO',
  category TEXT NOT NULL DEFAULT 'WORKER',
  symbol TEXT,
  message TEXT NOT NULL,
  details_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 10. Signal Analytics & Learning Telemetry
CREATE TABLE IF NOT EXISTS public.cx_signal_analytics (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  strategy_mode TEXT NOT NULL,
  entry_kind TEXT NOT NULL DEFAULT 'EARLY_ENTRY',
  entry_status TEXT NOT NULL DEFAULT 'EARLY',
  timeframe TEXT NOT NULL DEFAULT '15m',
  regime TEXT NOT NULL DEFAULT 'range',
  score NUMERIC(6, 2) NOT NULL DEFAULT 0,
  raw_score NUMERIC(6, 2) NOT NULL DEFAULT 0,
  signal_price NUMERIC(20, 8) NOT NULL DEFAULT 0,
  entry_price NUMERIC(20, 8) NOT NULL DEFAULT 0,
  fill_price NUMERIC(20, 8),
  distance_moved_pct NUMERIC(8, 4) NOT NULL DEFAULT 0,
  delay_ms BIGINT,
  still_valid BOOLEAN NOT NULL DEFAULT TRUE,
  early_reason TEXT,
  confirm_factors_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  missing_confirmations_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  score_breakdown_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  taken_by_user_or_auto BOOLEAN NOT NULL DEFAULT FALSE,
  position_id TEXT,
  outcome TEXT,
  close_reason TEXT,
  net_r NUMERIC(10, 4),
  net_pnl_usdt NUMERIC(18, 6),
  mfe_r NUMERIC(10, 4),
  mae_r NUMERIC(10, 4),
  tp1_hit BOOLEAN NOT NULL DEFAULT FALSE,
  tp2_hit BOOLEAN NOT NULL DEFAULT FALSE,
  tp3_hit BOOLEAN NOT NULL DEFAULT FALSE,
  was_late_entry BOOLEAN NOT NULL DEFAULT FALSE,
  missed_opportunity BOOLEAN NOT NULL DEFAULT FALSE,
  simulation_run_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ
);

-- 11. Versioned Adaptive Strategy Weights (Rollback-Safe)
CREATE TABLE IF NOT EXISTS public.cx_strategy_weights (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  strategy_mode TEXT NOT NULL DEFAULT 'early',
  weights_json JSONB NOT NULL,
  note TEXT,
  proposal_id TEXT,
  metrics_summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- SECTION 2: Multi-Tenant Platform, Subscriptions, Live Trading & Audit (12 - 23)
-- ============================================================================

-- 12. User Profiles & Roles
CREATE TABLE IF NOT EXISTS public.cx_profiles (
  user_id TEXT PRIMARY KEY,
  email TEXT,
  display_name TEXT,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'banned')),
  active_plan_id TEXT,
  subscription_status TEXT NOT NULL DEFAULT 'NONE',
  devices_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 13. Configurable Subscription Plans
CREATE TABLE IF NOT EXISTS public.cx_subscription_plans (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  name_ar TEXT NOT NULL,
  price_usd NUMERIC(12, 2) NOT NULL DEFAULT 0,
  duration_days INTEGER NOT NULL DEFAULT 30,
  max_devices INTEGER NOT NULL DEFAULT 2,
  max_strategies INTEGER NOT NULL DEFAULT 4,
  allow_auto_trade BOOLEAN NOT NULL DEFAULT TRUE,
  allow_early_entry BOOLEAN NOT NULL DEFAULT TRUE,
  allow_paper BOOLEAN NOT NULL DEFAULT TRUE,
  allow_live BOOLEAN NOT NULL DEFAULT FALSE,
  allowed_exchanges_json JSONB NOT NULL DEFAULT '["binance","mexc"]'::jsonb,
  allow_analytics BOOLEAN NOT NULL DEFAULT TRUE,
  allow_notifications BOOLEAN NOT NULL DEFAULT TRUE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 14. Hashed Activation Codes (Raw codes never stored in plaintext)
CREATE TABLE IF NOT EXISTS public.cx_activation_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  code_prefix TEXT NOT NULL,
  plan_id TEXT NOT NULL REFERENCES public.cx_subscription_plans(id) ON DELETE RESTRICT,
  plan_code TEXT NOT NULL,
  tier_type TEXT NOT NULL DEFAULT 'paid' CHECK (tier_type IN ('free', 'trial', 'paid', 'vip', 'custom')),
  duration_days INTEGER NOT NULL DEFAULT 30,
  max_uses INTEGER NOT NULL DEFAULT 1,
  uses_count INTEGER NOT NULL DEFAULT 0,
  max_devices INTEGER NOT NULL DEFAULT 2,
  allow_reactivation BOOLEAN NOT NULL DEFAULT FALSE,
  bound_user_id TEXT,
  status TEXT NOT NULL DEFAULT 'UNUSED' CHECK (status IN ('UNUSED', 'ACTIVE', 'EXPIRED', 'REVOKED', 'SUSPENDED')),
  valid_from TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  activated_at TIMESTAMPTZ,
  activated_by TEXT,
  notes TEXT,
  created_by TEXT NOT NULL DEFAULT 'admin',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 15. User Subscriptions
CREATE TABLE IF NOT EXISTS public.cx_subscriptions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  plan_id TEXT NOT NULL REFERENCES public.cx_subscription_plans(id) ON DELETE RESTRICT,
  code_id TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'EXPIRED', 'SUSPENDED', 'CANCELLED')),
  tier_type TEXT NOT NULL DEFAULT 'paid',
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  auto_renew BOOLEAN NOT NULL DEFAULT FALSE,
  devices_used_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 16. Activation & Renewal Events
CREATE TABLE IF NOT EXISTS public.cx_activation_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  code_id TEXT,
  subscription_id TEXT,
  event_type TEXT NOT NULL,
  device_id TEXT,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 17. Encrypted Exchange Connections (Binance & MEXC)
CREATE TABLE IF NOT EXISTS public.cx_exchange_connections (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  exchange TEXT NOT NULL CHECK (exchange IN ('binance', 'mexc')),
  market_type TEXT NOT NULL DEFAULT 'futures' CHECK (market_type IN ('futures', 'spot')),
  is_testnet BOOLEAN NOT NULL DEFAULT FALSE,
  label TEXT NOT NULL DEFAULT '',
  api_key_enc TEXT NOT NULL,
  api_secret_enc TEXT NOT NULL,
  api_key_masked TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'NOT_CONNECTED' CHECK (status IN ('NOT_CONNECTED', 'CONNECTING', 'CONNECTED', 'CONNECTION_ERROR', 'API_INVALID', 'PERMISSION_ERROR')),
  permissions_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_connected_at TIMESTAMPTZ,
  last_error TEXT,
  account_meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT cx_exchange_conn_uniq UNIQUE (user_id, exchange, market_type, is_testnet)
);

-- 18. Isolated Live Trading Settings (Separate from Paper cx_bot_settings)
CREATE TABLE IF NOT EXISTS public.cx_live_settings (
  user_id TEXT PRIMARY KEY,
  trading_mode TEXT NOT NULL DEFAULT 'PAPER' CHECK (trading_mode IN ('PAPER', 'LIVE')),
  active_connection_id TEXT,
  live_confirmed_at TIMESTAMPTZ,
  live_emergency_stopped BOOLEAN NOT NULL DEFAULT FALSE,
  live_emergency_reason TEXT,
  live_emergency_at TIMESTAMPTZ,
  live_emergency_close_on_stop BOOLEAN NOT NULL DEFAULT FALSE,
  manage_open_on_live_off BOOLEAN NOT NULL DEFAULT TRUE,
  auto_trade_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  risk_pct NUMERIC(6, 3) NOT NULL DEFAULT 0.500,
  max_leverage INTEGER NOT NULL DEFAULT 5,
  max_open_positions INTEGER NOT NULL DEFAULT 2,
  max_portfolio_heat_pct NUMERIC(6, 3) NOT NULL DEFAULT 3.000,
  max_position_size_usdt NUMERIC(18, 2) NOT NULL DEFAULT 500.00,
  max_asset_exposure_pct NUMERIC(6, 2) NOT NULL DEFAULT 25.00,
  max_same_side_positions INTEGER NOT NULL DEFAULT 2,
  daily_loss_limit_usdt NUMERIC(18, 2) NOT NULL DEFAULT 100.00,
  max_spread_bps NUMERIC(8, 2) NOT NULL DEFAULT 6.00,
  min_volume_usdt NUMERIC(18, 2) NOT NULL DEFAULT 50000000,
  min_liq_safety_pct NUMERIC(6, 2) NOT NULL DEFAULT 30.00,
  cooldown_sec INTEGER NOT NULL DEFAULT 120,
  allowed_symbols_json JSONB NOT NULL DEFAULT '["BTCUSDT","ETHUSDT","SOLUSDT"]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 19. Live Account Snapshots
CREATE TABLE IF NOT EXISTS public.cx_live_account_snapshots (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  exchange TEXT NOT NULL,
  market_type TEXT NOT NULL,
  is_testnet BOOLEAN NOT NULL DEFAULT FALSE,
  total_balance_usdt NUMERIC(18, 6) NOT NULL DEFAULT 0,
  available_balance_usdt NUMERIC(18, 6) NOT NULL DEFAULT 0,
  margin_used_usdt NUMERIC(18, 6) NOT NULL DEFAULT 0,
  unrealized_pnl_usdt NUMERIC(18, 6) NOT NULL DEFAULT 0,
  realized_pnl_usdt NUMERIC(18, 6) NOT NULL DEFAULT 0,
  assets_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  account_status TEXT NOT NULL DEFAULT 'UNKNOWN',
  last_sync_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 20. Live Positions (Strictly isolated from cx_paper_trades)
CREATE TABLE IF NOT EXISTS public.cx_live_positions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  exchange TEXT NOT NULL,
  market_type TEXT NOT NULL,
  is_testnet BOOLEAN NOT NULL DEFAULT FALSE,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('LONG', 'SHORT')),
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'CLOSING', 'PARTIALLY_CLOSED', 'CLOSED', 'CLOSE_FAILED', 'EMERGENCY', 'LIQUIDATED')),
  qty NUMERIC(20, 8) NOT NULL,
  remaining_qty NUMERIC(20, 8) NOT NULL,
  protected_qty NUMERIC(20, 8) NOT NULL DEFAULT 0,
  entry_price NUMERIC(20, 8) NOT NULL,
  mark_price NUMERIC(20, 8) NOT NULL,
  stop_loss NUMERIC(20, 8),
  take_profit NUMERIC(20, 8),
  liq_price NUMERIC(20, 8),
  leverage NUMERIC(8, 2) NOT NULL DEFAULT 1,
  margin_usdt NUMERIC(18, 6) NOT NULL DEFAULT 0,
  unrealized_pnl_usdt NUMERIC(18, 6) NOT NULL DEFAULT 0,
  realized_pnl_usdt NUMERIC(18, 6) NOT NULL DEFAULT 0,
  fees_usdt NUMERIC(18, 6) NOT NULL DEFAULT 0,
  funding_fees_usdt NUMERIC(18, 6) NOT NULL DEFAULT 0,
  fee_unknown BOOLEAN NOT NULL DEFAULT FALSE,
  protection_status TEXT NOT NULL DEFAULT 'ACTIVE_PROTECTED',
  sl_order_id TEXT,
  tp_order_id TEXT,
  tp_order_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  price_source TEXT,
  reconciliation_status TEXT,
  reconciliation_note TEXT,
  strategy_mode TEXT,
  score INTEGER DEFAULT 0,
  managed_after_live_off BOOLEAN NOT NULL DEFAULT TRUE,
  opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ,
  meta_json JSONB NOT NULL DEFAULT '{}'::jsonb
);

-- 21. Live Orders Audit & Reconciliation
CREATE TABLE IF NOT EXISTS public.cx_live_orders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  exchange TEXT NOT NULL,
  market_type TEXT NOT NULL,
  symbol TEXT NOT NULL,
  client_order_id TEXT NOT NULL UNIQUE,
  exchange_order_id TEXT,
  side TEXT NOT NULL,
  order_type TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'ENTRY',
  status TEXT NOT NULL,
  price NUMERIC(20, 8),
  stop_price NUMERIC(20, 8),
  qty NUMERIC(20, 8) NOT NULL,
  executed_qty NUMERIC(20, 8) NOT NULL DEFAULT 0,
  avg_price NUMERIC(20, 8),
  filled_avg_price NUMERIC(20, 8),
  fee_usdt NUMERIC(18, 6) NOT NULL DEFAULT 0,
  fee_unknown BOOLEAN NOT NULL DEFAULT FALSE,
  raw_status TEXT,
  error_message TEXT,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 22. Verified Payment Records (Separated strictly from Free/Promo codes)
CREATE TABLE IF NOT EXISTS public.cx_payment_records (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  subscription_id TEXT,
  plan_id TEXT,
  amount_usd NUMERIC(12, 2) NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'USD',
  payment_source TEXT NOT NULL DEFAULT 'manual_admin',
  payment_type TEXT NOT NULL DEFAULT 'Paid' CHECK (payment_type IN ('Paid', 'Free', 'Promotional', 'Comped', 'Pending', 'Refunded')),
  transaction_ref TEXT,
  status TEXT NOT NULL DEFAULT 'Paid' CHECK (status IN ('Paid', 'Pending', 'Refunded', 'Failed')),
  notes TEXT,
  recorded_by TEXT NOT NULL DEFAULT 'admin',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 23. Immutable Security & Admin Audit Logs
CREATE TABLE IF NOT EXISTS public.cx_audit_logs (
  id TEXT PRIMARY KEY,
  actor_user_id TEXT NOT NULL,
  actor_role TEXT NOT NULL DEFAULT 'user',
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  outcome TEXT NOT NULL DEFAULT 'SUCCESS',
  reason TEXT,
  source_hint TEXT,
  meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- SECTION 2B: Non-Destructive Column & Constraint Evolution (Preserves Data)
-- Ensures older installations receive all V9.1 columns without DROP/RECREATE.
-- ============================================================================

ALTER TABLE IF EXISTS public.cx_wallets
  ADD COLUMN IF NOT EXISTS simulation_run_id TEXT DEFAULT 'run-1',
  ADD COLUMN IF NOT EXISTS reset_at TIMESTAMPTZ;

ALTER TABLE IF EXISTS public.cx_paper_trades
  ADD COLUMN IF NOT EXISTS entry_kind TEXT DEFAULT 'CONFIRMED_ENTRY',
  ADD COLUMN IF NOT EXISTS simulation_run_id TEXT DEFAULT 'run-1',
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;

ALTER TABLE IF EXISTS public.cx_bot_settings
  ADD COLUMN IF NOT EXISTS execution_mode TEXT NOT NULL DEFAULT 'MANUAL',
  ADD COLUMN IF NOT EXISTS equal_allocation_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS cash_reserve_pct NUMERIC(6, 2) NOT NULL DEFAULT 10.00,
  ADD COLUMN IF NOT EXISTS max_portfolio_heat_pct NUMERIC(6, 3) NOT NULL DEFAULT 6.000,
  ADD COLUMN IF NOT EXISTS max_same_side_positions INTEGER NOT NULL DEFAULT 3,
  ADD COLUMN IF NOT EXISTS early_trigger_tf TEXT NOT NULL DEFAULT '15m',
  ADD COLUMN IF NOT EXISTS tp_pcts_json JSONB NOT NULL DEFAULT '[40, 35, 25]'::jsonb,
  ADD COLUMN IF NOT EXISTS limit_expire_bars INTEGER NOT NULL DEFAULT 8,
  ADD COLUMN IF NOT EXISTS cancel_chased_atr NUMERIC(6, 2) NOT NULL DEFAULT 2.40,
  ADD COLUMN IF NOT EXISTS allow_reentry BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS reentry_cooldown_bars INTEGER NOT NULL DEFAULT 6,
  ADD COLUMN IF NOT EXISTS trailing_stop_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS smart_profit_shield BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS smart_tp_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS smart_tp_min_r NUMERIC(6, 3) NOT NULL DEFAULT 0.600,
  ADD COLUMN IF NOT EXISTS smart_tp_partial_pct INTEGER NOT NULL DEFAULT 50,
  ADD COLUMN IF NOT EXISTS smart_tp_sensitivity TEXT NOT NULL DEFAULT 'balanced',
  ADD COLUMN IF NOT EXISTS filter_flags_json JSONB NOT NULL DEFAULT '{"useFvg":true,"useOb":true,"useChochBos":true,"useMomentum":true,"useOrderFlow":true,"btcShockBlock":true}'::jsonb,
  ADD COLUMN IF NOT EXISTS notify_prefs_json JSONB NOT NULL DEFAULT '{"browser":true,"push":true,"sound":true,"onOpen":true,"onClose":true,"onRisk":true,"onError":true}'::jsonb,
  ADD COLUMN IF NOT EXISTS early_weights_json JSONB;

ALTER TABLE IF EXISTS public.cx_live_positions
  ADD COLUMN IF NOT EXISTS protected_qty NUMERIC(20, 8) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS funding_fees_usdt NUMERIC(18, 6) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS fee_unknown BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS protection_status TEXT NOT NULL DEFAULT 'ACTIVE_PROTECTED',
  ADD COLUMN IF NOT EXISTS sl_order_id TEXT,
  ADD COLUMN IF NOT EXISTS tp_order_id TEXT,
  ADD COLUMN IF NOT EXISTS tp_order_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS price_source TEXT,
  ADD COLUMN IF NOT EXISTS reconciliation_status TEXT,
  ADD COLUMN IF NOT EXISTS reconciliation_note TEXT;

ALTER TABLE IF EXISTS public.cx_live_orders
  ADD COLUMN IF NOT EXISTS filled_avg_price NUMERIC(20, 8),
  ADD COLUMN IF NOT EXISTS fee_unknown BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;

-- ============================================================================
-- SECTION 3: Performance Indexes
-- ============================================================================

CREATE INDEX IF NOT EXISTS idx_cx_paper_trades_user_status ON public.cx_paper_trades(user_id, status);
CREATE INDEX IF NOT EXISTS idx_cx_paper_trades_archived ON public.cx_paper_trades(user_id, archived_at);
CREATE INDEX IF NOT EXISTS idx_cx_wallet_ledger_user_time ON public.cx_wallet_ledger(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cx_notifications_user_time ON public.cx_notifications(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cx_signals_user_updated ON public.cx_signals(user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_cx_engine_logs_user_time ON public.cx_engine_logs(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cx_signal_analytics_user_time ON public.cx_signal_analytics(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cx_strategy_weights_user_ver ON public.cx_strategy_weights(user_id, version DESC);
CREATE INDEX IF NOT EXISTS idx_cx_subs_user_status ON public.cx_subscriptions(user_id, status, expires_at DESC);
CREATE INDEX IF NOT EXISTS idx_cx_codes_status ON public.cx_activation_codes(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cx_activation_events_user ON public.cx_activation_events(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cx_exchange_conn_user ON public.cx_exchange_connections(user_id);
CREATE INDEX IF NOT EXISTS idx_cx_live_snap_user_sync ON public.cx_live_account_snapshots(user_id, last_sync_at DESC);
CREATE INDEX IF NOT EXISTS idx_cx_live_pos_user_status ON public.cx_live_positions(user_id, status);
CREATE INDEX IF NOT EXISTS idx_cx_live_pos_user_conn ON public.cx_live_positions(user_id, connection_id, status);
CREATE INDEX IF NOT EXISTS idx_cx_live_orders_user_time ON public.cx_live_orders(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cx_audit_logs_time ON public.cx_audit_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cx_audit_logs_actor ON public.cx_audit_logs(actor_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cx_payments_time ON public.cx_payment_records(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cx_payments_user ON public.cx_payment_records(user_id, created_at DESC);

-- ============================================================================
-- SECTION 4: Row Level Security (RLS) & Policies (Tables 1 - 23)
-- ============================================================================

ALTER TABLE public.cx_wallets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cx_wallet_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cx_paper_trades ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cx_bot_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cx_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cx_push_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cx_signals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cx_engine_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cx_engine_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cx_signal_analytics ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cx_strategy_weights ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cx_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cx_subscription_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cx_activation_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cx_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cx_activation_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cx_exchange_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cx_live_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cx_live_account_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cx_live_positions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cx_live_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cx_payment_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cx_audit_logs ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'cx_wallets' AND policyname = 'cx_wallets_owner') THEN
    CREATE POLICY cx_wallets_owner ON public.cx_wallets FOR ALL USING (auth.uid()::text = user_id) WITH CHECK (auth.uid()::text = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'cx_wallet_ledger' AND policyname = 'cx_wallet_ledger_owner') THEN
    CREATE POLICY cx_wallet_ledger_owner ON public.cx_wallet_ledger FOR SELECT USING (auth.uid()::text = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'cx_paper_trades' AND policyname = 'cx_paper_trades_owner') THEN
    CREATE POLICY cx_paper_trades_owner ON public.cx_paper_trades FOR ALL USING (auth.uid()::text = user_id) WITH CHECK (auth.uid()::text = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'cx_bot_settings' AND policyname = 'cx_bot_settings_owner') THEN
    CREATE POLICY cx_bot_settings_owner ON public.cx_bot_settings FOR ALL USING (auth.uid()::text = user_id) WITH CHECK (auth.uid()::text = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'cx_notifications' AND policyname = 'cx_notifications_owner') THEN
    CREATE POLICY cx_notifications_owner ON public.cx_notifications FOR ALL USING (auth.uid()::text = user_id) WITH CHECK (auth.uid()::text = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'cx_push_subscriptions' AND policyname = 'cx_push_subscriptions_owner') THEN
    CREATE POLICY cx_push_subscriptions_owner ON public.cx_push_subscriptions FOR ALL USING (auth.uid()::text = user_id) WITH CHECK (auth.uid()::text = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'cx_signals' AND policyname = 'cx_signals_owner') THEN
    CREATE POLICY cx_signals_owner ON public.cx_signals FOR ALL USING (auth.uid()::text = user_id) WITH CHECK (auth.uid()::text = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'cx_engine_state' AND policyname = 'cx_engine_state_owner') THEN
    CREATE POLICY cx_engine_state_owner ON public.cx_engine_state FOR ALL USING (auth.uid()::text = user_id) WITH CHECK (auth.uid()::text = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'cx_engine_logs' AND policyname = 'cx_engine_logs_owner') THEN
    CREATE POLICY cx_engine_logs_owner ON public.cx_engine_logs FOR ALL USING (auth.uid()::text = user_id) WITH CHECK (auth.uid()::text = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'cx_signal_analytics' AND policyname = 'cx_signal_analytics_owner') THEN
    CREATE POLICY cx_signal_analytics_owner ON public.cx_signal_analytics FOR ALL USING (auth.uid()::text = user_id) WITH CHECK (auth.uid()::text = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'cx_strategy_weights' AND policyname = 'cx_strategy_weights_owner') THEN
    CREATE POLICY cx_strategy_weights_owner ON public.cx_strategy_weights FOR ALL USING (auth.uid()::text = user_id) WITH CHECK (auth.uid()::text = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'cx_profiles' AND policyname = 'cx_profiles_owner_or_admin') THEN
    CREATE POLICY cx_profiles_owner_or_admin ON public.cx_profiles FOR SELECT USING (auth.uid()::text = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'cx_subscription_plans' AND policyname = 'cx_plans_read_active') THEN
    CREATE POLICY cx_plans_read_active ON public.cx_subscription_plans FOR SELECT USING (is_active = TRUE);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'cx_subscriptions' AND policyname = 'cx_subscriptions_owner') THEN
    CREATE POLICY cx_subscriptions_owner ON public.cx_subscriptions FOR SELECT USING (auth.uid()::text = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'cx_activation_events' AND policyname = 'cx_activation_events_owner') THEN
    CREATE POLICY cx_activation_events_owner ON public.cx_activation_events FOR SELECT USING (auth.uid()::text = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'cx_exchange_connections' AND policyname = 'cx_exchange_conn_owner') THEN
    CREATE POLICY cx_exchange_conn_owner ON public.cx_exchange_connections FOR ALL USING (auth.uid()::text = user_id) WITH CHECK (auth.uid()::text = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'cx_live_settings' AND policyname = 'cx_live_settings_owner') THEN
    CREATE POLICY cx_live_settings_owner ON public.cx_live_settings FOR ALL USING (auth.uid()::text = user_id) WITH CHECK (auth.uid()::text = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'cx_live_account_snapshots' AND policyname = 'cx_live_snap_owner') THEN
    CREATE POLICY cx_live_snap_owner ON public.cx_live_account_snapshots FOR SELECT USING (auth.uid()::text = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'cx_live_positions' AND policyname = 'cx_live_pos_owner') THEN
    CREATE POLICY cx_live_pos_owner ON public.cx_live_positions FOR ALL USING (auth.uid()::text = user_id) WITH CHECK (auth.uid()::text = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'cx_live_orders' AND policyname = 'cx_live_orders_owner') THEN
    CREATE POLICY cx_live_orders_owner ON public.cx_live_orders FOR ALL USING (auth.uid()::text = user_id) WITH CHECK (auth.uid()::text = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'cx_payment_records' AND policyname = 'cx_payments_owner_read') THEN
    CREATE POLICY cx_payments_owner_read ON public.cx_payment_records FOR SELECT USING (auth.uid()::text = user_id);
  END IF;
END $$;

-- ============================================================================
-- SECTION 5: Default Subscription Plans Seed (Idempotent)
-- ============================================================================

INSERT INTO public.cx_subscription_plans (
  id, code, name, name_ar, price_usd, duration_days, max_devices, max_strategies,
  allow_auto_trade, allow_early_entry, allow_paper, allow_live,
  allowed_exchanges_json, allow_analytics, allow_notifications, is_active
) VALUES
  ('plan-trial', 'TRIAL_7D', 'Trial Pass', 'باقة التجربة المجانية', 0, 7, 1, 2, FALSE, TRUE, TRUE, FALSE, '["binance"]'::jsonb, TRUE, TRUE, TRUE),
  ('plan-basic', 'BASIC_30D', 'Basic Trader', 'الباقة الأساسية (Paper + Signals)', 29, 30, 2, 3, TRUE, TRUE, TRUE, FALSE, '["binance","mexc"]'::jsonb, TRUE, TRUE, TRUE),
  ('plan-pro', 'PRO_30D', 'Pro Live', 'الباقة الاحترافية (تداول حقيقي)', 79, 30, 3, 4, TRUE, TRUE, TRUE, TRUE, '["binance","mexc"]'::jsonb, TRUE, TRUE, TRUE),
  ('plan-elite', 'ELITE_90D', 'Elite Institutional', 'باقة النخبة المؤسسية', 199, 90, 5, 4, TRUE, TRUE, TRUE, TRUE, '["binance","mexc"]'::jsonb, TRUE, TRUE, TRUE)
ON CONFLICT (id) DO NOTHING;

-- ============================================================================
-- SECTION 6: Atomic Wallet Ledger RPC (service_role only)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.cx_apply_wallet_op(
  p_user_id TEXT,
  p_idempotency_key TEXT,
  p_op_type TEXT,
  p_symbol TEXT,
  p_position_id TEXT,
  p_balance_delta NUMERIC,
  p_margin_delta NUMERIC,
  p_realized_delta NUMERIC,
  p_fee_delta NUMERIC,
  p_funding_delta NUMERIC,
  p_note TEXT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_wallet public.cx_wallets%ROWTYPE;
  v_new_balance NUMERIC;
  v_new_margin NUMERIC;
BEGIN
  IF p_user_id IS NULL OR length(btrim(p_user_id)) = 0 OR length(p_user_id) > 128 THEN
    RAISE EXCEPTION 'INVALID_USER_ID';
  END IF;
  IF p_idempotency_key IS NULL OR length(btrim(p_idempotency_key)) = 0 OR length(p_idempotency_key) > 256 THEN
    RAISE EXCEPTION 'INVALID_IDEMPOTENCY_KEY';
  END IF;
  IF p_op_type IS NULL OR p_op_type NOT IN (
    'INIT',
    'SET_CAPITAL',
    'RESET_WALLET',
    'RESET_SIMULATION',
    'OPEN_TRADE',
    'MARGIN_LOCK',
    'OPEN_FEE',
    'PARTIAL_TP',
    'SMART_TP',
    'CLOSE_PNL',
    'LIQUIDATION',
    'MARGIN_RELEASE',
    'FUNDING'
  ) THEN
    RAISE EXCEPTION 'INVALID_OP_TYPE';
  END IF;

  IF p_balance_delta IS NULL OR p_margin_delta IS NULL OR p_realized_delta IS NULL
     OR p_fee_delta IS NULL OR p_funding_delta IS NULL
     OR p_balance_delta = 'NaN'::numeric OR p_margin_delta = 'NaN'::numeric
     OR p_realized_delta = 'NaN'::numeric OR p_fee_delta = 'NaN'::numeric
     OR p_funding_delta = 'NaN'::numeric THEN
    RAISE EXCEPTION 'INVALID_NUMERIC_DELTA';
  END IF;

  INSERT INTO public.cx_wallets (user_id) VALUES (p_user_id) ON CONFLICT (user_id) DO NOTHING;

  SELECT * INTO v_wallet FROM public.cx_wallets WHERE user_id = p_user_id FOR UPDATE;

  PERFORM 1 FROM public.cx_wallet_ledger WHERE user_id = p_user_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    RETURN jsonb_build_object('applied', FALSE, 'duplicate', TRUE, 'balance_usdt', v_wallet.balance_usdt);
  END IF;

  IF v_wallet.daily_reset_date < CURRENT_DATE THEN
    UPDATE public.cx_wallets SET daily_pnl_usdt = 0, daily_reset_date = CURRENT_DATE WHERE user_id = p_user_id;
    v_wallet.daily_pnl_usdt := 0;
  END IF;

  IF (v_wallet.balance_usdt + p_balance_delta) < -0.01
     AND p_op_type NOT IN ('CLOSE_PNL', 'LIQUIDATION', 'FUNDING', 'OPEN_FEE', 'SMART_TP') THEN
    RAISE EXCEPTION 'INSUFFICIENT_BALANCE';
  END IF;

  v_new_balance := GREATEST(0, v_wallet.balance_usdt + p_balance_delta);
  v_new_margin := GREATEST(0, v_wallet.locked_margin_usdt + p_margin_delta);

  IF p_op_type IN ('OPEN_TRADE', 'MARGIN_LOCK') AND v_new_margin > v_new_balance + 0.01 THEN
    RAISE EXCEPTION 'INSUFFICIENT_AVAILABLE_MARGIN';
  END IF;

  UPDATE public.cx_wallets
  SET balance_usdt = v_new_balance,
      locked_margin_usdt = v_new_margin,
      realized_pnl_usdt = realized_pnl_usdt + p_realized_delta,
      daily_pnl_usdt = daily_pnl_usdt + p_realized_delta,
      total_fees_usdt = total_fees_usdt + p_fee_delta,
      total_funding_usdt = total_funding_usdt + p_funding_delta,
      updated_at = NOW()
  WHERE user_id = p_user_id;

  INSERT INTO public.cx_wallet_ledger (
    user_id, idempotency_key, op_type, symbol, position_id, amount_usdt, balance_after_usdt, note
  ) VALUES (
    p_user_id, p_idempotency_key, p_op_type, p_symbol, p_position_id, p_balance_delta, v_new_balance, p_note
  );

  RETURN jsonb_build_object('applied', TRUE, 'duplicate', FALSE, 'balance_usdt', v_new_balance);
END;
$$;

REVOKE ALL ON FUNCTION public.cx_apply_wallet_op(
  TEXT, TEXT, TEXT, TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, TEXT
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.cx_apply_wallet_op(
  TEXT, TEXT, TEXT, TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, TEXT
) TO service_role;

-- ============================================================================
-- CIPHER X PRO V9.1 — Worker Lock Fencing Tokens & Strict Lease RPCs
-- ============================================================================

-- 24. Distributed Background Worker Lease Locks (Service Role Only)
CREATE TABLE IF NOT EXISTS public.cx_worker_locks (
  lock_key TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  fencing_token BIGINT NOT NULL DEFAULT 1
);

ALTER TABLE public.cx_worker_locks
  ADD COLUMN IF NOT EXISTS fencing_token BIGINT NOT NULL DEFAULT 1;

ALTER TABLE public.cx_worker_locks ENABLE ROW LEVEL SECURITY;

DROP FUNCTION IF EXISTS public.cx_acquire_worker_lock(TEXT, TEXT, BIGINT);
DROP FUNCTION IF EXISTS public.cx_renew_worker_lock(TEXT, TEXT, BIGINT);
DROP FUNCTION IF EXISTS public.cx_renew_worker_lock(TEXT, TEXT, BIGINT, BIGINT);
DROP FUNCTION IF EXISTS public.cx_release_worker_lock(TEXT, TEXT);
DROP FUNCTION IF EXISTS public.cx_release_worker_lock(TEXT, TEXT, BIGINT);
DROP FUNCTION IF EXISTS public.cx_verify_worker_lock(TEXT, TEXT, BIGINT);

CREATE OR REPLACE FUNCTION public.cx_acquire_worker_lock(
  p_lock_key TEXT,
  p_owner_id TEXT,
  p_ttl_ms BIGINT DEFAULT 30000
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner TEXT;
  v_token BIGINT;
  v_exp TIMESTAMPTZ;
  v_ttl INTERVAL;
BEGIN
  IF p_lock_key IS NULL OR length(btrim(p_lock_key)) = 0 OR p_owner_id IS NULL OR length(btrim(p_owner_id)) = 0 THEN
    RETURN jsonb_build_object('acquired', FALSE, 'fencing_token', NULL, 'expires_at', NULL);
  END IF;
  v_ttl := (GREATEST(250, COALESCE(p_ttl_ms, 30000))::text || ' milliseconds')::interval;

  INSERT INTO public.cx_worker_locks (lock_key, owner_id, acquired_at, expires_at, fencing_token)
  VALUES (p_lock_key, p_owner_id, NOW(), NOW() + v_ttl, 1)
  ON CONFLICT (lock_key) DO UPDATE
    SET owner_id = EXCLUDED.owner_id,
        acquired_at = NOW(),
        expires_at = NOW() + v_ttl,
        fencing_token = public.cx_worker_locks.fencing_token + 1
    WHERE public.cx_worker_locks.expires_at <= NOW()
  RETURNING owner_id, fencing_token, expires_at
  INTO v_owner, v_token, v_exp;

  IF v_owner = p_owner_id THEN
    RETURN jsonb_build_object('acquired', TRUE, 'fencing_token', v_token, 'expires_at', v_exp);
  END IF;
  RETURN jsonb_build_object('acquired', FALSE, 'fencing_token', NULL, 'expires_at', NULL);
END;
$$;

CREATE OR REPLACE FUNCTION public.cx_renew_worker_lock(
  p_lock_key TEXT,
  p_owner_id TEXT,
  p_ttl_ms BIGINT DEFAULT 30000,
  p_fencing_token BIGINT DEFAULT NULL
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_owner TEXT;
  v_ttl INTERVAL;
BEGIN
  IF p_lock_key IS NULL OR length(btrim(p_lock_key)) = 0 OR p_owner_id IS NULL OR length(btrim(p_owner_id)) = 0 THEN
    RETURN FALSE;
  END IF;
  v_ttl := (GREATEST(250, COALESCE(p_ttl_ms, 30000))::text || ' milliseconds')::interval;
  UPDATE public.cx_worker_locks
  SET expires_at = NOW() + v_ttl
  WHERE lock_key = p_lock_key
    AND owner_id = p_owner_id
    AND expires_at > NOW()
    AND (p_fencing_token IS NULL OR fencing_token = p_fencing_token)
  RETURNING owner_id INTO v_owner;

  RETURN v_owner = p_owner_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.cx_release_worker_lock(
  p_lock_key TEXT,
  p_owner_id TEXT,
  p_fencing_token BIGINT DEFAULT NULL
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_deleted INT;
BEGIN
  IF p_lock_key IS NULL OR length(btrim(p_lock_key)) = 0 OR p_owner_id IS NULL OR length(btrim(p_owner_id)) = 0 THEN
    RETURN FALSE;
  END IF;
  DELETE FROM public.cx_worker_locks
  WHERE lock_key = p_lock_key
    AND owner_id = p_owner_id
    AND (p_fencing_token IS NULL OR fencing_token = p_fencing_token);
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted > 0;
END;
$$;

CREATE OR REPLACE FUNCTION public.cx_verify_worker_lock(
  p_lock_key TEXT,
  p_owner_id TEXT,
  p_fencing_token BIGINT DEFAULT NULL
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_valid BOOLEAN;
BEGIN
  IF p_lock_key IS NULL OR length(btrim(p_lock_key)) = 0 OR p_owner_id IS NULL OR length(btrim(p_owner_id)) = 0 THEN
    RETURN FALSE;
  END IF;
  SELECT EXISTS (
    SELECT 1
    FROM public.cx_worker_locks
    WHERE lock_key = p_lock_key
      AND owner_id = p_owner_id
      AND expires_at > NOW()
      AND (p_fencing_token IS NULL OR fencing_token = p_fencing_token)
  ) INTO v_valid;
  RETURN COALESCE(v_valid, FALSE);
END;
$$;

REVOKE ALL ON FUNCTION public.cx_acquire_worker_lock(TEXT, TEXT, BIGINT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cx_acquire_worker_lock(TEXT, TEXT, BIGINT) TO service_role;

REVOKE ALL ON FUNCTION public.cx_renew_worker_lock(TEXT, TEXT, BIGINT, BIGINT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cx_renew_worker_lock(TEXT, TEXT, BIGINT, BIGINT) TO service_role;

REVOKE ALL ON FUNCTION public.cx_release_worker_lock(TEXT, TEXT, BIGINT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cx_release_worker_lock(TEXT, TEXT, BIGINT) TO service_role;

REVOKE ALL ON FUNCTION public.cx_verify_worker_lock(TEXT, TEXT, BIGINT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cx_verify_worker_lock(TEXT, TEXT, BIGINT) TO service_role;

-- Refresh PostgREST schema cache automatically on execution
NOTIFY pgrst, 'reload schema';

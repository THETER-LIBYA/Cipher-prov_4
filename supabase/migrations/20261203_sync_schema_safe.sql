-- ============================================================================
-- CIPHER X PRO — Safe, Non-Destructive Production Schema Sync Migration
-- Purpose:
--   1. Synchronize all missing V9.1 columns & constraints on existing tables
--      WITHOUT dropping, truncating, or recreating any table.
--   2. Preserve 100% of existing users, cx_wallets, subscriptions, and trades.
--   3. Safely migrate rows ONLY IF a legacy public.cx_paper_wallets table ever
--      existed (completely skipped when to_regclass('public.cx_paper_wallets') IS NULL).
--   4. Refresh PostgREST schema cache (NOTIFY pgrst, 'reload schema') and verify
--      all 24 required tables.
-- Note:
--   If any of the 24 core tables were never created yet, run supabase/schema.sql
--   first (it is also idempotent and preserves existing data).
-- ============================================================================

BEGIN;

-- 1. Optional legacy safety guard: copy rows ONLY if cx_paper_wallets ever existed
DO $$
BEGIN
  IF to_regclass('public.cx_paper_wallets') IS NOT NULL
     AND to_regclass('public.cx_wallets') IS NOT NULL THEN
    INSERT INTO public.cx_wallets (
      user_id,
      balance_usdt,
      locked_margin_usdt,
      realized_pnl_usdt,
      total_fees_usdt,
      total_funding_usdt,
      daily_pnl_usdt,
      daily_reset_date,
      initial_balance_usdt,
      updated_at
    )
    SELECT
      pw.user_id,
      COALESCE(pw.balance_usdt, 10000),
      COALESCE(pw.locked_margin_usdt, 0),
      COALESCE(pw.realized_pnl_usdt, 0),
      COALESCE(pw.total_fees_usdt, 0),
      COALESCE(pw.total_funding_usdt, 0),
      COALESCE(pw.daily_pnl_usdt, 0),
      COALESCE(pw.daily_reset_date, CURRENT_DATE),
      COALESCE(pw.initial_balance_usdt, 10000),
      COALESCE(pw.updated_at, NOW())
    FROM public.cx_paper_wallets pw
    ON CONFLICT (user_id) DO NOTHING;
  END IF;
END $$;

-- 2. Ensure all V9.1 columns exist without touching existing rows or data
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

ALTER TABLE IF EXISTS public.cx_worker_locks
  ADD COLUMN IF NOT EXISTS fencing_token BIGINT NOT NULL DEFAULT 1;

-- 3. Ensure cx_live_positions.status CHECK constraint allows all lifecycle states
DO $$
DECLARE
  v_con_name TEXT;
  v_con_def TEXT;
BEGIN
  IF to_regclass('public.cx_live_positions') IS NOT NULL THEN
    SELECT c.conname, pg_get_constraintdef(c.oid)
    INTO v_con_name, v_con_def
    FROM pg_constraint c
    JOIN pg_class t ON c.conrelid = t.oid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'cx_live_positions'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%status%'
    LIMIT 1;

    IF v_con_name IS NOT NULL AND v_con_def NOT ILIKE '%PARTIALLY_CLOSED%' THEN
      EXECUTE format('ALTER TABLE public.cx_live_positions DROP CONSTRAINT %I', v_con_name);
      ALTER TABLE public.cx_live_positions
        ADD CONSTRAINT cx_live_positions_status_check
        CHECK (status IN ('OPEN', 'CLOSING', 'PARTIALLY_CLOSED', 'CLOSED', 'CLOSE_FAILED', 'EMERGENCY', 'LIQUIDATED'));
    ELSIF v_con_name IS NULL THEN
      ALTER TABLE public.cx_live_positions
        ADD CONSTRAINT cx_live_positions_status_check
        CHECK (status IN ('OPEN', 'CLOSING', 'PARTIALLY_CLOSED', 'CLOSED', 'CLOSE_FAILED', 'EMERGENCY', 'LIQUIDATED'));
    END IF;
  END IF;
END $$;

-- 4. Ensure required performance indexes exist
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

COMMIT;

-- 5. Reload PostgREST schema cache immediately
NOTIFY pgrst, 'reload schema';

-- 6. Read-only verification report: check all 24 expected tables
SELECT
  t.table_name,
  to_regclass('public.' || t.table_name) IS NOT NULL AS exists_in_public
FROM (
  VALUES
    ('cx_wallets'),
    ('cx_wallet_ledger'),
    ('cx_paper_trades'),
    ('cx_bot_settings'),
    ('cx_notifications'),
    ('cx_push_subscriptions'),
    ('cx_signals'),
    ('cx_engine_state'),
    ('cx_engine_logs'),
    ('cx_signal_analytics'),
    ('cx_strategy_weights'),
    ('cx_profiles'),
    ('cx_subscription_plans'),
    ('cx_activation_codes'),
    ('cx_subscriptions'),
    ('cx_activation_events'),
    ('cx_exchange_connections'),
    ('cx_live_settings'),
    ('cx_live_account_snapshots'),
    ('cx_live_positions'),
    ('cx_live_orders'),
    ('cx_payment_records'),
    ('cx_audit_logs'),
    ('cx_worker_locks')
) AS t(table_name)
ORDER BY t.table_name;

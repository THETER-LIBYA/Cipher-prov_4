'use client';

import React, { useState } from 'react';
import {
  Activity,
  ArrowDownUp,
  ChevronLeft,
  Flame,
  Search,
  Target,
  TrendingUp,
  X,
} from 'lucide-react';
import { isN } from '@/shared/cx-engine/indicators';
import {
  clsPnL,
  fmtNum,
  fmtP,
  fmtPct,
  fmtUsd,
  REG_MAP,
  scoreColor,
  shortSym,
} from '@/frontend/client/formatters';
import type { CipherClientEngine } from '@/frontend/client/market-engine';
import type { OfflineMarketSummary } from '@/frontend/client/offline-store';

interface MarketTabProps {
  engine: CipherClientEngine;
  offlineMarket?: OfflineMarketSummary[];
  onOpenChart: (sym: string) => void;
  tickVersion: number;
}

type SortKey = 'score' | 'vol' | 'chg' | 'funding' | 'oi';
type QuickFilter = 'all' | 'ready' | 'fav' | 'long' | 'short' | 'ttm';

export default function MarketTab({
  engine,
  offlineMarket,
  onOpenChart,
}: MarketTabProps) {
  const [query, setQuery] = useState('');
  const [sortBy, setSortBy] = useState<SortKey>('score');
  const [sortAsc, setSortAsc] = useState(false);
  const [quickFilter, setQuickFilter] = useState<QuickFilter>('all');

  const S = engine.storeState;
  const tfs = engine.tfs();
  const cfg = engine.getSettings();
  const favSet = new Set(cfg.favorites);
  const readyRows = S.universe.map((sym) => engine.rec(sym)).filter((r) => r.ready);

  const toggleSort = (k: SortKey) => {
    if (sortBy === k) {
      setSortAsc((v) => !v);
    } else {
      setSortBy(k);
      setSortAsc(false);
    }
  };

  if (readyRows.length === 0 && offlineMarket && offlineMarket.length > 0) {
    let off = offlineMarket;
    if (query.trim()) off = off.filter((r) => r.sym.includes(query.trim().toUpperCase()));
    off = [...off].sort((a, b) => {
      const valA =
        sortBy === 'score'
          ? a.score || 0
          : sortBy === 'vol'
            ? a.vol || 0
            : sortBy === 'funding'
              ? Math.abs(a.funding || 0)
              : a.chg || 0;
      const valB =
        sortBy === 'score'
          ? b.score || 0
          : sortBy === 'vol'
            ? b.vol || 0
            : sortBy === 'funding'
              ? Math.abs(b.funding || 0)
              : b.chg || 0;
      return sortAsc ? valA - valB : valB - valA;
    });

    return (
      <div className="card cx-card-cyan">
        <div className="cx-mkt-toolbar">
          <div className="cx-mkt-top">
            <div className="cx-mkt-controls">
              <div className="cx-search-wrap cx-mkt-search">
                <input
                  className="cx-input-rtl"
                  placeholder="بحث عن عملة…"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  style={{ paddingInlineStart: 34, paddingInlineEnd: query ? 36 : 12 }}
                />
                <Search size={14} className="cx-search-icon" />
                {query && (
                  <button
                    type="button"
                    aria-label="مسح البحث"
                    onClick={() => setQuery('')}
                    className="cx-search-clear"
                  >
                    <X size={13} />
                  </button>
                )}
              </div>

              <div className="chips" style={{ flex: 1 }}>
                {(
                  [
                    ['score', 'الدرجة'],
                    ['vol', 'الحجم'],
                    ['chg', 'التغير'],
                  ] as const
                ).map(([k, lbl]) => (
                  <button
                    key={k}
                    type="button"
                    className={`chip ${sortBy === k ? 'on' : ''}`}
                    onClick={() => toggleSort(k)}
                  >
                    {lbl} {sortBy === k ? (sortAsc ? '↑' : '↓') : ''}
                  </button>
                ))}
              </div>
            </div>
            <span className="b b-pend">بيانات محفوظة (دون اتصال)</span>
          </div>
        </div>

        <div className="cx-mobile-list md:hidden">
          {off.map((r) => (
            <div key={r.sym} className="cx-mobile-row" onClick={() => onOpenChart(r.sym)}>
              <div className="row sb">
                <span className="row" style={{ gap: 6 }}>
                  <span className="sym" style={{ fontWeight: 800, fontSize: 14 }}>
                    {shortSym(r.sym)}
                  </span>
                  {r.dir ? (
                    <span className={`b ${r.dir > 0 ? 'b-long' : 'b-short'}`}>
                      {r.dir > 0 ? 'LONG' : 'SHORT'}
                    </span>
                  ) : null}
                </span>
                <span className="num" style={{ fontWeight: 700 }}>{fmtP(r.price)}</span>
              </div>
              <div className="row sb wrap" style={{ marginTop: 6, fontSize: 12 }}>
                <span className={`num ${clsPnL(r.chg)}`}>{fmtPct(r.chg)}</span>
                <span className="num mut">Score: {r.score ?? '—'}</span>
                <span className="num dim">{fmtUsd(r.vol)}</span>
              </div>
            </div>
          ))}
        </div>

        <div className="tblw hidden md:block">
          <table className="tbl">
            <thead>
              <tr>
                <th>الرمز</th>
                <th>السعر</th>
                <th>24س</th>
                <th>الدرجة</th>
                <th>الاتجاه</th>
                <th>RSI</th>
                <th>Funding</th>
                <th>النظام</th>
                <th>الحجم 24س</th>
              </tr>
            </thead>
            <tbody>
              {off.map((r) => (
                <tr key={r.sym} className="click" onClick={() => onOpenChart(r.sym)}>
                  <td>
                    <span className="sym">{shortSym(r.sym)}</span>
                  </td>
                  <td className="num">{fmtP(r.price)}</td>
                  <td className={`num ${clsPnL(r.chg)}`}>{fmtPct(r.chg)}</td>
                  <td className="num">{r.score ?? '—'}</td>
                  <td>
                    {r.dir ? (
                      <span className={`b ${r.dir > 0 ? 'b-long' : 'b-short'}`}>
                        {r.dir > 0 ? 'LONG' : 'SHORT'}
                      </span>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td className="num">{r.rsi != null ? fmtNum(r.rsi, 0) : '—'}</td>
                  <td className="num">
                    {isN(r.funding) ? `${(r.funding * 100).toFixed(4)}%` : '—'}
                  </td>
                  <td>{r.regime ? REG_MAP[r.regime] || r.regime : ''}</td>
                  <td className="num dim">{fmtUsd(r.vol)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  const btcCtx = engine.getBtcContext();

  const upCount = readyRows.filter((r) => (r.chg || 0) > 0).length;
  const dnCount = readyRows.filter((r) => (r.chg || 0) < 0).length;
  const avgChg = readyRows.length
    ? readyRows.reduce((s, r) => s + (r.chg || 0), 0) / readyRows.length
    : 0;
  const readySignalsCount = readyRows.filter(
    (r) => r.report && (r.report.tier === 'GOOD' || r.report.tier === 'STRONG') && r.report.plan?.ok
  ).length;
  const ttmCount = readyRows.filter(
    (r) => r.report?.regime?.ttmSqueeze || r.report?.regime?.squeezeFired
  ).length;
  const topMover = readyRows.length
    ? [...readyRows].sort((a, b) => Math.abs(b.chg || 0) - Math.abs(a.chg || 0))[0]
    : null;

  let rows = readyRows;
  if (query.trim()) {
    const q = query.trim().toUpperCase();
    rows = rows.filter((r) => r.sym.includes(q));
  }
  if (quickFilter === 'ready') {
    rows = rows.filter(
      (r) => r.report && (r.report.tier === 'GOOD' || r.report.tier === 'STRONG')
    );
  } else if (quickFilter === 'fav') {
    rows = rows.filter((r) => favSet.has(r.sym));
  } else if (quickFilter === 'long') {
    rows = rows.filter((r) => (r.report?.dir || 0) > 0);
  } else if (quickFilter === 'short') {
    rows = rows.filter((r) => (r.report?.dir || 0) < 0);
  } else if (quickFilter === 'ttm') {
    rows = rows.filter(
      (r) => r.report?.regime?.ttmSqueeze || r.report?.regime?.squeezeFired || r.report?.regime?.squeeze
    );
  }

  const sortedRows = [...rows].sort((a, b) => {
    let diff = 0;
    if (sortBy === 'score') diff = (b.report?.score || 0) - (a.report?.score || 0);
    else if (sortBy === 'vol') diff = (b.vol || 0) - (a.vol || 0);
    else if (sortBy === 'chg') diff = (b.chg || 0) - (a.chg || 0);
    else if (sortBy === 'funding') diff = Math.abs(b.funding || 0) - Math.abs(a.funding || 0);
    else if (sortBy === 'oi') diff = (b.report?.deriv?.oiChg4h || -999) - (a.report?.deriv?.oiChg4h || -999);
    return sortAsc ? -diff : diff;
  });

  return (
    <div>
      {/* Market Breadth Summary — Unified Neon Bento Grid */}
      <div className="cx-mkt-kpis">
        <div className="cx-kpi-box cx-card-cyan">
          <div className="cx-kpi-head">
            <span>اتساع السوق</span>
            <Activity size={15} color="#00e5ff" style={{ flexShrink: 0 }} />
          </div>
          <div className="cx-kpi-num">
            <span className="pos">{upCount}↑</span> / <span className="neg">{dnCount}↓</span>
            <div className="dim" style={{ fontSize: 11, fontWeight: 600, marginTop: 2 }}>
              متوسط {fmtPct(avgChg, 1)}
            </div>
          </div>
        </div>

        <div className="cx-kpi-box cx-card-green">
          <div className="cx-kpi-head">
            <span>فرص GOOD+</span>
            <Target size={15} color="#00ff88" style={{ flexShrink: 0 }} />
          </div>
          <div className="cx-kpi-num" style={{ color: '#00ff88', fontSize: 24 }}>
            {readySignalsCount}
          </div>
        </div>

        <div className="cx-kpi-box cx-card-gold">
          <div className="cx-kpi-head">
            <span style={{ color: '#ffd700' }}>انضغاط TTM</span>
            <Flame size={15} color="#ffd700" style={{ flexShrink: 0 }} />
          </div>
          <div className="cx-kpi-num" style={{ color: '#ffd700', fontSize: 24 }}>
            {ttmCount}
          </div>
        </div>

        <div
          className="cx-kpi-box cx-card-purple"
          style={{ cursor: topMover ? 'pointer' : 'default' }}
          onClick={() => topMover && onOpenChart(topMover.sym)}
        >
          <div className="cx-kpi-head">
            <span>أكبر حركة 24س</span>
            <TrendingUp size={15} color="#c084fc" style={{ flexShrink: 0 }} />
          </div>
          <div className="cx-kpi-num">
            {topMover ? (
              <>
                <span style={{ color: '#fff', fontSize: 15 }}>{shortSym(topMover.sym)}</span>
                <div className={clsPnL(topMover.chg)} style={{ fontSize: 13.5, marginTop: 2 }}>
                  {fmtPct(topMover.chg, 1)}
                </div>
              </>
            ) : (
              '—'
            )}
          </div>
        </div>
      </div>

      <div className="card cx-card-cyan">
        <div className="cx-mkt-toolbar">
          <div className="cx-mkt-top">
            <div className="cx-mkt-controls">
              <div className="cx-search-wrap cx-mkt-search">
                <input
                  className="cx-input-rtl"
                  placeholder="بحث عن عملة…"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  style={{ paddingInlineStart: 34, paddingInlineEnd: query ? 36 : 12 }}
                />
                <Search size={14} className="cx-search-icon" />
                {query && (
                  <button
                    type="button"
                    aria-label="مسح البحث"
                    onClick={() => setQuery('')}
                    className="cx-search-clear"
                  >
                    <X size={13} />
                  </button>
                )}
              </div>

              <div className="chips" style={{ flex: 1 }}>
                {(
                  [
                    ['score', 'الدرجة'],
                    ['vol', 'الحجم'],
                    ['chg', 'التغير'],
                    ['funding', 'Funding'],
                    ['oi', 'OI 4س'],
                  ] as const
                ).map(([k, lbl]) => (
                  <button
                    key={k}
                    type="button"
                    className={`chip ${sortBy === k ? 'on' : ''}`}
                    onClick={() => toggleSort(k)}
                  >
                    {lbl} {sortBy === k ? (sortAsc ? '↑' : '↓') : ''}
                  </button>
                ))}
                <button
                  type="button"
                  className="chip"
                  onClick={() => setSortAsc((v) => !v)}
                  title="عكس الترتيب"
                >
                  <ArrowDownUp size={12} />
                  <span>{sortAsc ? 'تصاعدي' : 'تنازلي'}</span>
                </button>
              </div>
            </div>

            {btcCtx && (
              <span
                className={`b ${
                  btcCtx.shock
                    ? 'b-short'
                    : btcCtx.dir > 0
                      ? 'b-open'
                      : btcCtx.dir < 0
                        ? 'b-pend'
                        : 'b-watch'
                }`}
              >
                {btcCtx.detail}
              </span>
            )}
          </div>

          {/* Quick Category Filters */}
          <div className="chips" style={{ paddingBottom: 2 }}>
            {(
              [
                ['all', `الكل (${readyRows.length})`],
                ['ready', 'فرص GOOD+'],
                ['fav', 'المفضلة ★'],
                ['long', 'LONG'],
                ['short', 'SHORT'],
                ['ttm', 'انضغاط TTM'],
              ] as const
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                className={`chip ${quickFilter === k ? 'on' : ''}`}
                onClick={() => setQuickFilter(k)}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>

        {sortedRows.length === 0 ? (
          <div className="empty" style={{ padding: 24 }}>
            {readyRows.length === 0
              ? 'جارٍ تحميل بيانات السوق من Binance…'
              : 'لا توجد عملات تطابق البحث أو الفلتر الحالي.'}
            {readyRows.length > 0 && (
              <div style={{ marginTop: 12 }}>
                <button
                  type="button"
                  className="btn sm pri"
                  onClick={() => {
                    setQuery('');
                    setQuickFilter('all');
                  }}
                >
                  عرض جميع العملات
                </button>
              </div>
            )}
          </div>
        ) : (
          <>
            {/* Mobile-First Compact Coin Cards */}
            <div className="cx-mobile-list md:hidden">
              {sortedRows.map((r) => {
                const R = r.report;
                const rs = R ? R.state.trigger : null;
                return (
                  <div
                    key={r.sym}
                    className="cx-mobile-row"
                    onClick={() => onOpenChart(r.sym)}
                    style={{
                      cursor: 'pointer',
                      borderColor:
                        R && (R.tier === 'STRONG' || R.tier === 'GOOD')
                          ? R.dir > 0
                            ? 'rgba(0, 255, 136, 0.48)'
                            : 'rgba(255, 45, 85, 0.48)'
                          : undefined,
                    }}
                  >
                    <div className="row sb wrap" style={{ gap: 6 }}>
                      <div className="row wrap" style={{ gap: 6 }}>
                        <span className="sym" style={{ fontWeight: 800, fontSize: 15, color: '#fff' }}>
                          {shortSym(r.sym)}
                        </span>
                        {favSet.has(r.sym) && <span className="gold">★</span>}
                        {R && R.dir ? (
                          <span className={`b ${R.dir > 0 ? 'b-long' : 'b-short'}`}>
                            {R.dir > 0 ? 'LONG' : 'SHORT'}
                          </span>
                        ) : null}
                        {R && R.tier !== 'NONE' && (
                          <span
                            className={`b b-${
                              R.tier === 'STRONG' ? 'strong' : R.tier === 'GOOD' ? 'good' : 'watch'
                            }`}
                          >
                            {R.tier}
                          </span>
                        )}
                      </div>
                      <div className="row" style={{ gap: 6, flexShrink: 0 }}>
                        <span className="num" style={{ fontWeight: 700, fontSize: 14 }}>
                          {fmtP(r.price, r.meta.tick)}
                        </span>
                        <ChevronLeft size={14} color="var(--cyan)" />
                      </div>
                    </div>

                    <div className="row sb wrap" style={{ marginTop: 7, fontSize: 11.5, gap: 6 }}>
                      <span className={`num ${clsPnL(r.chg)}`} style={{ fontWeight: 700 }}>
                        24h: {fmtPct(r.chg)}
                      </span>
                      <span>
                        الدرجة:{' '}
                        <strong className="num" style={{ color: R ? scoreColor(R.score) : 'var(--tx2)' }}>
                          {R ? R.score : '—'}
                        </strong>
                      </span>
                      <span className="num mut">
                        RSI: {rs ? fmtNum(rs.rsi, 0) : '—'}
                      </span>
                      <span className="num dim">Vol: {fmtUsd(r.vol)}</span>
                    </div>
                    {R && (
                      <div className="hint" style={{ marginTop: 4, fontSize: 11 }}>
                        {REG_MAP[R.regime.type] || ''}
                        {R.regime.squeezeFired
                          ? ' · انفجار TTM!'
                          : R.regime.ttmSqueeze
                            ? ' · TTM'
                            : R.regime.squeeze
                              ? ' · انضغاط'
                              : ''}
                        {isN(r.funding) ? ` · تمويل ${(r.funding * 100).toFixed(4)}%` : ''}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Desktop Full Institutional Table */}
            <div className="tblw hidden md:block">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>الرمز</th>
                    <th>السعر</th>
                    <th>24س</th>
                    <th>الدرجة</th>
                    <th>الاتجاه</th>
                    <th>RSI {tfs.trigger}</th>
                    <th>Funding</th>
                    <th>OI 4س</th>
                    <th>النظام</th>
                    <th>الحجم 24س</th>
                  </tr>
                </thead>
                <tbody>
                  {sortedRows.map((r) => {
                    const R = r.report;
                    const D = R?.deriv;
                    const rs = R ? R.state.trigger : null;
                    return (
                      <tr key={r.sym} className="click" onClick={() => onOpenChart(r.sym)}>
                        <td>
                          <span className="sym">{shortSym(r.sym)}</span>
                          {favSet.has(r.sym) && (
                            <span className="gold" style={{ marginInlineStart: 5, fontSize: 11 }}>
                              ★
                            </span>
                          )}
                        </td>
                        <td className="num">{fmtP(r.price, r.meta.tick)}</td>
                        <td className={`num ${clsPnL(r.chg)}`}>{fmtPct(r.chg)}</td>
                        <td>
                          {R ? (
                            <div className="row" style={{ gap: 6 }}>
                              <span className="num" style={{ fontWeight: 700, color: scoreColor(R.score) }}>
                                {R.score}
                              </span>
                              {R.tier !== 'NONE' && (
                                <span
                                  className={`b b-${
                                    R.tier === 'STRONG' ? 'strong' : R.tier === 'GOOD' ? 'good' : 'watch'
                                  }`}
                                >
                                  {R.tier}
                                </span>
                              )}
                            </div>
                          ) : (
                            <span className="dim">…</span>
                          )}
                        </td>
                        <td>
                          {R && R.dir ? (
                            <span className={`b ${R.dir > 0 ? 'b-long' : 'b-short'}`}>
                              {R.dir > 0 ? 'LONG' : 'SHORT'}
                            </span>
                          ) : (
                            <span className="dim">—</span>
                          )}
                        </td>
                        <td
                          className={`num ${
                            rs && rs.rsi > 70 ? 'neg' : rs && rs.rsi < 30 ? 'pos' : ''
                          }`}
                        >
                          {rs ? fmtNum(rs.rsi, 0) : '—'}
                        </td>
                        <td
                          className={`num ${
                            isN(r.funding)
                              ? r.funding > 0.0004
                                ? 'neg'
                                : r.funding < -0.0004
                                  ? 'pos'
                                  : ''
                              : ''
                          }`}
                        >
                          {isN(r.funding) ? `${(r.funding * 100).toFixed(4)}%` : '—'}
                        </td>
                        <td className={`num ${D ? clsPnL(D.oiChg4h) : ''}`}>
                          {D && isN(D.oiChg4h) ? fmtPct(D.oiChg4h) : <span className="dim">—</span>}
                        </td>
                        <td>
                          {R
                            ? `${REG_MAP[R.regime.type] || ''}${
                                R.regime.squeezeFired
                                  ? ' · انفجار TTM!'
                                  : R.regime.ttmSqueeze
                                    ? ' · TTM'
                                    : R.regime.squeeze
                                      ? ' · انضغاط'
                                      : ''
                              }`
                            : ''}
                        </td>
                        <td className="num dim">{fmtUsd(r.vol)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
        <div className="hint" style={{ marginTop: 10 }}>
          OI يظهر للمرشحين الأقوى فقط (توفيراً لحدود الطلبات). اضغط أي عملة لفتح التحليل والرسم البياني الكامل.
        </div>
      </div>
    </div>
  );
}

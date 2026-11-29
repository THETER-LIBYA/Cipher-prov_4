import { NextRequest, NextResponse } from 'next/server';
import {
  buildStrategyPerformanceReport,
  DEFAULT_CLASSIC_WEIGHTS,
  evaluateClassicWeightTuning,
  evaluateWeightTuningProposal,
  MIN_TUNING_SAMPLES,
  normalizeClassicWeights,
  resolveTelemetryMode,
} from '@/shared/cx-engine/analytics';
import { DEFAULT_EARLY_WEIGHTS, normalizeEarlyWeights } from '@/shared/cx-engine/early-entry';
import type { SignalTelemetryRecord } from '@/shared/cx-engine/types';
import { resolveAuthenticatedUser } from '@/backend/server/auth-guard';
import { repo } from '@/backend/server/repository';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const auth = await resolveAuthenticatedUser(req, req.nextUrl.searchParams.get('userId'));
    if (!auth.ok) {
      return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status || 403 });
    }
    const userId = auth.userId;

    const [records, weightsHistory, settings] = await Promise.all([
      repo.getSignalAnalytics(userId, 400),
      repo.getStrategyWeightHistory(userId),
      repo.getBotSettings(userId),
    ]);
    const activeSnap = weightsHistory.find((w) => w.isActive) || weightsHistory[0];
    const activeWeights = activeSnap?.weights || settings.earlyWeights || DEFAULT_EARLY_WEIGHTS;
    const classicWeights = normalizeClassicWeights(settings.classicWeights || DEFAULT_CLASSIC_WEIGHTS);
    const report = buildStrategyPerformanceReport(records, activeWeights, MIN_TUNING_SAMPLES, classicWeights);

    return NextResponse.json({
      ok: true,
      report,
      records: records.slice(0, 120),
      weightsHistory,
      activeWeights,
      classicWeights,
      adaptiveProfile: report.adaptiveProfile,
    });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: String(err?.message || err) },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    let body: Record<string, any>;
    try {
      body = (await req.json()) || {};
    } catch {
      return NextResponse.json({ ok: false, error: 'Invalid JSON payload' }, { status: 400 });
    }
    const auth = await resolveAuthenticatedUser(req, body.userId);
    if (!auth.ok) {
      return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status || 403 });
    }
    const userId = auth.userId;
    const action = body.action;

    if (action === 'record') {
      const list: SignalTelemetryRecord[] = Array.isArray(body.records)
        ? body.records
        : body.record
          ? [body.record]
          : [];
      for (const item of list.slice(0, 50)) {
        if (!item?.id || !item?.symbol) continue;
        await repo.upsertSignalAnalytics({
          ...item,
          userId,
          tradingMode: resolveTelemetryMode({ ...item, tradingMode: item.tradingMode }),
        });
      }
      return NextResponse.json({ ok: true, count: list.length });
    }

    if (action === 'backtest_weights') {
      const [records, weightsHistory, settings] = await Promise.all([
        repo.getSignalAnalytics(userId, 400),
        repo.getStrategyWeightHistory(userId),
        repo.getBotSettings(userId),
      ]);
      const currentWeights = weightsHistory.find((w) => w.isActive)?.weights || settings.earlyWeights || DEFAULT_EARLY_WEIGHTS;
      const currentClassic = normalizeClassicWeights(settings.classicWeights || DEFAULT_CLASSIC_WEIGHTS);
      const proposal = evaluateWeightTuningProposal(records, currentWeights, MIN_TUNING_SAMPLES);
      const classicProposal = evaluateClassicWeightTuning(records, currentClassic, MIN_TUNING_SAMPLES);
      return NextResponse.json({ ok: true, proposal, classicProposal });
    }

    if (action === 'apply_weights') {
      const [records, weightsHistory, settings] = await Promise.all([
        repo.getSignalAnalytics(userId, 400),
        repo.getStrategyWeightHistory(userId),
        repo.getBotSettings(userId),
      ]);
      const currentWeights = weightsHistory.find((w) => w.isActive)?.weights || settings.earlyWeights || DEFAULT_EARLY_WEIGHTS;
      const currentClassic = normalizeClassicWeights(settings.classicWeights || DEFAULT_CLASSIC_WEIGHTS);
      const proposal = evaluateWeightTuningProposal(records, currentWeights, MIN_TUNING_SAMPLES);
      const classicProposal = evaluateClassicWeightTuning(records, currentClassic, MIN_TUNING_SAMPLES);

      if (!proposal.sufficientSample && !body.allowManualOverride) {
        return NextResponse.json(
          {
            ok: false,
            error: `Current sample size (${proposal.sampleCount}) is below the safe minimum (${proposal.minSampleRequired}) to prevent overfitting.`,
          },
          { status: 400 }
        );
      }

      const nextWeights = normalizeEarlyWeights(body.weights || proposal.proposedWeights);
      let nextClassic = currentClassic;
      if (body.classicWeights && typeof body.classicWeights === 'object') {
        nextClassic = normalizeClassicWeights(body.classicWeights);
      } else if (
        body.applyClassic !== false &&
        classicProposal.sufficientSample &&
        (classicProposal.walkForwardPassed || body.allowManualOverride)
      ) {
        nextClassic = normalizeClassicWeights(classicProposal.proposedWeights);
      }

      const snap = await repo.saveStrategyWeightSnapshot({
        userId,
        weights: nextWeights,
        note: body.note || `Applied proposed weights (PF ${proposal.walkForwardBaselinePF ?? '-'} → ${proposal.walkForwardProposedPF ?? '-'})`,
        proposalId: proposal.id,
        metricsSummary: {
          sampleCount: proposal.sampleCount,
          walkForwardBaselinePF: proposal.walkForwardBaselinePF,
          walkForwardProposedPF: proposal.walkForwardProposedPF,
          walkForwardPassed: proposal.walkForwardPassed,
          classicWalkForwardPassed: classicProposal.walkForwardPassed,
        },
      });

      await repo.saveBotSettings({
        ...settings,
        earlyWeights: snap.weights,
        classicWeights: nextClassic,
      });

      await repo.appendEngineLog({
        userId,
        level: 'INFO',
        category: 'WEIGHTS',
        symbol: null,
        message: `Saved new weight version (v${snap.version}) with classic weights updated; rollback available.`,
        details: { version: snap.version, weights: snap.weights, classicWeights: nextClassic },
      });

      const updatedHist = await repo.getStrategyWeightHistory(userId);
      const report = buildStrategyPerformanceReport(records, snap.weights, MIN_TUNING_SAMPLES, nextClassic);
      return NextResponse.json({
        ok: true,
        snapshot: snap,
        weightsHistory: updatedHist,
        activeWeights: snap.weights,
        classicWeights: nextClassic,
        adaptiveProfile: report.adaptiveProfile,
        report,
      });
    }

    if (action === 'rollback_weights') {
      const [weightsHistory, settings] = await Promise.all([
        repo.getStrategyWeightHistory(userId),
        repo.getBotSettings(userId),
      ]);
      if (weightsHistory.length < 2) {
        return NextResponse.json(
          { ok: false, error: 'No previous version available to roll back to' },
          { status: 400 }
        );
      }
      const targetVersion = Number(body.targetVersion || 0);
      const target =
        targetVersion > 0
          ? weightsHistory.find((w) => w.version === targetVersion)
          : weightsHistory.find((w) => !w.isActive) || weightsHistory[1];

      if (!target) {
        return NextResponse.json({ ok: false, error: 'Requested weight version not found' }, { status: 404 });
      }

      const snap = await repo.saveStrategyWeightSnapshot({
        userId,
        weights: target.weights,
        note: `Rolled back to weights v${target.version}`,
        metricsSummary: { rolledBackFrom: weightsHistory[0]?.version, restoredVersion: target.version },
      });

      const classicWeights = normalizeClassicWeights(settings.classicWeights || DEFAULT_CLASSIC_WEIGHTS);
      await repo.saveBotSettings({
        ...settings,
        earlyWeights: snap.weights,
      });

      await repo.appendEngineLog({
        userId,
        level: 'WARN',
        category: 'WEIGHTS',
        symbol: null,
        message: `Rolled back weights to version v${target.version} (recorded as v${snap.version}).`,
      });

      const [records, updatedHist] = await Promise.all([
        repo.getSignalAnalytics(userId, 400),
        repo.getStrategyWeightHistory(userId),
      ]);
      const report = buildStrategyPerformanceReport(records, snap.weights, MIN_TUNING_SAMPLES, classicWeights);

      return NextResponse.json({
        ok: true,
        snapshot: snap,
        weightsHistory: updatedHist,
        activeWeights: snap.weights,
        classicWeights,
        adaptiveProfile: report.adaptiveProfile,
        report,
      });
    }

    return NextResponse.json({ ok: false, error: 'Unsupported action' }, { status: 400 });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: String(err?.message || err) },
      { status: 500 }
    );
  }
}

export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    try {
      const { assertVaultReady } = await import('./backend/server/crypto-vault');
      assertVaultReady();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[CIPHER-BOOT] Live Exchange Vault deferred (${msg}). Paper trading and UI boot normally; Live API encryption remains fail-closed until EXCHANGE_SECRETS_KEY is configured.`
      );
    }

    const bunMain = String((globalThis as { Bun?: { main?: string } }).Bun?.main || '');
    const isTestRunner =
      process.env.NODE_ENV === 'test' ||
      process.env.BUN_ENV === 'test' ||
      process.env.VITEST === 'true' ||
      process.env.JEST_WORKER_ID !== undefined ||
      process.env.npm_lifecycle_event === 'test' ||
      /\.test\.[cm]?[jt]sx?$/i.test(bunMain) ||
      process.argv.some((a) => /(?:^|[\\/])test$|\.test\.[cm]?[jt]sx?$/i.test(String(a)));

    if (
      process.env.NEXT_PHASE !== 'phase-production-build' &&
      process.env.npm_lifecycle_event !== 'build' &&
      !isTestRunner
    ) {
      try {
        const { getBackgroundEngine } = await import('./backend/server/background-engine');
        getBackgroundEngine();
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[CIPHER-BOOT] Background engine startup deferred (${msg}).`);
      }
    }
  }
}

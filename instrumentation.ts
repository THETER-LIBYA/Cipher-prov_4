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
  }
}

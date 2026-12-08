import { test, expect } from '@playwright/test';
import { integrationConfig, SKIP_REASON } from '../playwright.integration.config';
import { McpSession } from './support/session';

/**
 * TLS trust against a real backend.
 *
 * Node verifies server certificates against its own bundled CA list and never
 * reads the OS certificate store, so a backend behind a Herd/Valet or mkcert
 * certificate fails even on a machine where that CA is trusted everywhere
 * else. `CSVBOX_CA_CERT_FILE` exists for that, and this is the only place the
 * whole path is exercised: a real socket, a real certificate, a real chain.
 */
const config = integrationConfig();
test.skip(!config, SKIP_REASON);

test.describe('TLS trust against the configured backend', () => {
  test('API-backed tools succeed once the issuing CA is configured', async () => {
    const session = await McpSession.open(config!);
    try {
      const result = await session.call('get_account_usage');

      expect(
        result.isError,
        `get_account_usage failed against ${config!.baseUrl}: ${result.text}`
      ).toBe(false);
      expect(result.envelope?.ok).toBe(true);
      expect(result.envelope?.status).toBe(200);
    } finally {
      await session.close();
    }
  });

  test('without the CA the failure is diagnosable, not retried, and never suggests disabling verification', async () => {
    test.skip(
      !config!.caCertFile,
      'The backend is not behind a locally-issued certificate (no CSVBOX_INTEGRATION_CA_CERT_FILE), ' +
        'so there is no trust failure to induce. The classification itself is covered by the unit suite.'
    );

    const session = await McpSession.open(config!, { withCaCert: false });
    try {
      const result = await session.call('get_account_usage');

      expect(result.isError).toBe(true);
      expect(result.envelope?.ok).toBe(false);
      // No HTTP response at all: the request never left.
      expect(result.envelope?.status).toBeNull();
      // Classified, so an agent is not left guessing.
      expect(result.envelope?.code).toBeTruthy();
      // And told not to retry: repeating this cannot help until the
      // configuration changes, and a wrong `true` here is an unbounded loop.
      expect(result.envelope?.retryable).toBe(false);

      const hint = result.envelope?.hint ?? '';
      expect(hint).toContain(config!.baseUrl);
      expect(hint).toContain('CSVBOX_CA_CERT_FILE');
      // The one remedy that must never be suggested: it is process-wide and
      // would send these credentials to whatever answered the socket.
      expect(hint).not.toContain('NODE_TLS_REJECT_UNAUTHORIZED');
      expect(result.text).not.toContain('NODE_TLS_REJECT_UNAUTHORIZED');
      // And no credential in any of it.
      expect(result.text).not.toContain(config!.tenantA.apiSecret);
    } finally {
      await session.close();
    }
  });

  test('a missing credential fails before the socket, naming the variable', async () => {
    const session = await McpSession.openWithoutCredentials(config!);
    try {
      const result = await session.call('get_account_usage');

      expect(result.isError).toBe(true);
      expect(result.envelope?.status).toBeNull();
      expect(result.envelope?.error).toContain('CSVBOX_API_KEY');
      expect(result.envelope?.retryable).toBe(false);
    } finally {
      await session.close();
    }
  });

  test('the server spawned here cannot see ambient credentials', async () => {
    // The guarantee the whole leg rests on: the child is started with an
    // explicit env and a cwd containing no `.env`, so a stray CSVBOX_API_KEY
    // in this shell cannot reach it. If it could, the previous test would
    // pass for the wrong reason — and so could a run someone thought was
    // pointed at a development backend.
    expect(process.env.CSVBOX_API_KEY ?? 'unset').not.toBe('');

    const session = await McpSession.openWithoutCredentials(config!);
    try {
      const result = await session.call('list_imports');
      expect(
        result.envelope?.error,
        'the spawned server found credentials it was not given'
      ).toContain('CSVBOX_API_KEY');
    } finally {
      await session.close();
    }
  });
});

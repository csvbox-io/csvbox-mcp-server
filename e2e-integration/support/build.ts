import { execFileSync } from 'node:child_process';
import { integrationConfig } from '../../playwright.integration.config';

/**
 * Build the server before the live leg runs, but only when the leg is enabled.
 *
 * The specs spawn `dist/index.js`, so a stale build would test code that is
 * not in the tree — the most confusing possible failure. Skipped entirely when
 * the leg is not configured, so an unconfigured run stays instant.
 */
export default function globalSetup(): void {
  if (!integrationConfig()) return;

  execFileSync('npm', ['run', 'build'], { stdio: 'inherit', shell: true });
}

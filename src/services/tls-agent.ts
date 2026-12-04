/**
 * TLS trust for the CSVBox REST client.
 *
 * Node verifies server certificates against its own bundled Mozilla CA list and
 * never consults the OS certificate store, so a backend whose certificate was
 * issued by a local development CA (Laravel Herd/Valet, mkcert) or by a
 * corporate TLS-inspecting proxy fails with `UNABLE_TO_VERIFY_LEAF_SIGNATURE` —
 * surfaced to the caller as "unable to verify the first certificate" — even
 * when that CA is installed and trusted by the rest of the machine.
 *
 * `CSVBOX_CA_CERT_FILE` names one or more PEM files whose certificates are
 * trusted *in addition to* Node's defaults. Verification stays on: there is
 * deliberately no switch here to disable it, because adding the issuing CA
 * solves the same problem without ever sending the API key and secret to an
 * unverified peer.
 *
 * Node's own `NODE_EXTRA_CA_CERTS` is not a substitute. It is consumed before
 * user code runs, so assigning it at runtime — which is what loading it from
 * `.env` via dotenv amounts to — has no effect at all. This module exists so
 * that the repo's documented configuration surface can actually carry the
 * setting.
 */

import fs from "node:fs";
import https from "node:https";
import tls from "node:tls";

const CA_FILE_VAR = "CSVBOX_CA_CERT_FILE";

/** The marker every PEM-encoded certificate carries. */
const PEM_CERT_MARKER = "-----BEGIN CERTIFICATE-----";

/**
 * Agents, keyed on the raw `CSVBOX_CA_CERT_FILE` value that produced them.
 *
 * Keyed rather than built once per process because the test suite drives this
 * module by mutating `process.env` between cases in a single process; a
 * one-shot singleton would leak the first test's trust configuration into every
 * later one. Keyed rather than rebuilt per request because `tls.rootCertificates`
 * is ~150 PEM strings and each configured file needs a synchronous read, which
 * is pure waste on every tool call.
 */
const agents = new Map<string, https.Agent>();

/** Split on both separators, drop blank segments, trim the rest. */
function parsePaths(value: string): string[] {
  return value
    .split(/[;,]/)
    .map((path) => path.trim())
    .filter((path) => path.length > 0);
}

/**
 * Read one configured PEM.
 *
 * Both failure modes throw rather than being skipped with a warning: the
 * symptom of silently falling back to default-only trust is the very
 * certificate error the operator was configuring this to fix, one step further
 * removed from its cause.
 */
function readCaFile(path: string): string {
  let pem: string;
  try {
    pem = fs.readFileSync(path, "utf8");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Cannot read the CA certificate file "${path}" named by ${CA_FILE_VAR}: ${reason}`
    );
  }

  if (!pem.includes(PEM_CERT_MARKER)) {
    throw new Error(
      `The CA certificate file "${path}" named by ${CA_FILE_VAR} contains no PEM certificate (no "${PEM_CERT_MARKER}" block).`
    );
  }

  return pem;
}

function buildAgent(value: string): https.Agent {
  const pems = parsePaths(value).map(readCaFile);
  return new https.Agent({
    // Spreading the defaults is load-bearing: `ca` REPLACES Node's trust list
    // rather than extending it, so without this, configuring a private CA for
    // a dev backend would silently stop production's publicly-issued
    // certificate from verifying.
    ca: [...tls.rootCertificates, ...pems],
    // `https.globalAgent` — what every request uses when no agent is passed —
    // has had `keepAlive: true` since Node 19, while a freshly constructed
    // agent defaults to false. Setting it keeps connection reuse identical to
    // the unconfigured path instead of regressing it as a side effect of
    // trusting an extra CA.
    keepAlive: true,
  });
}

/**
 * The agent to use for CSVBox requests, or `undefined` when no extra CA is
 * configured — in which case the caller passes no agent and Node's global
 * agent handles the request exactly as it did before this module existed.
 *
 * Throws when `CSVBOX_CA_CERT_FILE` is set but unusable. The caller is expected
 * to surface that as a pre-flight failure, before any network call.
 */
export function getHttpsAgent(): https.Agent | undefined {
  const value = process.env[CA_FILE_VAR];
  // A variable set to whitespace, or to nothing but separators, is treated as
  // unset — the alternative is failing a server whose `.env` simply has an
  // empty `CSVBOX_CA_CERT_FILE=` line left in place.
  if (!value || parsePaths(value).length === 0) return undefined;

  const cached = agents.get(value);
  if (cached) return cached;

  const agent = buildAgent(value);
  agents.set(value, agent);
  return agent;
}

/** Drop every cached agent. For tests that assert on cache behavior. */
export function resetHttpsAgentCache(): void {
  agents.clear();
}

import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Per-request credentials for the hosted (HTTP) server.
 *
 * The stdio server reads one API key/secret pair from the environment for the whole
 * process. The hosted server serves many users at once, so each request carries its own
 * OAuth access token instead, and the CSVBox API client reads it from here. Using
 * AsyncLocalStorage (not a module variable) is what keeps two concurrent requests from ever
 * seeing each other's token.
 */
export interface RequestAuth {
  /** OAuth access token issued by CSVBox, forwarded as `Authorization: Bearer`. */
  bearerToken: string;
}

const storage = new AsyncLocalStorage<RequestAuth>();

export function runWithAuth<T>(auth: RequestAuth, fn: () => T): T {
  return storage.run(auth, fn);
}

export function currentBearerToken(): string | undefined {
  return storage.getStore()?.bearerToken;
}

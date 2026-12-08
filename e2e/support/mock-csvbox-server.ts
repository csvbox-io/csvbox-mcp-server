/**
 * Standalone mock CSVBox REST API, launched as a Playwright `webServer`
 * entry (see playwright.config.ts). Started once for the whole e2e run;
 * each test scripts its next response via POST /__mock__/queue and reads
 * back what actually arrived via GET /__mock__/requests.
 *
 * Two distinct defaults, deliberately different so a failure says which
 * mistake was made:
 *  - a path this mock does not route at all → 404 naming the method and path,
 *    which means the tool called an endpoint nobody taught this mock about;
 *  - a routed path with nothing queued → 599 with `UNMOCKED`, which means the
 *    test forgot to queue. Neither can be mistaken for a success.
 */
import { createMockServer, sendJson, parseListenArg } from "./mock-http.js";

const UNMOCKED = { error: "no mock response queued for this request" };

/**
 * One path segment, as it arrives on the wire.
 *
 * `[^/?#]+` is the whole point: `req.url` is the raw request-target, never
 * percent-decoded, so a hostile slug like `..%2Fsheet` or `a%2Fb` is still a
 * SINGLE segment here and matches the import routes rather than escaping into
 * the sheet routes. Decoding before matching — e.g. via `new URL().pathname`
 * plus `decodeURIComponent` — would undo exactly the protection the tool
 * layer's `encodeURIComponent` provides, and the mock would then confirm a
 * safety property that does not hold in production.
 */
const SEG = "[^/?#]+";

/** Method plus an anchored path pattern. `path` is matched without the query. */
interface Route {
  method: string;
  pattern: RegExp;
}

const ROUTES: Route[] = [
  // Sheet resource — unchanged.
  { method: "POST", pattern: /^\/1\.1\/sheet$/ },
  { method: "PUT", pattern: new RegExp(`^/1\\.1/sheet/${SEG}$`) },
  { method: "PATCH", pattern: new RegExp(`^/1\\.1/sheet/${SEG}$`) },
  // File submission — unchanged.
  { method: "POST", pattern: /^\/1\.1\/file$/ },
  // Import reads.
  { method: "GET", pattern: /^\/1\.1\/import$/ },
  { method: "GET", pattern: new RegExp(`^/1\\.1/import/${SEG}$`) },
  { method: "GET", pattern: new RegExp(`^/1\\.1/import/${SEG}/chunks$`) },
  { method: "GET", pattern: new RegExp(`^/1\\.1/import/${SEG}/errors$`) },
  // Import writes.
  { method: "POST", pattern: new RegExp(`^/1\\.1/import/${SEG}/retry$`) },
  { method: "POST", pattern: new RegExp(`^/1\\.1/import/${SEG}/cancel$`) },
  // Account.
  { method: "GET", pattern: /^\/1\.1\/account\/usage$/ },
];

/** The path with any query string removed, left otherwise byte-identical. */
function pathOf(url: string): string {
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : url.slice(0, cut);
}

function isRouted(method: string, url: string): boolean {
  const path = pathOf(url);
  return ROUTES.some(
    (route) => route.method === method && route.pattern.test(path)
  );
}

const server = createMockServer(
  (_req, _bodyText, queued, res) => {
    // Only routed requests reach here, and the queue has already been shifted
    // for this one — so the single remaining question is whether a test
    // scripted a response.
    if (!queued) {
      sendJson(res, 599, UNMOCKED);
      return;
    }

    const status = typeof queued.status === "number" ? queued.status : 200;
    sendJson(res, status, queued.body ?? {});
  },
  {
    // Answered centrally with a 404 and WITHOUT consuming the queue, so a
    // request to an endpoint this mock does not serve cannot steal the
    // response a test queued for the call it is actually testing.
    routed: (req, path) => isRouted((req.method ?? "GET").toUpperCase(), path),
  }
);

const arg = process.argv[2];
if (!arg) {
  throw new Error("usage: mock-csvbox-server.ts <http://host:port>");
}
const { host, port } = parseListenArg(arg);
server.listen(port, host).then(() => {
  // eslint-disable-next-line no-console
  console.log(`mock CSVBox API listening on ${arg}`);
});

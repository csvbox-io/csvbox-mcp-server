/**
 * Throwaway certificates for the TLS-trust tests.
 *
 * The point of `CSVBOX_CA_CERT_FILE` is that a certificate signed by an
 * authority Node does not know about becomes usable once that authority is
 * named. Proving it needs a real handshake, which needs a real certificate —
 * and Node has no API that *issues* one (`crypto.X509Certificate` only parses;
 * `crypto.Certificate` is SPKAC). Hence `selfsigned`, a devDependency: it is
 * never part of the published package, only of `npm test`.
 *
 * The shape deliberately mirrors the failure this exists to fix: a leaf signed
 * by a private CA, which the server then presents *without* its issuer. That is
 * what a Laravel Herd/Valet backend does, and it is what produces
 * `UNABLE_TO_VERIFY_LEAF_SIGNATURE` rather than the self-signed-leaf codes.
 *
 * Certificates are generated per call and valid for a day; nothing is committed
 * and nothing expires in the repository.
 */

import selfsigned from "selfsigned";

export interface TestCertificates {
  /** The CA's certificate, in PEM form — what `CSVBOX_CA_CERT_FILE` names. */
  caCert: string;
  /** The server's certificate, signed by that CA and valid for `localhost`. */
  serverCert: string;
  /** The server's private key. */
  serverKey: string;
}

/** Elliptic-curve keys, which are quick enough to generate inside a test. */
const KEY_OPTIONS = {
  keyType: "ec",
  curve: "P-256",
  algorithm: "sha256",
} as const;

/**
 * A private CA plus a `localhost` leaf signed by it.
 *
 * The leaf carries `subjectAltName` for `localhost` and `127.0.0.1`, so once
 * the CA is trusted there is no hostname-mismatch failure left to confuse a
 * trust assertion with.
 */
export async function createTestCertificates(
  /**
   * The CA's common name. Two CAs that share a name are not interchangeable
   * but OpenSSL will still try the wrong one by issuer name and fail on the
   * signature instead of reporting an unknown issuer, so a test that wants a
   * genuinely unrelated authority has to give it a distinct name.
   */
  caCommonName = "csvbox-mcp-test-ca"
): Promise<TestCertificates> {
  const ca = await selfsigned.generate(
    [{ name: "commonName", value: caCommonName }],
    {
      ...KEY_OPTIONS,
      extensions: [
        { name: "basicConstraints", cA: true, critical: true },
        { name: "keyUsage", keyCertSign: true, cRLSign: true, critical: true },
      ],
    }
  );

  const server = await selfsigned.generate(
    [{ name: "commonName", value: "localhost" }],
    {
      ...KEY_OPTIONS,
      ca: { key: ca.private, cert: ca.cert },
      extensions: [
        { name: "basicConstraints", cA: false },
        { name: "keyUsage", digitalSignature: true, keyEncipherment: true },
        { name: "extKeyUsage", serverAuth: true },
        {
          name: "subjectAltName",
          altNames: [
            { type: 2, value: "localhost" },
            { type: 7, ip: "127.0.0.1" },
          ],
        },
      ],
    }
  );

  return {
    caCert: ca.cert,
    serverCert: server.cert,
    serverKey: server.private,
  };
}

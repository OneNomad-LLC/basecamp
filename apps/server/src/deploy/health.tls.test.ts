import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { waitUntilHealthy } from "./health.ts";

// The probe through the proxy in domain mode (task 1.49): a request over HTTPS to an address, with the app's name as the
// server name, that passes only when the certificate presented is for that name (and, with a public issuer, trusted).
// A self-signed throwaway certificate for web-proj.example.test, valid to 2126: no root vouches for it, and it is right for one name.
// The key protects nothing.
const NAME = "web-proj.example.test";
const cert = `-----BEGIN CERTIFICATE-----
MIIDRTCCAi2gAwIBAgIUT5vYoaUa7Rn6CW1lCvO57uJVD20wDQYJKoZIhvcNAQEL
BQAwIDEeMBwGA1UEAwwVd2ViLXByb2ouZXhhbXBsZS50ZXN0MCAXDTI2MTIwMzE4
NDEwNFoYDzIxMjYxMTA5MTg0MTA0WjAgMR4wHAYDVQQDDBV3ZWItcHJvai5leGFt
cGxlLnRlc3QwggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQCd+5UGpmc9
YTcOSiiuq4WFBxamxZUS9fKqRUC54N91NxWIOacuiPHIg6Wt5jidHL/Vvb0GjQbn
8Cs1bt5TEY5YhEgbhI7iSjMzpjxGEf6MskcfCBCHoJr7ZH1MFcQmMGUMi6Z+yQeu
2aselqHOVLllOVnWM4WaUmBQt3dzsOhVVlpyrJ5GfmLeU7Ut0BG5zTh38CGbYup2
w2/k7jC8Bs8vN5ruLHJ0CmHehKgCZTU3MnPeEdC5rRAHjiQd9GwT+jrTajfnz5oB
2F1GnkwTvfOPAMdnT1uFaqrLVQSmZxF3+E8T3jj0/ED6WXqGD1L/NzhGHS3LaCMN
N57UCPjmTDtXAgMBAAGjdTBzMB0GA1UdDgQWBBQ70tmoflYjnz5Ya/Fb7AkpVRZ9
vTAfBgNVHSMEGDAWgBQ70tmoflYjnz5Ya/Fb7AkpVRZ9vTAPBgNVHRMBAf8EBTAD
AQH/MCAGA1UdEQQZMBeCFXdlYi1wcm9qLmV4YW1wbGUudGVzdDANBgkqhkiG9w0B
AQsFAAOCAQEAkkV++X0fpF+tTaENmU8GpYt9jtR5rkRY+/sdwU4z24Yuk4AMX0YG
u9A2PAq29vmh8L9iUIVx5GPGrsajwfuGgoBQmopIlkPjlgmBcf0BlEQAQKv5BCpS
bdLcx5307SBmNklq9t3uzaQllH0bqo1FFiczurb2EdPZhl0aRT3L5mbTd4XTZ77X
5UEH+rcHFjCckqJAflP6l7AQPg0RVJqEX+RmD9lMi/ckqHH3fsUL++5bCSKhgOlk
kvlkm0c1nVS2x/EFC8ut8070UJuT1NlBeTkUs3n3AAMt0fjtLLPBTGgSb9fDo9Cm
S+RaiIbeJpDz5+Zbzn+FKp3Vo82W7MiPOg==
-----END CERTIFICATE-----
`;
const key = `-----BEGIN PRIVATE KEY-----
MIIEvwIBADANBgkqhkiG9w0BAQEFAASCBKkwggSlAgEAAoIBAQCd+5UGpmc9YTcO
Siiuq4WFBxamxZUS9fKqRUC54N91NxWIOacuiPHIg6Wt5jidHL/Vvb0GjQbn8Cs1
bt5TEY5YhEgbhI7iSjMzpjxGEf6MskcfCBCHoJr7ZH1MFcQmMGUMi6Z+yQeu2ase
lqHOVLllOVnWM4WaUmBQt3dzsOhVVlpyrJ5GfmLeU7Ut0BG5zTh38CGbYup2w2/k
7jC8Bs8vN5ruLHJ0CmHehKgCZTU3MnPeEdC5rRAHjiQd9GwT+jrTajfnz5oB2F1G
nkwTvfOPAMdnT1uFaqrLVQSmZxF3+E8T3jj0/ED6WXqGD1L/NzhGHS3LaCMNN57U
CPjmTDtXAgMBAAECggEARu7KQ0Gcshz/nM1kRcTifs+ndnrZS7mdWqEchjj27Aiv
BMqqC0VWlgqx7YokWjqp0XzPLe1NL/+QTv34GcEUsh62x5A1nVnmcmbNwkJbEe4L
691xmovcekpszagqOWFaRY9AUsXNSs8Vu3azsNIuqcnd0cSxVJBvCV7O5eWE86dM
tAVaCMN2vF25ag69tRQUGMjPa52pF6jGU8y0KQHamlqjIqy4RKGqbVYa2Lr99Fa5
pz8Mszf49InRgk98aeVuAvcodxXRGs51ExfXQi1vZ3VLi8rttxAI15RGQ3fl+f+e
ZetAMAbsFMT/xiMPwHHx7gl9At/IauIhphYHqVCIxQKBgQDU2eGvp6XsZ09MxwMQ
I1b7It41zAFlcHA0pEZ8ScuETMyHw1P56q8P9GTXEjuIfEnMeEPJ89jI1ZK5nGhg
UTYV9XYIVc0YrWL5puEV3oO/b1dJrdCEp6SLkqZOJrVlDdswhPbUMPWm85hJhrGu
BtRVALz859BeYhHQEDQKEp3gTQKBgQC+AkC7rm1afeLbwYSe099LTR57aFRYmrm3
gj5gBStInuMjcTZBtNyAH86VUIZStp0jdYLBTA4ALFeXafu6vCa4LfqPIxVISIoC
UJMj4IKRqFqPltJ0UEEUOUTJxXqrKr4ZfF8pDj52iIfqPEMvPQFc0Wbl8LW031M7
7yojUKC8MwKBgQDIpixOPif31tu2cNS+XdIdJB19cTbPvVLJDSM0/wvPR+Z3BPcg
3M7yp1x4MkPUwfV/vs+IjUqK6GpMdtkeEvB9esstyFRzMt/eoCYHS5++0uLiHew3
YSGIQVJs0ail/o3mCzHzjcPFAlVI2qScfOukxfFiJ9URZDmOfffQlwQk8QKBgQCC
h82soVFiXyTfzvuqmObHNj2AjdWT4QdAd+sdz69CflSP3pBlZzgrlK44iU8dt3IQ
EAQ5gmQD3nJ2BEr4p5T55ixA9NsEA0E8AdpzRSKtqbg8+GGvogpzODx3WIDC4eQi
YfyFmdFzYKvuUGPfKcur1fcYc9qAXQMzI0QRaqxhXQKBgQC5y02K5stPChD+50Kb
j6YpFvTwrUbP/pE2S+v1UJ+0loQbNewrof2MV9jvzeotraIP8tuZFJKv5lJF3+HA
48aMzC48mMEPDx5vZgEPFxg3t/srt4ApS2nqRmZWkJPljMA0+R04K6ZBb4+GVWrS
Kh7Loc3Fe+Gmy4sMy+eiqkQEHw==
-----END PRIVATE KEY-----
`;

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => { s.closeAllConnections(); s.close(r); })));
});

/** An HTTPS server on a free port. `known` says for which names it has a certificate: for any other name it ends the handshake with an alert, as Caddy does. */
async function listen(known: (name: string) => boolean = () => true): Promise<string> {
  const server = createServer(
    { cert, key, SNICallback: (name, done) => (known(name) ? done(null, undefined) : done(new Error("no certificate for this name"))) },
    (_req, res) => { res.writeHead(200).end("ok"); },
  );
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `https://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

const fast = { intervalMs: 20, requestTimeoutMs: 500, startupMs: 300 };

describe("waitUntilHealthy over HTTPS", () => {
  it("is healthy when the certificate is for the name; a chain no root vouches for is accepted when the issuer is not a public one", async () => {
    const url = await listen();
    expect(await waitUntilHealthy({ url, host: NAME, tls: { trusted: false }, ...fast })).toMatchObject({ result: "healthy", saw: { status: 200 } });
  });

  it("refuses a certificate that is for another name", async () => {
    const url = await listen();
    expect(await waitUntilHealthy({ url, host: "other.example.test", tls: { trusted: false }, ...fast })).toMatchObject({ result: "gave_up", saw: "no_certificate" });
  });

  it("refuses a chain no root vouches for when the issuer is a public one", async () => {
    const url = await listen();
    expect(await waitUntilHealthy({ url, host: NAME, tls: { trusted: true }, ...fast })).toMatchObject({ result: "gave_up", saw: "no_certificate" });
  });

  // Caddy answers a name it has no certificate for with a TLS alert; Node's server can only drop the connection, so this
  // test shows the retry, not the alert (the installed-stack and deploy tests, against real Caddy, show that).
  it("keeps trying while the handshake fails, and passes once it works", async () => {
    let ready = false;
    const url = await listen((name) => ready || name !== NAME);
    setTimeout(() => { ready = true; }, 120);
    expect(await waitUntilHealthy({ url, host: NAME, tls: { trusted: false }, ...fast })).toMatchObject({ result: "healthy" });
  });
});

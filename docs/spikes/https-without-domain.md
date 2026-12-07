# Spike 2.1: HTTPS without a domain

Date: 2026-12-04. Run on a test server (Ubuntu 24.04, Caddy 2.11.2 as installed, Let's Encrypt production), by adding a test route and automation policy through Caddy's admin API and removing them afterwards. Nothing the platform manages was changed; the dashboard and apps answered throughout.

## Questions

1. Can Caddy get Let's Encrypt's short-lived certificate for the server's own address, `https://<IPv4>`?
2. Can apps in IP mode get certificates for their `sslip.io` names, and do rate limits make that unsafe?

## What happened

**The IP certificate: yes, with one setting.** A policy for subject `104.131.175.55` with the ACME issuer and `"profile": "shortlived"` got a certificate in about one second over HTTP-01: `SAN: IP Address:104.131.175.55`, issued by Let's Encrypt YE2, valid 6 days 16 hours (Dec 3 23:09 to Dec 10 15:09 UTC). Caddy fetched its renewal window (ARI) and renews it on its own.

But a plain `curl https://104.131.175.55/` failed the handshake. Clients do not send a server name (SNI) when they connect to an IP address, and behind Docker's port publishing Caddy sees the container's own address as the local address, so it cannot pick the certificate by IP either. Setting the server's TLS connection policy to `[{"default_sni": "104.131.175.55"}]` fixed it: the IP answered with a verified certificate, and the named sites (the dashboard, both apps) kept their own certificates, because a client that sends a name still gets the matching one.

**The `sslip.io` certificate: yes.** `spike.104-131-175-55.sslip.io` got an ordinary 90-day certificate in about four seconds over HTTP-01 (Let's Encrypt validated from four regions, all through sslip.io's DNS) and answered over HTTPS with a verified chain.

**Rate limits.** `sslip.io` and `nip.io` are not on the public suffix list (checked against the list on 2026-12-04), so every Let's Encrypt user of sslip.io names shares one per-domain limit. sslip.io's own page says Let's Encrypt raised that limit to 250,000 certificates a week (a request for 500,000 was refused), says requests are sometimes rate-limited, and suggests an IP certificate as the alternative. So an app's certificate will usually arrive in seconds and occasionally fail for a while.

## Decision

Adopt HTTPS in IP mode, with plain HTTP kept as the fallback (task 2.13):

- **The server's own address becomes `https://<IPv4>`** on a fresh install, with the short-lived IP certificate and `default_sni` set to the IP. This also closes Q-16: the owner's password no longer travels over plain HTTP on a fresh install. The installer waits for the certificate the way domain mode does, and falls back to `http://<IPv4>` with a clear warning (not a failure) if it does not arrive, so a server Let's Encrypt cannot reach still installs.
- **Apps in IP mode get `https://<app>-<project>[-<hash>].<ip-with-dashes>.sslip.io`.** Plain HTTP keeps answering on the same name (no forced redirect) so an app is reachable while its certificate is pending or rate-limited; the address the platform reports is the HTTPS one once the certificate is in place, and the HTTP one with a note until then.
- Domain mode is unchanged.

Limits to keep in mind: the IP certificate depends on Caddy renewing every few days (it does this itself; if Let's Encrypt is unreachable for six days the certificate lapses and HTTPS on the IP fails until it renews); IPv6-only servers are not covered; sslip.io is a third-party DNS service that learns the names asked about, as it already does in IP mode today.

# Custom domains

An app is always reachable at its automatic address. A custom domain makes it reachable at your own name, `shop.example.com`, with its own certificate. Adding and changing domains needs a project admin or the owner (for a token, the `domains` scope). Open **Domains** on the app's page in the dashboard, or use `camp domains`. The API is under `/v1/projects/{project}/apps/{app}/domains`, and the MCP tools are `list_domains`, `list_all_domains`, `add_domain`, `update_domain`, `verify_domain` and `remove_domain`.

Every command below takes `--project <project> --app <app>` (or runs in a folder you deployed from, which links it to the app).

## Add a domain

```sh
camp domains add shop.example.com
```

The domain starts as `pending` and nothing is routed yet. The answer is the DNS record to create at your DNS provider:

- an **A record** from the name to the server's public IPv4 address. If your DNS provider can proxy traffic (an orange cloud), set the record to "DNS only": the server answers for the name and asks for its certificate itself.
- for a subdomain on a server with a domain, a **CNAME** to the app's automatic address works too, and follows the app if the server's address changes. An apex (`example.com`) cannot have a CNAME, so it takes the A record.

Create the record. You do not have to run anything else: the server looks the name up on its own, every minute for the first hour, then every 15 minutes for 14 days, then hourly, and the domain becomes `verified` when the record is found. To check now:

```sh
camp domains verify shop.example.com
```

If the record is not there yet, the answer says what DNS returned and what was expected, and the domain stays pending (the command still exits 0; `check.passed` in `--json` is the answer). Once verified, the domain serves the app's live version, follows every deploy and rollback, and, on a server installed with a domain, gets its own certificate on the first visits. `camp domains list` shows every domain with its status, the last check, the certificate and the record each one needs; `camp domains rm shop.example.com` removes one, and it stops answering at once.

A name serves one app on this server: adding one that another app has is refused. An IP address and the server's own names are refused.

## The apex and www pair

Vercel's default is to serve the site on one name and redirect the other to it. Add both in one call:

```sh
camp domains add example.com --www apex-to-www
```

`apex-to-www` makes `example.com` redirect to `www.example.com`, `www-to-apex` makes the www redirect to the apex, and `both` serves the app on both with no redirect. Each half is its own domain with its own record: create an A record for `example.com` and one for `www.example.com` (or a CNAME for the www). At a terminal, adding an apex or a www alone asks which of these you want; with no terminal it adds only the name you gave.

## Redirects

Any domain of the app can redirect to another domain of the same app:

```sh
camp domains add old.example.com --redirect-to example.com --status 301
camp domains update www.example.com --redirect-to example.com
camp domains update www.example.com --status 301
camp domains update www.example.com --serve
```

The proxy answers the redirect, so the app is never reached. The path and the query are kept: `old.example.com/a/b?x=1` goes to `example.com/a/b?x=1`. The status is 308 unless you give another (301, 302, 307 or 308): 308 and 307 keep the method of a POST, 301 and 302 let a browser turn it into a GET. `--serve` stops redirecting and serves the app again. The target must be a domain of the same app that serves it: not another redirect, not the name itself, not another app's. A redirecting domain is still a domain: it needs its own DNS record and gets its own certificate.

## Branch domains

By default a domain serves production. With `--branch` it serves the preview of a git branch instead:

```sh
camp domains add beta.example.com --branch develop
camp domains update beta.example.com --branch staging
camp domains update beta.example.com --production
```

It shows the branch's live version and moves to the new version at each deploy of that branch (`camp deploy --preview develop`, or a push to `develop`: a push to a branch that has a branch domain deploys that branch's preview, made on the first push, with no pull request needed; if the branch also has an open pull request, each commit is still built once). While the branch has nothing live, the domain has no route. For an app imported from GitHub, a branch the repository does not have (and that has no preview yet) is accepted all the same, since the branch may be created later, but the answer carries a warning (the command prints it, and the dry run lists it); if GitHub cannot be asked, there is no warning. A branch domain is protected like any preview address, so if the project's [deployment protection](deployment-protection.md) covers previews, visitors sign in first. A redirect stays in the environment of its target: a domain that others redirect to cannot move to another branch without them.

## Wildcards

A wildcard serves the app on every name one label below a domain:

```sh
camp domains add "*.example.com"
```

Quote the star so the shell leaves it alone. Then:

- **Create a wildcard record:** an A record named `*.example.com` (just `*` at some DNS providers) to the server's address. The server checks it with a name made up for the purpose, so a record for the apex or for one name does not pass.
- **One label deep.** `a.example.com` and `b.example.com` are served; `x.a.example.com` and `example.com` itself are not. Add the apex as a domain of its own if you want it.
- **A domain of its own wins.** If `www.example.com` is added by itself, it is served as that domain, not as part of the wildcard. Because it wins, a name under a wildcard can be added only to an app in the wildcard's own project, or by the owner: from another project it is refused as already in use (`domain_taken`), whether or not the wildcard is verified yet.
- **A certificate per name, on its first visit.** Basecamp does not need your DNS provider's API or its nameservers: the first request to `a.example.com` makes the proxy ask the server whether the name is under a verified wildcard, and only then ask the certificate authority. The first visit to a new name is a little slower; later ones are not.
- **A rate limit protects the authority's limits** (Let's Encrypt allows 50 certificates a week for one registered domain). A wildcard is allowed 10 new names an hour and 40 a week; a name asked for beyond that gets no certificate until the oldest request falls out of the window, so a flood of random names cannot use up the limit. A name that was already allowed within the window is not counted again when the proxy asks about it again, and names that already have a certificate are not affected. The limit is per wildcard only: the proxy's question carries nothing but the name (no visitor address), so there is no limit per source address. The counts are kept in memory, so a restart of the server starts them again.
- A wildcard can redirect (`--redirect-to`) but cannot be a redirect target, and has no www pair.

## Domains in a zone managed here

This is optional. [The DNS guide](dns.md) says how to connect DigitalOcean, Porkbun or Cloudflare, what each token needs, how to move a zone's nameservers and how to import a zone exported from Vercel.

When the name's zone is one a DNS connection holds (`camp dns connect`), adding the domain makes its record at the provider too, so there is nothing to create by hand: an A record to this server for a name or an apex, `*` for a wildcard, both names for `--www`. The app's and the account's Domains pages say which domains have their DNS managed here. Only the account owner changes DNS, and not through a token limited to some projects; for anyone else adding a domain works as before.

- The domain is added first and its records second. If the provider refuses, the domain is still added, the answer carries a warning, and the record to create by hand is shown as usual.
- A record the zone already has with the right value is kept and is not removed with the domain. Porkbun's parking record (the ALIAS or CNAME to `uixie.porkbun.com` or `pixie.porkbun.com` that a new domain has) is replaced without asking, and the mail records beside it stay. Any other record with another value (another A or AAAA, or a CNAME or ALIAS at the name) is reported and left; `--replace-dns-record` (API `replaceDnsRecord`, MCP `replace_dns_record`) replaces it. A CNAME or ALIAS allows no record beside it, so it is deleted just before the new record is made, and put back if the provider refuses the new one. `--no-dns-record` (`dnsRecord: false`, `dns_record: false`) makes no record.
- The server has no IPv6 address on record, so no AAAA record is made.
- Right after the records are made the server checks the domain once, so it verifies at once if DNS has already caught up, and otherwise at its next check.
- Basecamp remembers the records it made. `camp domains rm` deletes those and no others; one changed at the provider since is left with a note. `--keep-dns-records` (`dnsRecords=false`, `dns_records: false`) leaves them all.
- `--dry-run` shows the records that would be created, replaced or removed.
- Before adding, `camp domains dns-check shop.example.com` (API `GET …/domains/dns-check?hostname=`, MCP `check_domain_dns`) says whether a connected provider holds the name's zone and what is at the name: nothing yet, the right record already, other records (listed), or not managed here and why. At a terminal `camp domains add` asks before replacing other records, and the dashboard's Add Domain dialog shows them and asks with a checkbox.
- For a domain already added, `camp domains dns-record shop.example.com` (API `POST …/domains/{domain}/dns-record`, MCP `set_domain_dns_record`, the dashboard's **Apply Changes** button on a domain whose DNS is managed here and does not point at the server yet, or **DNS Record…** in its menu) makes its record and checks the domain. `--replace` replaces what the name has; without it those records are reported and left. A name no connected zone can change is refused (`domain_dns_unmanaged`) with the record to create by hand.

## The automatic checks

The server checks every domain's DNS on its own; you do not have to press Verify.

Every check, automatic or from Verify, asks the domain's own nameservers (those of the closest zone above the name), not the server's resolver. A record you just changed counts at once, and an old answer a cloud resolver keeps cached for minutes past its TTL cannot mark a working domain invalid. If the nameservers cannot be found or do not answer, the server's resolver answers instead.

- A **pending** domain is checked every minute for the first hour, every 15 minutes for the next 14 days and hourly after that, and verifies itself as soon as the record is right.
- A **verified** domain is checked hourly. If its DNS no longer points at this server (the record was deleted, or moved to another host), the domain shows **Invalid configuration**: `camp domains list` says `invalid configuration` in its status, and one `domain.misconfigured` notification is sent. The domain keeps its route and keeps serving, so a short DNS mishap is not an outage on this side; but visitors are probably being sent elsewhere, so fix the record.
- When the record is right again, the flag clears by itself and one `domain.recovered` notification follows.
- A check that could not be read (a timeout, a broken resolver) says nothing about where the name points, so it changes nothing.

`domain.misconfigured` is one of the events of a notification channel (`camp notify channels add`, or the `add_notification_channel` tool). New channels hear it by default, and the same switch covers `domain.recovered`.

## Move a domain from Vercel with the least downtime

The record is the only thing that moves traffic, so do everything else first.

1. **Lower the TTL.** At your DNS provider, lower the TTL of the domain's current record (the one pointing at Vercel) to 60 or 300 seconds, and wait for the old TTL to pass. A switch then takes minutes instead of hours.
2. **Deploy the app on Basecamp** and check it at its automatic address (see [Moving a Next.js app from Vercel](vercel.md)). Copy its variables and check its crons first.
3. **Add and set up the domain on Basecamp**, without touching DNS yet:

   ```sh
   camp domains add example.com --www apex-to-www
   ```

   Add a redirect, a branch or a wildcard the same way if the Vercel project had them. The domains are `pending` and serve nothing; Vercel keeps answering.
4. **Switch DNS.** Replace the records with the ones the command printed: an A record to the server's address for each name. Keep the other records (mail, verification) as they are.
5. **Let it verify itself.** Within a minute or so of the change at your DNS host, the checker verifies each domain, adds its route and asks for its certificate. `camp domains verify example.com` checks at once. Visitors whose DNS has the new record reach Basecamp; the others still reach Vercel, which still answers, so there is no gap. The certificate is requested on the first visits, so the very first request may take a moment.
6. **Check** with `camp domains list` (status `verified`, certificate issued), then remove the domain from the Vercel project when you are happy, and raise the TTL again.

If something is wrong, put the old record back: Vercel was never switched off.

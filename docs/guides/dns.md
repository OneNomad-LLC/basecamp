# DNS

Basecamp can manage the DNS records of your domains at DigitalOcean, Porkbun and Cloudflare: list them, add, change and delete them, have a domain's own record made when you add the domain to an app, and import a zone exported from another host. All of it is optional. Without a connection, nothing here appears except the DNS record each domain shows for you to create by hand, as in [the domains guide](domains.md).

Basecamp does not answer DNS itself. It calls the provider's API with a token you give it, so the provider's nameservers stay in charge and nothing changes for visitors until a record changes.

Commands are written as `camp ...`. Only the account owner connects providers and changes records, and the token you sign in to `camp` with needs the `domains` scope.

## Connect a provider

A token never goes on the command line (it would stay in your shell history). It is read from standard input or from a file, checked with the provider, stored encrypted and never shown again. A token the provider refuses is answered with the provider's reason.

### DigitalOcean

Create a personal access token with read and write on **domains** (DigitalOcean's token page lets you pick custom scopes by resource; choose the domain ones and no more).

```sh
printf '%s' "$DO_TOKEN" | camp dns connect droplet --provider digitalocean --token-stdin
```

### Cloudflare

Create an API token (My Profile, API Tokens) with **Zone: Read** and **DNS: Edit**, limited to the zones you want Basecamp to reach. The "Edit zone DNS" template is this pair.

```sh
camp dns connect cf --provider cloudflare --token-file ./cloudflare-token.txt
```

Basecamp never turns Cloudflare's proxy on for a record it makes. A record that is proxied is shown as such and left as it is.

### Porkbun

Porkbun gives two keys: an API key and a secret key (Account, API Access; the secret is shown once). The command reads the API key from the first line and the secret from the second:

```sh
printf '%s\n%s' "$PORKBUN_KEY" "$PORKBUN_SECRET" | camp dns connect porkbun --provider porkbun --token-stdin
```

A key alone is not enough: Porkbun lets the API change a domain only when **API Access** is on for it, and it is off by default. Turn it on for every domain at once in Porkbun's account settings, or for one domain: Account, Domain Management, click Details at the far right of the domain's row, and turn on **API Access**. A domain without it is listed by Basecamp as read only, with a note saying why; turn the switch on and run `camp dns test porkbun` again.

Porkbun keeps TTLs at 600 seconds or more. Only an **import** raises a lower TTL to 600 for you, and says so in its result. `camp dns add` and `camp dns change` refuse a TTL below 600 (leave `--ttl` out to let Porkbun choose).

### Check what was reached

```sh
camp dns connections        # each connection and its zones
camp dns zones              # the zones each connection reached when last checked
camp dns zones --refresh    # asks every provider now
camp dns test droplet       # checks one token and lists its zones
camp dns update droplet --rename main-do
printf '%s' "$NEW_TOKEN" | camp dns update droplet --token-stdin
```

A zone can be in one connection only; connecting a second account that holds the same zone is refused.

Basecamp also looks up each zone's nameservers. A zone the provider lists but does not answer for is shown as **served elsewhere**, with the nameservers that do: Porkbun lists every domain registered there, including one whose DNS is at Cloudflare, and a zone added at a new provider is in the same state until its nameservers move. A change made there is not seen by visitors (it can still be made, to ready a zone before the move), a domain added to an app gets its record from the provider that does answer, and such a zone never stops you connecting that provider. When the lookup fails, the zone is shown as the provider lists it. `camp dns zones --refresh` checks again after a move.

Once a connection exists, DNS appears in the dashboard's navigation, and the same things are under Settings, DNS.

## Edit records

A zone's records are read from the provider every time, so what you see is what the provider has, including records made elsewhere.

```sh
camp dns records example.com
camp dns add example.com www A 203.0.113.10
camp dns add example.com @ MX mail.example.com --priority 10 --ttl 3600
camp dns add example.com _dmarc TXT "v=DMARC1; p=none" --dry-run
camp dns change example.com <record-id> --value 203.0.113.11
camp dns remove example.com <record-id>
```

Names are relative to the zone (`@` is the apex, `www`, `*`), and a hostname value has no trailing dot. A, AAAA, CNAME, MX, TXT, CAA, SRV and NS (below the apex) can be edited; other types are shown and read only, as are the apex NS and SOA. A value is checked before anything is sent (an IP for A and AAAA, a hostname for CNAME, no CNAME beside other records of the same name), and every change is an audit event. `--dry-run` shows what would happen. The list's "used by" column names the app domain Basecamp serves on a name, and `camp dns remove --dry-run` names it too before you delete the record.

## Domains that get their own records

When a domain's name falls in a connected zone, adding it to an app makes its record at the provider as well:

```sh
camp domains add www.example.com --project shop --app web
```

- An **A record** to this server's IPv4 address is made for a name or an apex, `*` for a wildcard, and both names for `--www`.
- **A domain gets A records only, never an AAAA**: the server has no IPv6 address on record, and an AAAA to anywhere else would send visitors to the wrong place. If the name already has an AAAA record, it is reported as in the next point.
- The domain verifies at its next check; Basecamp also checks once right after the record is made.
- A record the zone already has with another value, or a CNAME at the name, is shown and left alone until you pass `--replace-dns-record`. At a terminal, `camp domains add` shows what is there and asks first; the dashboard shows it as you type the name and asks with a checkbox. `--no-dns-record` makes none.
- A zone added at the provider after you connected it is found: when a name is in none of the zones Basecamp knows, it reads the provider's zones again (at most once a minute).
- `camp domains dns-check <name>` shows where a name stands before you add it, and changes nothing. `camp domains dns-record <name>` makes the record of a domain that is already added, for example one added before its zone was connected; add `--replace` to replace what the name has.
- Basecamp remembers which records it made. `camp domains rm` removes those, and only those (`--keep-dns-records` removes none).

If the provider refuses, the domain is still added and the answer says so and shows the record to create by hand. The domains guide has the rest.

## Moving a zone's nameservers to a connected provider

Basecamp can edit a zone only where the provider already serves it, so a zone that is served elsewhere (the registrar's default, or Vercel DNS) needs moving first. Basecamp does not change nameservers: that is done at the registrar.

1. Add the zone at the provider (DigitalOcean's Networking, Domains; Cloudflare's Add a site; Porkbun serves the domains it registers). Basecamp lists zones but does not create them.
2. Copy the records over. If the old host can export a zone file, [import it](#import-a-zone). Otherwise add them by hand with `camp dns add`.
3. Check the new zone against the old one, then lower the TTL of the old nameserver records if you can.
4. At the registrar, set the domain's nameservers to the provider's: DigitalOcean's `ns1.digitalocean.com`, `ns2.digitalocean.com` and `ns3.digitalocean.com`; the two Cloudflare shows for the zone; for Porkbun, the nameservers of a domain registered there are Porkbun's already.

The provider can be connected as soon as the zone exists there (step 1), so the records can be copied from Basecamp. Until step 4, nothing you do at the provider is seen by visitors.

## Import a zone

For a zone you cannot reach from Basecamp, such as one at Vercel DNS, export a zone file and import it into a connected zone that already exists at the new provider.

1. **Export.** Vercel's dashboard has an export of a domain's DNS records as a zone file (Domains, the domain, DNS Records; the menu's wording may differ from this). Cloudflare and most hosts have the same. For `grvwines.com` that gives a file like `grvwines.com.zone`.
2. **Read the plan.** Nothing is changed by a dry run:

   ```sh
   camp dns import grvwines.com ./grvwines.com.zone --dry-run
   ```

   It lists what would be added, changed (an A, AAAA or CNAME value for another) and left alone, and the lines skipped: the apex SOA and NS, and types Basecamp does not manage. A bad line refuses the whole import with its line number, and nothing is written. So does a file of more than 1,000 records: split it and import it in parts.
3. **Apply.**

   ```sh
   camp dns import grvwines.com ./grvwines.com.zone
   cat export.txt | camp dns import grvwines.com -
   ```

   The records go in one by one; each result is reported, and a provider failure on one does not stop the rest (the command then exits with the operation-failed code). A failure that is not the provider's (the database, say) stops the import and says how many records were already applied; run it again to finish. Running it again finds everything there and changes nothing. The zone page in the dashboard has the same as an Import panel.
4. **Switch the nameservers** as above, once the zone looks right.

## When DNS is disconnected

```sh
camp dns disconnect droplet
```

Basecamp forgets the token and the connection. **Every record stays at the provider**, including the ones Basecamp made for domains, and nothing at the provider is changed or removed. Domains keep working. Afterwards a domain added in that zone shows its record to create by hand, and `camp domains rm` no longer touches the provider; remove the records Basecamp made yourself if you want them gone. Revoke the token at the provider too.

## What is not checked

The three adapters are tested against local stand-ins for each provider's API, not against a live account of each. The token permissions above follow the providers' documentation as read when this was written; if a provider's wording has changed, `camp dns test <connection>` says what it was refused.

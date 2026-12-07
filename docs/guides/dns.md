# DNS

Basecamp can manage the DNS records of your domains at DigitalOcean, Porkbun and Cloudflare: list them, add, change and delete them, have a domain's own record made when you add the domain to an app, export a zone as a zone file, and import a zone exported from another host. All of it is optional. Without a connection, nothing here appears except the DNS record each domain shows for you to create by hand, as in [the domains guide](domains.md).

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

Names are relative to the zone (`@` is the apex, `www`, `*`), and a hostname value has no trailing dot. A, AAAA, CNAME, MX, TXT, CAA, SRV and NS (below the apex) can be edited, and so can ALIAS at Porkbun; other types are shown and read only, as are the apex NS and SOA. A value is checked before anything is sent (an IP for A and AAAA, a hostname for CNAME, no CNAME beside other records of the same name), and every change is an audit event. `--dry-run` shows what would happen. The list's "used by" column names the app domain Basecamp serves on a name, and `camp dns remove --dry-run` names it too before you delete the record.

An ALIAS points a name, the apex included, at a hostname, as Porkbun's parked domains do with `ALIAS @ uixie.porkbun.com`. Porkbun allows no A, AAAA, CNAME or second ALIAS beside one (MX, TXT, NS and CAA are fine), and Basecamp refuses those before asking Porkbun. DigitalOcean and Cloudflare have no ALIAS: use A and AAAA records there, or a CNAME, which Cloudflare flattens at the apex.

```sh
camp dns add example.com @ ALIAS site.example.net
```

## Domains that get their own records

When a domain's name falls in a connected zone, adding it to an app makes its record at the provider as well:

```sh
camp domains add www.example.com --project shop --app web
```

- An **A record** to this server's IPv4 address is made for a name or an apex, `*` for a wildcard, and both names for `--www`.
- **A domain gets A records only, never an AAAA**: the server has no IPv6 address on record, and an AAAA to anywhere else would send visitors to the wrong place. If the name already has an AAAA record, it is reported as in the next point.
- The domain verifies at its next check; Basecamp also checks once right after the record is made.
- Porkbun's parking record (a new domain's ALIAS or CNAME to `uixie.porkbun.com` or `pixie.porkbun.com`) is replaced without asking. Any other record the zone already has with another value, or a CNAME or ALIAS at the name, is shown and left alone until you pass `--replace-dns-record`. At a terminal, `camp domains add` shows what is there and asks first; the dashboard shows it as you type the name and asks with a checkbox. `--no-dns-record` makes none.
- A zone added at the provider after you connected it is found: when a name is in none of the zones Basecamp knows, it reads the provider's zones again (at most once a minute).
- `camp domains dns-check <name>` shows where a name stands before you add it, and changes nothing. `camp domains dns-record <name>` makes the record of a domain that is already added, for example one added before its zone was connected; add `--replace` to replace what the name has.
- Basecamp remembers which records it made. `camp domains rm` removes those, and only those (`--keep-dns-records` removes none).

If the provider refuses, the domain is still added and the answer says so and shows the record to create by hand. The domains guide has the rest.

## Moving a domain's DNS

A domain's DNS is answered by whichever provider its nameservers point to, and those are set where the domain is registered. For a domain registered at a connected Porkbun, Basecamp can do the whole move: make the zone at the new provider, copy the records, and switch the nameservers at Porkbun.

```sh
camp dns nameservers example.com                 # where it is answered from now
camp dns move example.com --to droplet --dry-run # the whole plan, nothing changed
camp dns move example.com --to droplet           # copy, show, ask, switch
```

`camp dns move` copies the zone to the connection you name, making the zone there when the provider is DigitalOcean. It then lists the records the new provider will answer with and any record the current provider answers that the new one lacks, and asks before switching. The answer is no unless you type `y`. Pass `--yes` where there is no terminal to ask. In the dashboard, the same move is **Move DNS to…** in a zone's menu on the DNS page.

The steps can also be taken one at a time:

1. **Make the zone** at DigitalOcean: `camp dns zones create example.com --connection droplet`. Porkbun has a zone only for a domain registered there, and Basecamp does not make Cloudflare zones yet, so add those at Cloudflare.
2. **Copy the records**: `camp dns copy example.com --to droplet` (dashboard: **Copy to…**). Records are added, changed or left alone at the target, never deleted. The copy makes the zone first when needed, so step 1 is optional. It copies from the connection whose provider answers for the domain. When only a provider that does not answer has the zone, such as Porkbun holding an old copy of a domain Cloudflare serves, the copy is refused, because those records are not the live ones. Connect the provider that answers and copy from it, or name the old copy with `--from porkbun` to copy it anyway. `camp dns move` stops here too, before anything is copied.
3. **Switch the nameservers**: `camp dns nameservers example.com --to droplet`. You can also name them yourself with `--set ns1.example.net,ns2.example.net`.

What a copy leaves out, and why:

- The apex NS and SOA records. Each provider keeps its own, and the nameservers are set at the registrar.
- Types Basecamp does not edit (anything other than A, AAAA, CNAME, MX, TXT, CAA, SRV and NS), and any record the target refuses. Each one is listed with the reason, so you can add it by hand.
- An ALIAS is copied as it is into Porkbun. DigitalOcean and Cloudflare have no ALIAS, so for them it (or Cloudflare's CNAME at the apex) is looked up when you copy and becomes the A and AAAA records it answers with. Those do not follow later changes to the target's addresses: if the site behind it moves, update them.
- A record Cloudflare proxied is copied with its own address, so after the move it is answered without Cloudflare in front.

The switch is refused, and nothing is sent, when any of the following is true. For the two marked "unless forced", `--force` switches anyway, once you have read what would stop answering:

- the target does not have the zone, because pointing the nameservers there would take the domain dark. Copy it first.
- DNSSEC is on at the registrar. The registry holds DS records that the new provider's answers would not match, and validating resolvers would refuse the whole domain. Turn DNSSEC off at Porkbun first, wait a day for resolvers to forget the old records, then switch.
- the new provider lacks records that answer now, such as a TLSA record the copy skipped, or a domain's MX. The refusal lists them. Copy them first, or add them by hand (unless forced).
- the nameservers answering now are not a connected provider's. For example, Cloudflare answers but Cloudflare is not connected, so Basecamp cannot tell what they serve. Connect that provider and copy the zone from it (unless forced). Setting nameservers Basecamp does not manage (`--set`) is fine; this is about where the domain is answered from.
- no connected registrar lists the domain. Basecamp switches nameservers only at Porkbun. For a domain registered elsewhere, copy the zone with Basecamp, then set the nameservers at that registrar: DigitalOcean's are `ns1.digitalocean.com`, `ns2.digitalocean.com` and `ns3.digitalocean.com`, Porkbun's are `curitiba.ns.porkbun.com`, `fortaleza.ns.porkbun.com`, `maceio.ns.porkbun.com` and `salvador.ns.porkbun.com`, and Cloudflare's are the pair it shows for the zone.

Resolvers follow the new nameservers within hours, and some keep the old ones for up to two days. Basecamp leaves the old zone as it is, so leave it alone until then. `camp dns nameservers example.com` shows what the registrar has next to what is answering, and the DNS page shows both for every zone.

When you add or change a record in a zone that other nameservers answer for, the change is made but not seen. The answer says so and offers to point the nameservers at that zone's provider. At a terminal, `camp` asks (no unless you type `y`). The dashboard asks in a dialog, and an agent using the MCP server is told to ask you before it switches anything.

## Import a zone

For a zone you cannot reach from Basecamp, such as one at Vercel DNS, export a zone file and import it into a connected zone that already exists at the new provider.

1. **Export.** Vercel's dashboard has an export of a domain's DNS records as a zone file (Domains, the domain, DNS Records; the menu's wording may differ from this). Cloudflare and most hosts have the same. For `grvwines.com` that gives a file like `grvwines.com.zone`.
2. **Read the plan.** Nothing is changed by a dry run:

   ```sh
   camp dns import grvwines.com ./grvwines.com.zone --dry-run
   ```

   It lists what would be added, changed (an A, AAAA, CNAME or ALIAS value for another) and left alone, and the lines skipped: the apex SOA and NS, types Basecamp does not manage, and an ALIAS line anywhere but Porkbun or one that clashes with the zone. An ALIAS line never refuses the import. A bad line refuses the whole import with its line number, and nothing is written. So does a file of more than 1,000 records: split it and import it in parts.
3. **Apply.**

   ```sh
   camp dns import grvwines.com ./grvwines.com.zone
   cat export.txt | camp dns import grvwines.com -
   ```

   The records go in one by one; each result is reported, and a provider failure on one does not stop the rest (the command then exits with the operation-failed code). A failure that is not the provider's (the database, say) stops the import and says how many records were already applied; run it again to finish. Running it again finds everything there and changes nothing. The zone page in the dashboard has the same as **Import Zone File**.
4. **Switch the nameservers** as above, once the zone looks right.

## Export a zone

`camp dns export` writes a zone's records as a BIND zone file, read from the provider when you run it. Every record the provider lists is in it, including the apex NS, the SOA when the provider lists one, an ALIAS and types Basecamp does not edit. Names are relative to the zone, and hostnames end in a dot.

```sh
camp dns export example.com                           # prints the file
camp dns export example.com --output example.com.zone # writes it
camp dns export example.com --json                    # the file and its details
```

Keep it as a copy of the zone, or import it elsewhere: `camp dns import` reads it back, and into another zone its editable records come back as they were. A record whose TTL the provider chooses (Cloudflare's automatic) takes the file's `$TTL` of 3600 seconds. In the dashboard, **Export Zone File** on the zone page downloads `example.com.zone`. Exporting changes nothing and is not an audit event.

## When DNS is disconnected

```sh
camp dns disconnect droplet
```

Basecamp forgets the token and the connection. **Every record stays at the provider**, including the ones Basecamp made for domains, and nothing at the provider is changed or removed. Domains keep working. Afterwards a domain added in that zone shows its record to create by hand, and `camp domains rm` no longer touches the provider; remove the records Basecamp made yourself if you want them gone. Revoke the token at the provider too.

## What is not checked

The three adapters are tested against local stand-ins for each provider's API, not against a live account of each. The token permissions above follow the providers' documentation as read when this was written; if a provider's wording has changed, `camp dns test <connection>` says what it was refused.

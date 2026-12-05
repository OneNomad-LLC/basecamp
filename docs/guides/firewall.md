# Firewall

A project's firewall decides, at the edge and before the request reaches your app, whether a visitor is let through, turned away, asked to prove they are a browser, or slowed down. It covers every address of the project's apps: production, previews and custom domains. A project's admins change it; any member can read it.

Open **Firewall** on the project's page in the dashboard, or use `camp firewall`. The API is under `/v1/projects/{project}/firewall`, and the MCP tools are `get_firewall`, `get_firewall_traffic`, `add_firewall_rule`, `update_firewall_rule`, `remove_firewall_rule`, `reorder_firewall_rules`, `block_ip`, `unblock_ip` and `set_attack_challenge_mode`.

## What runs, in this order

1. **The IP block list.** An address or a CIDR range on it is answered `403`. Nothing overrides it, not even an `allow` rule.
2. **The rules, first to last.** The first rule whose conditions all hold decides:
   - `deny`: `403`.
   - `allow`: the request goes through, and the rules after it and attack challenge mode are skipped.
   - `challenge`: the visitor gets the proof-of-work page until they hold a pass; then they go on to the rules below.
   - `rate_limit`: counts the request against the visitor's address. Past the limit the answer is `429` with `Retry-After`; under it, the next rule is tried.
3. **Attack challenge mode,** if it is on: every visitor without a pass gets the proof-of-work page.
4. Otherwise the request goes to your app.

A rule with no conditions matches every request. A rule that is switched off is skipped. An `allow` rule belongs above the rules it should override: put one for your own office address first.

### How a path is matched

A rule sees the path once it has been cleaned up, so that `/admin` is also caught as `/%61dmin`, `//admin`, `/./admin`, `/x/../admin` and `/admin%2fusers`: percent-encoding is decoded (once; `%2f` counts as a slash), repeated slashes are collapsed, and `.` and `..` segments are resolved (`..` stops at the root). The query string is never part of the path. Text that is not valid encoding (`%zz`, a lone `%`) is left as written and never causes an error. Matching is **case-sensitive**: a rule for `/Admin` does not match `/admin`, because paths on the server are case-sensitive too; write a rule for each spelling your app answers to. A trailing slash is kept (`starts_with /docs/` needs the slash), except that `is` and `is_not` treat `/admin` and `/admin/` as the same page.

## Conditions

A rule has up to ten conditions, and all must hold. Each is a field, an operator and one or more values (any of them matches; with `is_not`, none of them may):

| Field | Operators | Values |
|-------|-----------|--------|
| `ip` | `is`, `is_not` | an IPv4 or IPv6 address, or a range such as `203.0.113.0/24` or `2001:db8::/32` |
| `country` | `is`, `is_not` | a two-letter code, such as `NL`. An address with no known country matches `is_not` and never `is` |
| `path` | `is`, `is_not`, `starts_with`, `ends_with`, `contains` | the path without its query string, as the app will most likely read it (see below); case matters |
| `method` | `is`, `is_not` | `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS` |
| `host` | `is`, `is_not`, `ends_with` | the address the visitor used, for example a preview's |
| `user_agent` | `is`, `is_not`, `starts_with`, `contains` | ignores case |

Countries come from the DB-IP Lite country database, which is baked into the server image when it is built and refreshed by each release (data from [db-ip.com](https://db-ip.com), CC BY 4.0). Nothing is downloaded at run time. It is a lookup by address and is right for most, not all, addresses.

## From the command line

```sh
camp firewall rules add "office" --action allow --when "ip is 203.0.113.0/24" --position 1
camp firewall rules add "no Germany" --action deny --when "country is DE"
camp firewall rules add "slow the API" --action rate_limit --when "path starts_with /api" --requests 100 --window 60
camp firewall rules add "check logins" --action challenge --when "path is /login" --when "method is POST"
camp firewall rules set "no Germany" --disable
camp firewall rules move "check logins" --to 2
camp firewall block add 198.51.100.0/24 --note "scanner"
camp firewall attack on
camp firewall show
camp firewall traffic --range 7d
```

Every command that changes something takes `--dry-run`, and so does every MCP tool that changes something (`dry_run: true`): it says what would happen and changes nothing. A rule that denies or challenges can lock real visitors out, so dry-run it and keep the `allow` rule for your own address above it. Names, ids and positions all name a rule.

## Rate limits

`--requests 100 --window 60` lets one address make 100 requests in a 60 second window. The window opens at that address's first request. A request past the limit is refused and does not count, so a visitor who keeps trying gets in as soon as the window is over. Counts are kept in the server's memory (one server): a restart forgets them, and an address can make up to twice the limit across the edge of a window. Each rule and each address is counted on its own (an IPv6 visitor is counted by its /64 network, since one subscriber can use any address inside it; an IPv4 visitor by its address), and changing a rule's limit starts its counts again.

## The challenge page

A challenge (from a `challenge` rule or attack challenge mode) is a short proof-of-work page served by your own Basecamp server, with no third party. The visitor's browser works out a small puzzle (about a second on a typical computer; not measured on phones), the server checks it, and the browser gets a signed cookie, valid for one hour and only for that address. A client that does not run the page's script, such as `curl` or an API client, gets the page and nothing more. So attack challenge mode also turns away your own API callers: put an `allow` rule above for the addresses that call your API, or turn the mode on only while you are under attack.

The page and its check live under `/_basecamp/` on every app's address, which is reserved for the server and is never filtered by the firewall. A proof of work can be turned in again for a new pass until it expires, five minutes after the page was made; the check is rate limited per address. The pass cookie is tied to the address it was earned from (an IPv6 visitor's /64), so a copied cookie does not work from another address; the trade-off is that a visitor who changes network (Wi-Fi to mobile data) is asked to prove themselves again.

## What you see

`camp firewall traffic` and the dashboard show how many requests were denied, allowed by a rule, challenged and rate limited over the last hour (by the minute), day or week (by the hour), and by what decided: each rule, the block list, attack challenge mode. Counts are kept by the minute for 7 days; a rule you delete keeps its counts for those days. A request that passes with nothing deciding is not counted here (the request metrics have it).

## Limits and notes

- At most 100 rules and 1000 block list entries per project, and ten conditions with fifty values each per rule.
- A server installed before the edge gate cannot enforce a firewall. Switching a rule, an address or attack challenge mode on is refused with `gate_unavailable` until the server is upgraded; deleting and switching off always work.
- The firewall runs before deployment protection, so a denied address is never shown a sign-in page.
- The reserved folder `/_basecamp/*` is never gated. A blocked or denied address can still reach the password page, the web analytics intake and the challenge check on an app's address, by design: they are how a visitor signs in, how pages report visits and how a challenge is passed, and none of them serve your app's content.
- The address a rule sees is the one the proxy saw on the connection. A visitor behind a shared address (an office, a mobile network) is counted and blocked with everyone on it.

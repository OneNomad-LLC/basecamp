# Deployment protection

Deployment protection asks visitors to get in before a project's apps answer. You choose, per project, what is protected and how a visitor gets in. A project's admins change it.

Open **Settings** on a project in the dashboard (the **Deployment Protection** card), or use `camp protection`. The API is `/v1/projects/{project}/protection`, and the MCP tools are `get_protection` and `set_protection`.

## What is protected

| Setting | Covers |
|---------|--------|
| `off` | Nothing. |
| `previews` | Every preview address (one per branch or pull request). |
| `all` | Previews and production, with the app's custom domains. |

New projects start with `previews` protected by sign-in, as on Vercel, when the server can enforce it. Projects that existed before protection stay `off` until an admin turns it on. Production is public unless you choose `all`.

`all` also turns away anything that calls the app without a browser: a webhook, a health check from outside, an API client. They get a 401 (or, for a page, a redirect to sign in). If an app has to take webhooks, protect previews only.

## How a visitor gets in

**Basecamp sign-in** (`signin`). A visitor with no cookie is sent to this Basecamp's address. If they are not signed in they sign in there first. If their account is a member of the project (any role; the owner counts), Basecamp sends them back to the app's address with a code that works once, for a minute. The app's address trades the code for a cookie and sends them to the page they asked for. A person who is signed in but not a member sees a page that says so.

The cookie is host-only (it belongs to that one address, never to the app's other addresses or to Basecamp), HTTP-only, signed, and lasts 12 hours. Membership is checked when the visitor gets in, not on every request, so removing a member takes effect within 12 hours.

**A shared password** (`password`). The visitor is sent to a password page on the app's own address (`/_basecamp/protection/password`) and types the password. The cookie lasts 7 days. The password is stored as an Argon2id hash and can never be read back or shown; saving a new one replaces it. Ten wrong tries from one address in fifteen minutes lock that address out for the rest of the window, even for the right password.

Changing the method or the password signs everyone out of the protected addresses.

```sh
camp protection show --project shop
camp protection set --project shop --mode previews --method signin
printf '%s' "$PASSWORD" | camp protection set --project shop --mode all --method password --password-stdin
camp protection set --project shop --mode off --dry-run
```

There is no bypass token: an automated client cannot get through a protected address. Turn protection off, or protect previews only, for anything that has to be reached by a program.

## What it needs

Protection runs in the server's edge gate, so the server must know its own address for the proxy (`CAMP_SERVER_DIAL`). A server installed before the gate existed does not, and refuses to turn protection on (`protection_unavailable`) until it is upgraded. The dashboard and `camp protection show` say so (`available: false`).

The pages under `/_basecamp/` on every app address belong to Basecamp and are never protected, so an app cannot use that folder.

## What to know

- A protected app's other addresses are unaffected: protection covers the addresses Basecamp serves for it (its automatic address per environment, and its verified custom domains under `all`).
- The sign-in code and the cookie are signed with a key derived from the server's encryption key, so they survive restarts and stop working if the key is replaced.
- Used codes are remembered in the server's memory (one server). A restart forgets them, but a code lasts only a minute.
- Wrong passwords are counted in the server's memory per visitor address and project (ten in fifteen minutes, then a wait); right ones are not, so a shared office address is never locked out by many people signing in. A restart resets the count.
- If the gate cannot read its policy when the server starts (the database was not ready), the addresses that ask the gate answer 503 until it can, and the server tries again every few seconds; nothing is let through unchecked meanwhile.
- Every change is in the audit trail (what changed, never the password or its hash).

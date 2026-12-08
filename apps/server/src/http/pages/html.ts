import { brand } from "@onenomad/schema/brand";
import { defaultTokenScopes, elevatedTokenScopes, type TokenScope } from "@onenomad/schema/entities/token";
import { PASSWORD_MIN_LENGTH } from "../../auth/password.ts";

// The page markup, as strings, because the product name must come from brand and must not be typed here.
// Nothing is interpolated except constants from the code base: no value from a request ever reaches this file.
// No inline script or style anywhere (the CSP forbids both). Messages the scripts show or hide are in the
// markup, hidden; the scripts only toggle them and fill in text with textContent.

export const ASSET_PREFIX = "/_plain";

export const doc = (o: { title: string; script?: string; main: string }) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${o.title} - ${brand.productName}</title>
<link rel="icon" type="image/svg+xml" href="${ASSET_PREFIX}/favicon.svg">
<link rel="stylesheet" href="${ASSET_PREFIX}/pages.css">
${o.script ? `<script type="module" src="${ASSET_PREFIX}/${o.script}.js"></script>` : ""}
</head>
<body>
<main>
<p class="brand">${brand.productName}</p>
${o.main}
<noscript><p class="notice">This page needs JavaScript. Turn it on for this site and reload.</p></noscript>
</main>
</body>
</html>
`;

const field = (o: { id: string; label: string; type: "email" | "password" | "text"; autocomplete: string; optional?: boolean; hint?: string; extra?: string }) => `
<div class="field">
<label for="${o.id}">${o.label}</label>
${o.hint ? `<p class="hint" id="${o.id}-hint">${o.hint}</p>` : ""}
<input id="${o.id}" name="${o.id}" type="${o.type}" autocomplete="${o.autocomplete}"${o.optional ? "" : " required"} aria-describedby="${o.hint ? `${o.id}-hint ` : ""}${o.id}-error"${o.type === "email" ? ' autocapitalize="none" spellcheck="false"' : ""}${o.extra ? ` ${o.extra}` : ""}>
<p class="error" id="${o.id}-error" role="alert" hidden></p>
</div>`;

const formError = `<p class="error" id="form-error" role="alert" hidden></p>`;
const newLinkCommand = `<code>${brand.adminCommand} setup-link</code>`;

export const setupPage = () => doc({
  title: "Set up",
  script: "setup",
  main: `<h1>Set up your server</h1>
<p class="lede">Create the owner account. You only do this once.</p>
<section id="no-token" tabindex="-1" hidden>
<p class="notice">This page needs the setup link from the install. The link is missing from the address.</p>
<p>On the server, run ${newLinkCommand} to print a new link, then open that link.</p>
</section>
<section id="invalid-link" tabindex="-1" hidden>
<p class="notice">This setup link has already been used or has expired.</p>
<p>On the server, run ${newLinkCommand} to print a new link, then open that link.</p>
</section>
<form id="setup-form" novalidate>
${field({ id: "organisationName", label: "Name of your organisation (optional)", type: "text", autocomplete: "organization", optional: true, extra: 'maxlength="100"' })}
${field({ id: "email", label: "Your email", type: "email", autocomplete: "username" })}
${field({
    id: "password", label: "Password", type: "password", autocomplete: "new-password",
    hint: `At least ${PASSWORD_MIN_LENGTH} characters. A few random words joined together works well. No other rules.`,
    extra: `data-min="${PASSWORD_MIN_LENGTH}"`,
  })}
${field({ id: "confirm", label: "Password again", type: "password", autocomplete: "new-password" })}
${formError}
<div class="actions"><button type="submit" class="primary">Create account</button></div>
</form>`,
});

// The invite link's page (F2): the secret is in the address after `#`, the script reads it, asks what the invite offers, and takes a password.
// Two shapes: a new email sets a password (with confirmation); an email that already has a login signs in with its own to accept.
export const invitePage = () => doc({
  title: "Accept your invite",
  script: "invite",
  main: `<h1>You are invited</h1>
<p class="lede" id="invite-lede" hidden></p>
<section id="no-token" tabindex="-1" hidden>
<p class="notice">This page needs the invite link. The link is missing from the address.</p>
<p>Open the link you were sent, or ask whoever invited you for a new one.</p>
</section>
<section id="invalid-link" tabindex="-1" hidden>
<p class="notice">This invite link has already been used, was revoked or has expired.</p>
<p>Ask whoever invited you for a new link.</p>
</section>
<form id="invite-form" novalidate hidden>
<p>Projects: <span id="invite-projects"></span></p>
${field({ id: "email", label: "Your email", type: "email", autocomplete: "username", extra: "readonly" })}
<p class="hint" id="existing-note" hidden>This email already has a login here. Enter its password to add these projects to it.</p>
${field({
    id: "password", label: "Password", type: "password", autocomplete: "new-password",
    hint: `At least ${PASSWORD_MIN_LENGTH} characters. A few random words joined together works well. No other rules.`,
    extra: `data-min="${PASSWORD_MIN_LENGTH}"`,
  })}
<div id="confirm-field">
${field({ id: "confirm", label: "Password again", type: "password", autocomplete: "new-password" })}
</div>
<div id="code-field" hidden>
<p class="hint">This account uses two-factor sign-in. Enter the 6-digit code from your authenticator app, or one of your recovery codes.</p>
${field({ id: "code", label: "Code from your authenticator app, or a recovery code", type: "text", autocomplete: "one-time-code", extra: 'spellcheck="false" autocapitalize="none"' })}
</div>
${formError}
<div class="actions"><button type="submit" class="primary" id="invite-submit">Create account</button></div>
</form>`,
});

export const setupDonePage = () => doc({
  title: "Already set up",
  main: `<h1>Setup is already complete</h1>
<p>This server already has an owner, so this setup link cannot be used.</p>
<p><a href="/login">Sign in</a></p>`,
});

export const setupNeededPage = () => doc({
  title: "Setup needed",
  main: `<h1>Finish setting up</h1>
<p>This server has no owner yet. Open the setup link that the install printed. If you no longer have it, run ${newLinkCommand} on the server to print a new one.</p>`,
});

export const loginPage = () => doc({
  title: "Sign in",
  script: "login",
  main: `<h1>Sign in</h1>
<form id="login-form" novalidate>
<div id="password-step">
${field({ id: "email", label: "Email", type: "email", autocomplete: "username" })}
${field({ id: "password", label: "Password", type: "password", autocomplete: "current-password" })}
</div>
<div id="code-step" hidden>
<p class="hint">This account uses two-factor sign-in. Enter the 6-digit code from your authenticator app, or one of your recovery codes.</p>
${field({ id: "code", label: "Code from your authenticator app, or a recovery code", type: "text", autocomplete: "one-time-code", extra: 'spellcheck="false" autocapitalize="none"' })}
</div>
${formError}
<div class="actions"><button type="submit" class="primary">Sign in</button></div>
</form>`,
});

// Plain words for each scope. Typed as a full record so a new scope cannot ship without a sentence.
const scopeWords: Record<TokenScope, { name: string; line: string }> = {
  deploy: { name: "Deploy", line: "Upload code and start new versions of apps." },
  "logs:read": { name: "Read logs", line: "See build and app logs." },
  rollback: { name: "Roll back", line: "Switch an app back to an earlier version." },
  delete: { name: "Delete", line: "Delete apps, projects and their data. This cannot be undone." },
  domains: { name: "Domains", line: "Add, change and remove domains and addresses." },
  "secrets:read": { name: "Read secret values", line: "See the values of secrets, such as passwords and keys." },
  "tokens:manage": { name: "Manage tokens", line: "Create, list and revoke access tokens, never with more access than this one has." },
  "audit:read": { name: "Read the audit log", line: "See who changed what, and when." },
  "members:manage": { name: "Manage people", line: "Invite people, change roles and remove members of the projects you may manage." },
  "flags:read": { name: "Read flags", line: "See feature flags and what they serve for a context." },
  "flags:write": { name: "Change flags", line: "Create flags and change their settings; apps see the change within seconds." },
};

const defaultList = defaultTokenScopes
  .map((s) => `<li><input type="hidden" name="scope" value="${s}" data-default="true"><strong>${scopeWords[s].name}.</strong> ${scopeWords[s].line}</li>`)
  .join("\n");

const elevatedList = elevatedTokenScopes
  .map((s) => `<div class="scope"><input type="checkbox" id="scope-${s}" name="scope" value="${s}"><label for="scope-${s}"><strong>${scopeWords[s].name}</strong><span>${scopeWords[s].line}</span></label></div>`)
  .join("\n");

export const cliLoginPage = () => doc({
  title: "Approve a sign-in",
  script: "cli-login",
  main: `<h1>Approve a command-line sign-in</h1>
<section id="no-code" tabindex="-1" hidden>
<p class="notice">This page needs a code in the address.</p>
<p>Run <code>${brand.cliCommand} login</code> in your terminal again and open the link it prints.</p>
</section>
<section id="gone" tabindex="-1" hidden>
<p class="notice">No sign-in is waiting with this code. It may have expired, or already been answered.</p>
<p>Run <code>${brand.cliCommand} login</code> in your terminal again and open the link it prints.</p>
</section>
<section id="approved" tabindex="-1" hidden>
<p class="notice ok">Approved. You can close this tab and return to your terminal.</p>
</section>
<section id="denied" tabindex="-1" hidden>
<p class="notice info">Denied. Nothing was signed in. You can close this tab and return to your terminal.</p>
</section>
<section id="ask">
<p class="lede">A program is asking to act as you on this server. Approve it only if you just started it yourself.</p>
<p>Check that this code is the same as the one in your terminal:</p>
<p class="code" id="code" aria-label="Code to match"></p>
<dl>
<dt>Signed in as</dt><dd id="who">...</dd>
<dt>The program says it is</dt><dd id="client">...</dd>
<dt>Requested from</dt><dd id="requested">...</dd>
<dt>The code works until</dt><dd id="expires">...</dd>
</dl>
<p class="notice info">Approve only if you just ran camp login yourself in a terminal.</p>
<p class="hint">The name above is whatever the program told the server. Nothing checks it, so rely on the code, not the name.</p>
<form id="approve-form" novalidate>
<h2>It will be able to</h2>
<ul class="plain">
${defaultList}
</ul>
<fieldset>
<legend>Extra permissions, off unless you tick them</legend>
<p class="hint">Only the owner can grant these. Leave them off unless this program needs them.</p>
${elevatedList}
</fieldset>
${formError}
<div class="actions">
<button type="submit" class="primary" name="decision" value="approve">Approve</button>
<button type="submit" name="decision" value="deny">Deny</button>
</div>
</form>
</section>`,
});

export const homePage = () => doc({
  title: "Home",
  script: "home",
  main: `<h1>You are signed in</h1>
<dl>
<dt>Signed in as</dt><dd id="who">...</dd>
<dt>Server address</dt><dd id="address"></dd>
</dl>
<p>The dashboard arrives in a later version. The command line (<code>${brand.cliCommand}</code>) and the API are fully usable now. Two steps to your first app:</p>
<h2>1. Sign the command line in to this server</h2>
<p class="cmd"><code id="cmd-login" data-prefix="${brand.cliCommand} login ">${brand.cliCommand} login (this server's address)</code></p>
<p class="hint">It prints a link; open it here, check the code and approve.</p>
<h2>2. Deploy a folder</h2>
<p class="cmd"><code id="cmd-project">${brand.cliCommand} projects create "My project"</code></p>
<p class="cmd"><code id="cmd-deploy">${brand.cliCommand} deploy ./my-folder --app my-app --create</code></p>
<p class="hint">The first line makes a project (once). The second packs the folder, builds it and prints the address of your app.</p>
${formError}
<div class="actions"><button type="button" id="signout">Sign out</button></div>`,
});

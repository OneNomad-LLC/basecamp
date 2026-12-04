/* global history, location */
import { parseHashToken } from "./lib.js";
import { $, api, clearErrors, setBusy, setFieldError, showApiError, showOnly } from "./ui.js";

// As setup.js: the secret is in the address after `#`, which the browser never sends. Read it once, take it out of the address bar,
// and keep it only in this variable.
const token = parseHashToken(location.hash);
if (location.hash) history.replaceState(null, "", location.pathname + location.search);

const sections = ["no-token", "invalid-link", "invite-form"];
const form = $("invite-form");
const email = $("email");
const password = $("password");
const confirm = $("confirm");
const code = $("code");
const inputs = [password, confirm, code];
let existing = false;

const invalid = () => { showOnly(sections, "invalid-link"); $("invite-lede").hidden = true; $("invalid-link").focus(); };

async function load() {
  if (!token) { showOnly(sections, "no-token"); return; }
  const r = await api("POST", "/v1/invites/preview", { token });
  if (!r.ok) { if (r.error.code === "invite_invalid") invalid(); else { showOnly(sections, "invite-form"); showApiError(r.error, inputs); } return; }
  const p = r.data;
  existing = p.accountExists;
  email.value = p.email;
  $("invite-projects").textContent = p.projects.map((x) => `${x.name} (${x.role})`).join(", ");
  $("invite-lede").textContent = `Join ${p.organisationName}.`;
  $("invite-lede").hidden = false;
  $("existing-note").hidden = !existing;
  $("confirm-field").hidden = existing;
  password.autocomplete = existing ? "current-password" : "new-password";
  $("invite-submit").textContent = existing ? "Accept" : "Create account";
  showOnly(sections, "invite-form");
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  clearErrors(inputs);
  if (!existing) {
    const min = Number(password.dataset.min);
    if ([...password.value].length < min) {
      setFieldError(password, `The password must be at least ${min} characters.`);
      password.focus();
      return;
    }
    if (confirm.value !== password.value) {
      setFieldError(confirm, "The two passwords are not the same.");
      confirm.focus();
      return;
    }
  }
  setBusy(form, true);
  const body = { token, password: password.value };
  if (!$("code-field").hidden) body.code = code.value;
  const r = await api("POST", "/v1/invites/accept", body);
  if (r.ok) {
    password.value = "";
    confirm.value = "";
    code.value = "";
    location.assign("/");
    return;
  }
  setBusy(form, false);
  if (r.error.code === "invite_invalid") { invalid(); return; }
  if (r.error.code === "two_factor_required") { // the password was right: ask for the code, keep the password for the next try
    $("code-field").hidden = false;
    showApiError(r.error, inputs);
    code.focus();
    return;
  }
  if (r.error.code === "two_factor_invalid" || r.error.code === "two_factor_locked") {
    code.value = "";
    showApiError(r.error, inputs);
    code.focus();
    return;
  }
  password.value = "";
  confirm.value = "";
  showApiError(r.error, inputs);
  if (r.error.code === "invalid_credentials") password.focus();
});

load();

/* global history, location */
import { parseHashToken } from "./lib.js";
import { $, api, clearErrors, setBusy, setFieldError, showApiError, showOnly } from "./ui.js";

// The token lives in the address after `#`, which the browser never sends. Read it once, then take it out
// of the address bar and history entry. It is kept only in this variable.
const token = parseHashToken(location.hash);
if (location.hash) history.replaceState(null, "", location.pathname + location.search);

const sections = ["no-token", "invalid-link", "setup-form"];
const form = $("setup-form");
const email = $("email");
const password = $("password");
const confirm = $("confirm");
const organisation = $("organisationName");
const inputs = [organisation, email, password, confirm];

if (!token) showOnly(sections, "no-token");

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  clearErrors(inputs);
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
  setBusy(form, true);
  const r = await api("POST", "/v1/auth/setup", { setupToken: token, email: email.value, password: password.value, organisationName: organisation.value.trim() || undefined });
  if (r.ok) {
    password.value = "";
    confirm.value = "";
    location.assign("/");
    return;
  }
  setBusy(form, false);
  if (r.error.code === "setup_link_invalid") { showOnly(sections, "invalid-link"); $("invalid-link").focus(); return; }
  showApiError(r.error, inputs);
});

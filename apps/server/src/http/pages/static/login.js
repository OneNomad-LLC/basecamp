/* global location, URLSearchParams */
import { safeNext } from "./lib.js";
import { $, api, clearErrors, setBusy, showApiError } from "./ui.js";

const form = $("login-form");
const email = $("email");
const password = $("password");
const code = $("code");
const inputs = [email, password, code];
// Set once a right password has been answered with two_factor_required: the form then asks for the code instead.
let challenge = null;

const showStep = (second) => {
  $("password-step").hidden = second;
  $("code-step").hidden = !second;
  if (second) code.focus(); else password.focus();
};

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  clearErrors(inputs);
  setBusy(form, true);
  const r = challenge
    ? await api("POST", "/v1/auth/sign-in/two-factor", { challenge, code: code.value })
    : await api("POST", "/v1/auth/sign-in", { email: email.value, password: password.value });
  if (r.ok) {
    password.value = "";
    code.value = "";
    location.assign(safeNext(new URLSearchParams(location.search).get("next")));
    return;
  }
  setBusy(form, false);
  password.value = "";
  code.value = "";
  if (r.error.code === "two_factor_required") {
    if (!challenge && typeof r.error.detail?.challenge === "string") { challenge = r.error.detail.challenge; showStep(true); return; }
    challenge = null; // the sign-in ran out of time: back to the password
    showStep(false);
  }
  showApiError(r.error, inputs);
  if (r.error.code === "invalid_credentials") password.focus();
  if (r.error.code === "two_factor_invalid") code.focus();
});

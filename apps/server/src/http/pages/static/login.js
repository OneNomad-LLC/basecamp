/* global location, URLSearchParams */
import { safeNext } from "./lib.js";
import { $, api, clearErrors, setBusy, showApiError } from "./ui.js";

const form = $("login-form");
const email = $("email");
const password = $("password");
const inputs = [email, password];

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  clearErrors(inputs);
  setBusy(form, true);
  const r = await api("POST", "/v1/auth/sign-in", { email: email.value, password: password.value });
  if (r.ok) {
    password.value = "";
    location.assign(safeNext(new URLSearchParams(location.search).get("next")));
    return;
  }
  setBusy(form, false);
  password.value = "";
  showApiError(r.error, inputs);
  if (r.error.code === "invalid_credentials") password.focus();
});

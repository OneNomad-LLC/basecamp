/* global location, URLSearchParams */
import { normaliseCode } from "./lib.js";
import { $, api, setBusy, setFormError, showOnly } from "./ui.js";

const sections = ["no-code", "ask", "approved", "denied"];
const code = normaliseCode(new URLSearchParams(location.search).get("code") ?? "");
const form = $("approve-form");
const said = (e) => `${e.message} ${e.hint ?? ""}`.trim();
const signedOut = (e) => e.code === "auth_required" || e.code === "session_expired";
const goToSignIn = () => location.assign(`/login?next=${encodeURIComponent(location.pathname + location.search)}`);

if (!code) {
  showOnly(sections, "no-code");
} else {
  $("code").textContent = code;
  const me = await api("GET", "/v1/auth/me");
  if (me.ok) $("who").textContent = me.data.user.email;
  else if (signedOut(me.error)) goToSignIn();
  else setFormError(said(me.error));
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!code) return;
  const deny = event.submitter?.value === "deny";
  const scopes = [...form.querySelectorAll("input[name=scope]")]
    .filter((box) => box.dataset.default === "true" || box.checked)
    .map((box) => box.value);
  setFormError("");
  setBusy(form, true);
  const r = await api("POST", "/v1/auth/cli-login/approve", { userCode: code, scopes, deny });
  if (r.ok) {
    showOnly(sections, r.data.status === "approved" ? "approved" : "denied");
    $(r.data.status).focus();
    return;
  }
  setBusy(form, false);
  if (signedOut(r.error)) goToSignIn();
  else setFormError(said(r.error));
});

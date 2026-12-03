/* global location */
import { $, api, setFormError } from "./ui.js";

$("address").textContent = location.origin;
// The command to sign in carries this server's own address. textContent only: nothing here is read as markup.
$("cmd-login").textContent = `${$("cmd-login").dataset.prefix}${location.origin}`;

const me = await api("GET", "/v1/auth/me");
if (me.ok) $("who").textContent = me.data.user.email;
else if (me.error.code === "auth_required" || me.error.code === "session_expired") location.assign("/login");
else $("who").textContent = "(could not load)";

$("signout").addEventListener("click", async () => {
  const r = await api("POST", "/v1/auth/sign-out");
  if (r.ok || r.error.code === "auth_required") location.assign("/login");
  else setFormError(`${r.error.message} ${r.error.hint ?? ""}`.trim());
});

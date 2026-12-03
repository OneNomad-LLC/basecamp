/* global document, fetch */
// DOM helpers shared by the page scripts. Every value shown is set as text, never as markup.
import { describeError, request } from "./lib.js";

export const $ = (id) => document.getElementById(id);
export const api = (method, path, body) => request(fetch, method, path, body);

/** Show `message` in the error element next to `input`, or clear it when `message` is empty. */
export function setFieldError(input, message) {
  const el = $(`${input.id}-error`);
  el.textContent = message || "";
  el.hidden = !message;
  if (message) input.setAttribute("aria-invalid", "true"); else input.removeAttribute("aria-invalid");
}

export function setFormError(message) {
  const el = $("form-error");
  el.textContent = message || "";
  el.hidden = !message;
}

export const clearErrors = (inputs) => { setFormError(""); for (const i of inputs) setFieldError(i, ""); };

/** Show an API error next to the fields it names, or at the top of the form. Focuses the first problem. */
export function showApiError(error, inputs) {
  const d = describeError(error, inputs.map((i) => i.name));
  let first = null;
  for (const i of inputs) {
    if (d.fields[i.name]) { setFieldError(i, d.fields[i.name]); first ??= i; }
  }
  if (d.form) setFormError(d.form);
  first?.focus();
  return d;
}

/** Disable the form's buttons while a request runs, so a double click sends once. */
export function setBusy(form, busy) {
  for (const b of form.querySelectorAll("button")) b.disabled = busy;
  form.setAttribute("aria-busy", String(busy));
}

/** Show one named section and hide the others. */
export function showOnly(ids, shown) {
  for (const id of ids) $(id).hidden = id !== shown;
}

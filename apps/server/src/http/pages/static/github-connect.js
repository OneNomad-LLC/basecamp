/* global document */
// The page holds the manifest form for GitHub; sending it is the page's only job (the CSP forbids an inline script).
document.getElementById("manifest-form")?.submit();

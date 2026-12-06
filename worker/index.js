/*
 * Website enquiry handler (Cloudflare Worker).
 *
 * Cloudflare serves the website's pages exactly as before. Only requests to /api/*
 * reach this code (see "run_worker_first" in wrangler.jsonc).
 *
 * POST /api/enquiry — the quote forms post here:
 *   1. checks the Cloudflare Turnstile token, which keeps bots out;
 *   2. emails the enquiry to ENQUIRY_EMAIL through Cloudflare Email Service;
 *   3. sends the visitor to the thank-you page (the same page Basin used to show).
 *
 * WhatConverts reads the form in the visitor's browser before it is sent, so it records
 * every enquiry whatever happens here. That is why a failed email still thanks the visitor:
 * the lead is already in WhatConverts and Neart Command.
 *
 * Settings, in the Worker's "Variables and Secrets" in Cloudflare:
 *   TURNSTILE_SECRET  secret  Turnstile widget's secret key
 *   ENQUIRY_EMAIL     secret  inbox that receives enquiries (a verified destination address)
 * and in wrangler.jsonc: SITE_NAME, FROM_EMAIL, PHONE, and THANK_YOU_PATH (default /thank-you/).
 */

const MAX_BODY_BYTES = 64 * 1024;
const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

// [form field, label in the email, max length]
const FIELDS = [
  ["name", "Name", 120],
  ["phone", "Phone", 40],
  ["email", "Email", 200],
  ["postcode", "Postcode", 12],
  ["project_scope", "Type of work", 80],
  ["message", "Project details", 5000],
  ["source_page", "Sent from page", 200],
  ["page", "Sent from page", 200],
];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/api/enquiry") return env.ASSETS.fetch(request);
    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
    }
    return handleEnquiry(request, env, url);
  },
};

export async function handleEnquiry(request, env, url) {
  const form = await readForm(request);
  if (!form) return problemPage(env, "/", 400);

  const data = {};
  for (const [field, , max] of FIELDS) {
    data[field] = clean(form.get(field), max);
  }
  const backTo = safePath(data.source_page) || refererPath(request, url) || "/";
  if (!data.name || (!data.phone && !data.email)) return problemPage(env, backTo, 400);

  // The widget names its field "cf-captcha-response" (data-response-field-name) so that
  // WhatConverts, which skips fields with "captcha" in the name, doesn't record the token.
  const token = form.get("cf-captcha-response") || form.get("cf-turnstile-response");
  const check = await checkTurnstile(token, request, env);
  if (check === "failed") {
    console.warn("Enquiry rejected: Turnstile check failed", { page: data.source_page || data.page });
    return problemPage(env, backTo, 403);
  }

  try {
    await sendEmail(env, data, check, url.hostname);
  } catch (error) {
    console.error("Enquiry email not sent", { code: error && error.code, message: error && error.message, page: data.source_page || data.page });
  }
  const thankYou = safePath(env.THANK_YOU_PATH) || "/thank-you/";
  return Response.redirect(new URL(thankYou, url).toString(), 303);
}

async function readForm(request) {
  const length = Number(request.headers.get("content-length") || 0);
  if (length > MAX_BODY_BYTES) return null;
  try {
    const body = await request.arrayBuffer();
    if (body.byteLength > MAX_BODY_BYTES) return null;
    const type = request.headers.get("content-type") || "";
    return await new Response(body, { headers: { "content-type": type } }).formData();
  } catch {
    return null;
  }
}

// "passed", "failed", or "unchecked" (secret not set, or Turnstile could not be reached).
// An enquiry that could not be checked is still delivered, marked as unchecked.
async function checkTurnstile(token, request, env) {
  if (!env.TURNSTILE_SECRET) {
    console.error("TURNSTILE_SECRET is not set: enquiries are not being checked for bots");
    return "unchecked";
  }
  if (typeof token !== "string" || !token || token.length > 2048) return "failed";
  const body = new FormData();
  body.append("secret", env.TURNSTILE_SECRET);
  body.append("response", token);
  const ip = request.headers.get("cf-connecting-ip");
  if (ip) body.append("remoteip", ip);
  try {
    const response = await fetch(SITEVERIFY_URL, { method: "POST", body });
    const result = await response.json();
    if (result.success) return "passed";
    const codes = result["error-codes"] || [];
    // Our own settings are wrong (bad secret): don't punish the visitor for it.
    if (codes.includes("invalid-input-secret") || codes.includes("missing-input-secret")) {
      console.error("Turnstile rejected the secret key", codes);
      return "unchecked";
    }
    return "failed";
  } catch (error) {
    console.error("Turnstile could not be reached", error && error.message);
    return "unchecked";
  }
}

async function sendEmail(env, data, check, hostname) {
  if (!env.ENQUIRY_EMAIL) throw Object.assign(new Error("ENQUIRY_EMAIL is not set"), { code: "NO_RECIPIENT" });
  const site = env.SITE_NAME || hostname;
  const flag = check === "unchecked" ? "[Not spam-checked] " : "";
  const about = [data.project_scope, data.postcode].filter(Boolean).join(", ");
  const subject = oneLine(`${flag}New enquiry: ${data.name}${about ? ` (${about})` : ""}`).slice(0, 200);

  const received = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London", weekday: "short", day: "numeric", month: "short",
    year: "numeric", hour: "2-digit", minute: "2-digit",
  }).format(new Date());

  const rows = FIELDS.filter(([field]) => data[field]).map(([field, label]) => [field, label, data[field]]);
  const text = [
    `New enquiry from the ${site} website.`,
    "",
    ...rows.map(([, label, value]) => `${label}: ${value}`),
    `Received: ${received} (UK time)`,
    check === "unchecked" ? "\nNote: this enquiry could not be checked for spam." : "",
    "",
    "Reply to this email to answer the customer directly.",
  ].join("\n");

  const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;font-size:15px;color:#1f2933">
<p>New enquiry from the <strong>${escapeHtml(site)}</strong> website.</p>
<table cellpadding="6" style="border-collapse:collapse">
${rows.map(([field, label, value]) => `<tr><td style="color:#5f6b76;vertical-align:top;white-space:nowrap">${escapeHtml(label)}</td><td>${valueHtml(field, value)}</td></tr>`).join("\n")}
<tr><td style="color:#5f6b76">Received</td><td>${escapeHtml(received)} (UK time)</td></tr>
</table>
${check === "unchecked" ? "<p><em>This enquiry could not be checked for spam.</em></p>" : ""}
<p style="color:#5f6b76">Reply to this email to answer the customer directly.</p>
</body></html>`;

  const message = {
    to: env.ENQUIRY_EMAIL,
    from: { email: env.FROM_EMAIL, name: `${site} website` },
    subject,
    text,
    html,
  };
  if (looksLikeEmail(data.email)) message.replyTo = { email: data.email, name: oneLine(data.name).slice(0, 120) };
  await env.EMAIL.send(message);
}

function problemPage(env, backTo, status) {
  const site = escapeHtml(env.SITE_NAME || "our");
  const phone = env.PHONE || "";
  const phoneLink = phone
    ? ` or call us on <a href="tel:${escapeHtml(phone.replace(/\s/g, ""))}">${escapeHtml(phone)}</a>`
    : "";
  const page = `<!doctype html><html lang="en-GB"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>Your enquiry wasn't sent | ${site}</title>
<style>body{font-family:Arial,sans-serif;color:#1f2933;max-width:560px;margin:15vh auto;padding:0 20px;line-height:1.5}
a{color:inherit}.button{display:inline-block;margin-top:12px;padding:12px 20px;background:#1f2933;color:#fff;text-decoration:none;border-radius:6px}</style>
</head><body>
<h1>Sorry, your enquiry wasn't sent</h1>
<p>Please go back and send the form again${phoneLink}.</p>
<a class="button" href="${escapeHtml(backTo)}">Back to the form</a>
</body></html>`;
  return new Response(page, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

function clean(value, max) {
  if (typeof value !== "string") return "";
  return value.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim().slice(0, max);
}

function oneLine(value) {
  return value.replace(/\s+/g, " ").trim();
}

// A path on this site such as "/exterior/", or "" if the value isn't one.
function safePath(value) {
  return /^\/[A-Za-z0-9\-_/.]*$/.test(value || "") && !value.startsWith("//") && !value.includes("..") ? value : "";
}

// The page the form was on, from the Referer header, if it is on this site.
function refererPath(request, url) {
  try {
    const referer = new URL(request.headers.get("referer") || "");
    return referer.origin === url.origin ? safePath(referer.pathname) : "";
  } catch {
    return "";
  }
}

function looksLikeEmail(value) {
  return /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(value || "");
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function valueHtml(field, value) {
  const safe = escapeHtml(value);
  if (field === "phone") return `<a href="tel:${escapeHtml(value.replace(/[^\d+]/g, ""))}">${safe}</a>`;
  if (field === "email" && looksLikeEmail(value)) return `<a href="mailto:${safe}">${safe}</a>`;
  return safe.replace(/\n/g, "<br>");
}

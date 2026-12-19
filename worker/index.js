import { EmailMessage } from "cloudflare:email";

const DEST_EMAIL = "hello@disside.com";
const FROM_EMAIL = "forms@forms.disside.com";
const FROM_NAME = "Disside Website";
const MIN_FILL_MS = 3000;
const MAX_FIELDS = 40;
const MAX_CAREERS_BYTES = 10 * 1024 * 1024;
const MAX_DEFAULT_BYTES = 5 * 1024 * 1024;

const CAREERS_EXT = /\.(pdf|docx?)$/i;
const DEFAULT_EXT = /\.(pdf|docx?|pptx?|png|jpe?g|webp|zip|txt)$/i;
const ALLOWED_MIMES = new Set([
  "",
  "application/octet-stream",
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/zip",
  "application/x-zip-compressed",
  "image/png",
  "image/jpeg",
  "image/webp",
  "text/plain",
]);

const SKIP_FIELDS = new Set([
  "_subject",
  "_template",
  "_captcha",
  "_honey",
  "_loaded_at",
  "_replyto",
  "cf-turnstile-response",
  "g-recaptcha-response",
  "_enrichment_token",
]);

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });

const cleanText = (v, maxLen = 4000) =>
  String(v ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .trim()
    .slice(0, maxLen);

const cleanHeader = (v, maxLen = 160) =>
  String(v ?? "")
    .replace(/[\r\n\u0000-\u001f]+/g, " ")
    .trim()
    .slice(0, maxLen);

const bytesToBase64 = (bytes) => {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
};

const utf8ToBase64 = (str) => bytesToBase64(new TextEncoder().encode(str));
const wrapBase64 = (b64) => b64.replace(/.{76}/g, "$&\r\n");
const encodeWord = (str) => `=?UTF-8?B?${utf8ToBase64(str)}?=`;

const escapeHtml = (str) =>
  String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const isAllowedHost = (host) => {
  const h = host.toLowerCase();
  return h === "disside.com" || h === "www.disside.com" || h === "disside.hello-69c.workers.dev" || h.endsWith(".hello-69c.workers.dev");
};

const hostsMatch = (reqHost, sourceHost) => {
  const a = reqHost.toLowerCase();
  const b = sourceHost.toLowerCase();
  if (a === b) return true;
  if (a.replace(/^www\./, "") === "disside.com" && b.replace(/^www\./, "") === "disside.com") return true;
  return false;
};

const checkOrigin = (req, reqHost) => {
  const origin = req.headers.get("origin") || "";
  const referer = req.headers.get("referer") || "";
  const candidate = origin || referer;
  if (!candidate) return false;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "https:") return false;
    return isAllowedHost(parsed.hostname) && hostsMatch(reqHost, parsed.hostname);
  } catch {
    return false;
  }
};


const b64url = (bytes) =>
  bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");

const fromB64url = (str) => {
  const pad = str.length % 4 === 0 ? "" : "=".repeat(4 - (str.length % 4));
  const bin = atob(str.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

const hmacKey = async (secret) =>
  crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );

const signEnrichmentToken = async (secret, email, name) => {
  if (!secret || !email) return null;
  const payload = JSON.stringify({ e: email.toLowerCase(), n: cleanText(name, 120), exp: Date.now() + 30 * 60 * 1000 });
  const payloadB64 = b64url(new TextEncoder().encode(payload));
  const key = await hmacKey(secret);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64)));
  return `${payloadB64}.${b64url(sig)}`;
};

const verifyEnrichmentToken = async (secret, token, email) => {
  if (!secret || !token || !email || !token.includes(".")) return false;
  try {
    const [payloadB64, sigB64] = token.split(".");
    if (!payloadB64 || !sigB64) return false;
    const key = await hmacKey(secret);
    const ok = await crypto.subtle.verify("HMAC", key, fromB64url(sigB64), new TextEncoder().encode(payloadB64));
    if (!ok) return false;
    const data = JSON.parse(new TextDecoder().decode(fromB64url(payloadB64)));
    if (!data || typeof data.exp !== "number" || Date.now() > data.exp) return false;
    return typeof data.e === "string" && data.e.toLowerCase() === email.toLowerCase();
  } catch {
    return false;
  }
};

const safeEqual = (a, b) => {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

const extractEmail = (raw) => {
  const s = cleanHeader(raw, 254);
  return /^[^\s@<>,"']+@[^\s@<>,"']+\.[^\s@<>,"']{2,}$/.test(s) ? s : "";
};

const sanitizeFilename = (name) =>
  String(name || "attachment")
    .replace(/[^a-zA-Z0-9._ -]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120) || "attachment";

const buildMime = ({ subject, replyTo, rows, attachment }) => {
  const domain = FROM_EMAIL.split("@")[1];
  const msgId = `<${crypto.randomUUID()}@${domain}>`;
  const altBoundary = `----=_Alt_${crypto.randomUUID().replace(/-/g, "")}`;
  const mixBoundary = `----=_Mix_${crypto.randomUUID().replace(/-/g, "")}`;

  const plainLines = rows.map(([k, v]) => `${k}: ${v}`);
  const plainBody = `${plainLines.join("\n")}\n\nSent ${new Date().toISOString()} via disside.com`;

  const htmlRows = rows
    .map(
      ([k, v]) =>
        `<tr><th style="text-align:left;vertical-align:top;padding:8px 12px;border-bottom:1px solid #e5e5e5;color:#555;font-weight:600;white-space:nowrap;">${escapeHtml(k)}</th><td style="padding:8px 12px;border-bottom:1px solid #e5e5e5;color:#111;white-space:pre-wrap;">${escapeHtml(v)}</td></tr>`,
    )
    .join("");
  const htmlBody = `<!doctype html><html><body style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;font-size:14px;line-height:1.5;color:#111;margin:0;padding:16px;"><table style="border-collapse:collapse;width:100%;max-width:680px;border:1px solid #e5e5e5;">${htmlRows}</table></body></html>`;

  const altPart = [
    `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
    "",
    `--${altBoundary}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(utf8ToBase64(plainBody)),
    "",
    `--${altBoundary}`,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(utf8ToBase64(htmlBody)),
    "",
    `--${altBoundary}--`,
  ].join("\r\n");

  const headers = [
    `From: ${encodeWord(FROM_NAME)} <${FROM_EMAIL}>`,
    `To: <${DEST_EMAIL}>`,
  ];
  if (replyTo) headers.push(`Reply-To: <${replyTo}>`);
  headers.push(
    `Subject: ${encodeWord(subject)}`,
    `Message-ID: ${msgId}`,
    `Date: ${new Date().toUTCString()}`,
    "MIME-Version: 1.0",
  );

  if (!attachment) {
    return headers.join("\r\n") + "\r\n" + altPart + "\r\n";
  }

  const safeName = sanitizeFilename(attachment.name);
  const contentType = attachment.type || "application/octet-stream";
  const mixedBody = [
    `Content-Type: multipart/mixed; boundary="${mixBoundary}"`,
    "",
    `--${mixBoundary}`,
    altPart,
    "",
    `--${mixBoundary}`,
    `Content-Type: ${contentType}; name="${safeName}"`,
    `Content-Disposition: attachment; filename="${safeName}"`,
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(bytesToBase64(attachment.bytes)),
    "",
    `--${mixBoundary}--`,
  ].join("\r\n");

  return headers.join("\r\n") + "\r\n" + mixedBody + "\r\n";
};

async function handleForm(request, env) {
  if (request.method !== "POST") {
    return json({ ok: false, success: "false", error: "Method not allowed." }, 405);
  }

  const url = new URL(request.url);
  if (!isAllowedHost(url.hostname) || !checkOrigin(request, url.hostname)) {
    return json({ ok: false, success: "false", error: "Forbidden origin." }, 403);
  }

  const ct = request.headers.get("content-type") || "";
  if (!ct.toLowerCase().includes("multipart/form-data")) {
    return json({ ok: false, success: "false", error: "Expected multipart/form-data." }, 400);
  }

  let fd;
  try {
    fd = await request.formData();
  } catch {
    return json({ ok: false, success: "false", error: "Invalid form data." }, 400);
  }

  // 1. Honeypot check
  const honey = String(fd.get("_honey") || "").trim();
  if (honey.length > 0) {
    return json({ ok: false, success: "false", error: "Submission rejected." }, 400);
  }

  // 2. Minimum fill time check (3 seconds)
  const loadedAt = Number(fd.get("_loaded_at"));
  if (!Number.isFinite(loadedAt) || Date.now() - loadedAt < MIN_FILL_MS) {
    return json({ ok: false, success: "false", error: "Please take a moment and try again." }, 400);
  }

  // 3. Test-drop header check (constant-time against TEST_TOKEN)
  const testHeader = request.headers.get("x-form-test") || "";
  const isTestDrop = Boolean(env.TEST_TOKEN) && safeEqual(testHeader, env.TEST_TOKEN);

  // 4. Turnstile server-side verification
  const tsToken = String(fd.get("cf-turnstile-response") || "").trim();
  if (!isTestDrop || tsToken.length > 0) {
    if (!tsToken || tsToken.length > 2048 || !env.TURNSTILE_SECRET_KEY) {
      return json({ ok: false, success: "false", error: "Please complete the verification and try again." }, 403);
    }

    let tj;
    try {
      const tv = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        signal: AbortSignal.timeout(10000),
        body: new URLSearchParams({
          secret: env.TURNSTILE_SECRET_KEY,
          response: tsToken,
          remoteip: request.headers.get("cf-connecting-ip") || "",
        }),
      });
      if (!tv.ok) throw new Error(`siteverify ${tv.status}`);
      tj = await tv.json();
    } catch {
      return json({ ok: false, success: "false", error: "Verification failed. Please try again." }, 403);
    }

    if (!tj || tj.success !== true) {
      return json({ ok: false, success: "false", error: "Verification failed. Please try again." }, 403);
    }
    if (!tj.hostname || !hostsMatch(url.hostname, String(tj.hostname))) {
      return json({ ok: false, success: "false", error: "Verification hostname mismatch." }, 403);
    }
  }

  // 5. Extract rows, subject, reply-to, and optional attachment
  const rawSubject = cleanHeader(fd.get("_subject") || "Website enquiry — Disside", 160);
  const subject = rawSubject || "Website enquiry — Disside";
  const formLabel = cleanText(fd.get("Form") || fd.get("form") || "", 60).toLowerCase();
  const isCareers = formLabel === "careers" || subject.startsWith("[Disside Careers]");

  const rows = [];
  let replyTo = extractEmail(fd.get("_replyto"));
  let fileEntry = null;

  for (const [k, v] of fd.entries()) {
    if (v instanceof File) {
      if (v.size > 0 && !fileEntry) fileEntry = v;
      continue;
    }
    if (SKIP_FIELDS.has(k) || k.startsWith("_")) continue;
    if (rows.length >= MAX_FIELDS) continue;
    const key = cleanHeader(k, 80);
    const val = cleanText(v, 4000);
    if (!key || !val) continue;
    if (!replyTo && key.toLowerCase() === "email") {
      replyTo = extractEmail(val);
    }
    rows.push([key, val]);
  }

  if (rows.length === 0) {
    return json({ ok: false, success: "false", error: "Empty submission." }, 400);
  }

  // 6. Validate optional attachment
  let attachment = null;
  if (fileEntry) {
    const maxBytes = isCareers ? MAX_CAREERS_BYTES : MAX_DEFAULT_BYTES;
    const extRegex = isCareers ? CAREERS_EXT : DEFAULT_EXT;
    if (fileEntry.size > maxBytes) {
      return json(
        { ok: false, success: "false", error: `Attachment exceeds the ${isCareers ? "10 MB" : "5 MB"} limit.` },
        413,
      );
    }
    const safeName = sanitizeFilename(fileEntry.name);
    const mime = (fileEntry.type || "").toLowerCase().split(";")[0].trim();
    if (!extRegex.test(safeName) || !ALLOWED_MIMES.has(mime)) {
      return json({ ok: false, success: "false", error: "Unsupported attachment file type." }, 400);
    }
    const bytes = new Uint8Array(await fileEntry.arrayBuffer());
    attachment = { name: safeName, type: mime || "application/octet-stream", bytes };
  }

  // 7. Build MIME message
  const mime = buildMime({ subject, replyTo, rows, attachment });
  const leadName = cleanText(fd.get("Name") || fd.get("name") || "", 120);
  const enrichmentToken = !hasValidEnrichment && replyTo ? await signEnrichmentToken(enrichSecret, replyTo, leadName) : null;

  if (isTestDrop) {
    console.log(
      JSON.stringify({
        test_drop: true,
        host: url.hostname,
        subject,
        fields: rows.length,
        hasReplyTo: Boolean(replyTo),
        attachment: attachment ? { name: attachment.name, bytes: attachment.bytes.length } : null,
        mimeBytes: mime.length,
        at: new Date().toISOString(),
      }),
    );
    return json({
      ok: true,
      success: "true",
      test_drop: true,
      subject,
      fields: rows.length,
      hasReplyTo: Boolean(replyTo),
      attachment: attachment ? { name: attachment.name, bytes: attachment.bytes.length } : null,
      ...(enrichmentToken ? { enrichmentToken } : {}),
    });
  }

  // 8. Deliver via Cloudflare Email binding
  if (!env.EMAIL) {
    return json({ ok: false, success: "false", error: "Email delivery not configured." }, 502);
  }
  try {
    await env.EMAIL.send(new EmailMessage(FROM_EMAIL, DEST_EMAIL, mime));
  } catch (err) {
    console.error("EMAIL.send failed:", err);
    return json({ ok: false, success: "false", error: "Could not deliver message. Please try again." }, 502);
  }

  return json({ ok: true, success: "true" });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/form") {
      return handleForm(request, env);
    }
    return env.ASSETS.fetch(request);
  },
};

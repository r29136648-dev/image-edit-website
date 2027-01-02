// agnes-proxy - Supabase Edge Function
// The Agnes key stays on the server and never goes to the user browser.
import { createClient } from "jsr:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
function json(body, status) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: { ...cors, "Content-Type": "application/json",
      "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
      "Vary": "Origin" },
  });
}
// ---- Quality + safety helpers (server-side, keys never leave here) ----
const cleanText = (v, max) => String(v == null ? "" : v)
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
  .trim().slice(0, max || 6000);
const isDataImage = (u, maxLen) => typeof u === "string" &&
  u.length <= (maxLen || 4500000) &&
  /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=\s]+$/.test(u);
const isSafeImageRef = (u, maxLen) => isDataImage(u, maxLen) ||
  (typeof u === "string" && u.length <= 2048 && /^https:\/\//.test(u));
// Best-effort per-user rate limit inside this isolate. It slows abuse
// and accidental double-taps; the balance check below is the hard limit.
const rateBuckets = new Map();
function rateLimited(uid, action) {
  const limits = { edit: 12, video_create: 8, video_prompt: 12,
    prompt: 12, chat: 60, test_cloudflare: 6 };
  const limit = limits[action];
  if (!limit) return false;
  const now = Date.now(), key = uid + ":" + action;
  const hits = (rateBuckets.get(key) || []).filter((t) => now - t < 60000);
  if (hits.length >= limit) { rateBuckets.set(key, hits); return true; }
  hits.push(now); rateBuckets.set(key, hits);
  if (rateBuckets.size > 5000) rateBuckets.clear();
  return false;
}
// Photorealism + identity lock. The user's own request stays first;
// this only adds clarity/realism and says what must NOT drift.
function enhancePhotoPrompt(userPrompt, quality) {
  const high = quality !== "standard";
  return cleanText(userPrompt, 6000) +
    " QUALITY AND IDENTITY LOCK: photorealistic real photograph" +
    (high ? ", high resolution, sharp fine detail, crisp focus on the eyes, " +
      "visible natural hair strands and realistic fabric texture" : ", clear and sharp") +
    ", natural skin with real pores and subtle texture, true-to-life skin tone, " +
    "balanced exposure, accurate colours, clean professional lighting, " +
    "correct anatomy, natural hands and fingers. Keep the same face, identity, " +
    "facial structure, hairstyle, skin tone and body shape as the input photo. " +
    "Keep the outfit, pose and background unless the request or reference " +
    "explicitly changes them, and then change only what was asked. " +
    "No blur, no low resolution, no cartoon, anime, CGI or illustration look, " +
    "no plastic or waxy skin, no over-smoothing or beauty-filter face, " +
    "no distorted hands, extra fingers or limbs, no duplicate person, " +
    "no warped text, logos or background objects.";
}
function enhanceVideoPrompt(userPrompt, quality) {
  const high = quality !== "standard";
  return cleanText(userPrompt, 6000) +
    " VIDEO QUALITY AND IDENTITY LOCK: photorealistic real video" +
    (high ? ", sharp clear detail in every frame, crisp eyes and hair, " +
      "realistic fabric and background texture" : ", clear and sharp") +
    ", natural skin texture and true skin tone, balanced exposure and " +
    "accurate colours. The same person, same face, same hairstyle and " +
    "same outfit stay consistent and unchanged in every single frame. " +
    "Smooth, stable, natural motion at a steady speed; stable camera " +
    "unless the reference movement clearly moves it; temporally " +
    "consistent background, lighting and shadows. No flicker, no " +
    "morphing, no face drift or face swap mid-video, no melting or " +
    "warping, no distorted hands or extra fingers, no duplicate " +
    "person, no cartoon, CGI, plastic skin, blur or warped text.";
}

async function handleRequest(req, override) {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  try {
    const declaredLen = Number(req.headers.get("content-length") || 0);
    if (declaredLen > 18 * 1024 * 1024)
      return json({ error: "payload_too_large" }, 413);
    const admin = createClient(
      Deno.env.get("SUPABASE_URL"),
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"),
    );
    const body = (override && override.body) ||
      await req.json().catch(() => ({}));
    if (!body || typeof body !== "object" || Array.isArray(body))
      return json({ error: "bad_request" }, 400);
    if (body.action === "chat_dispatch" && !override) {
      const secret = Deno.env.get("PUSH_CRON_SECRET") || "";
      if (!secret || req.headers.get("x-cron-secret") !== secret)
        return json({ error: "unauthorized" }, 401);
      const work = processChatQueue(req, admin);
      if (typeof EdgeRuntime !== "undefined" && EdgeRuntime.waitUntil) {
        EdgeRuntime.waitUntil(work);
        return json({ ok: true, queued: true });
      }
      return json({ ok: true, processed: await work });
    }
    let userData = null, uid = override && override.uid;
    if (!uid) {
      const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
      const got = await admin.auth.getUser(token);
      userData = got.data;
      if (got.error || !userData.user) return json({ error: "login_required" }, 401);
      uid = userData.user.id;
    }
    if (rateLimited(uid, String(body.action || "")))
      return json({ error: "rate_limited" }, 429);
    const isChat = body.action === "chat";
    // New Video actions: reading the reference motion (video_prompt) and
    // checking a running video (video_status) do not use the token balance.
    // Tokens: DB stores 10-token units as numeric(12,1). Chat=0.1, AI tool=0.2, Photo=1,
    // Video = 30 tokens (3 units). video_prompt/video_status are free.
    const isFreeAction = body.action === "video_prompt" ||
      body.action === "video_status" || body.action === "video_refund" ||
      body.action === "delete_account" ||
      body.action === "test_cloudflare";

    // maybeSingle: no error when the row is simply missing.
    let { data: p } = await admin.from("profiles")
      .select("*").eq("id", uid).maybeSingle();
    if (!p) {
      // Profile row missing (or the lookup hiccuped): create it here
      // (service role). upsert + ignoreDuplicates is safe even when the
      // profile already exists, so it can never fail on a duplicate.
      const meta = (userData && userData.user.user_metadata) || {};
      const { data: s0 } = await admin.from("settings")
        .select("free_edits_default").eq("id", 1).maybeSingle();
      await admin.from("profiles").upsert({
        id: uid,
        email: (userData && userData.user.email) || "",
        name: meta.name || meta.full_name || "",
        free_edits: s0 && s0.free_edits_default != null ? s0.free_edits_default : 5,
        free_expires_at: new Date(Date.now() + 30*24*60*60*1000).toISOString(),
      }, { onConflict: "id", ignoreDuplicates: true });
      const retry = await admin.from("profiles")
        .select("*").eq("id", uid).maybeSingle();
      p = retry.data;
    }
    if (body.action === "delete_account") {
      // Delete my account (Settings page). Service role deletes the
      // auth user; profiles / payments / edit_logs / video_tasks rows
      // cascade from it, and any leftovers are removed below. The
      // admin account cannot be deleted this way. This runs before
      // the balance and Agnes key checks, so it works even when the
      // key is not set or the balance is empty.
      if (p && p.role === "admin")
        return json({ error: "admin_cannot_delete" }, 403);
      const { error: delErr } = await admin.auth.admin.deleteUser(uid);
      if (delErr)
        return json({ error: "delete_failed" }, 500);
      try { await admin.from("edit_logs").delete().eq("user_id", uid); } catch (e) {}
      try { await admin.from("video_tasks").delete().eq("user_id", uid); } catch (e) {}
      try { await admin.from("payments").delete().eq("user_id", uid); } catch (e) {}
      try { await admin.from("profiles").delete().eq("id", uid); } catch (e) {}
      return json({ deleted: true });
    }
    // Chat only needs a valid login - it does not use the token balance,
    // so a missing / failed profile lookup must never block Chat.
    // (This was the "profile exists but profile_not_found" Chat bug.)
    if (!p && !isFreeAction) return json({ error: "profile_not_found" }, 404);
    if (p && !p.is_active) return json({ error: "deactivated" }, 403);
    const isAdminUser = !!(p && p.role === "admin");
    // Raw provider detail is admin-only; normal users get plain codes
    // that the website turns into friendly messages.
    const safeDetail = (d) => isAdminUser ? String(d || "").slice(0, 300) : "";
    // Chat 1 token / AI tool 2 tokens (0.1/0.2 units).
    // Photo needs 1 unit (10 tokens); video needs 3 units (30 tokens).
    const costUnits = (body.action === "video_create" ||
      body.action === "video_charge") ? 3
      : isChat ? (body.kind === "tool" ? 0.2 : 0.1) : 1;
    const _expired = p && p.paid_expires_at &&
      new Date(p.paid_expires_at).getTime() <= Date.now();
    const _freeExpired = p && p.free_expires_at &&
      new Date(p.free_expires_at).getTime() <= Date.now();
    const _freeLeft = _freeExpired ? 0 :
      Math.max(0, Number(p.free_edits) - Number(p.edits_used));
    const _paidLeft = _expired ? 0 : Math.max(0,
      Number(p.paid_edits) - Math.max(0, Number(p.edits_used) - Number(p.free_edits)));
    if (!isFreeAction && !isAdminUser && costUnits > _freeLeft + _paidLeft + 1e-9) {
      return json({ error: "no_balance" }, 403);
    }
    // Kaggle Video edit charge/refund: 30 tokens (3 units), guarded by a
    // one-time charge row so a refund can never be claimed twice.
    if (body.action === "video_charge" || body.action === "video_refund") {
      const chargeId = String(body.charge_id || "").trim();
      if (!/^[A-Za-z0-9-]{8,80}$/.test(chargeId))
        return json({ error: "bad_charge_id" }, 400);
      if (isAdminUser) return json({ ok: true, charged: false, tokens: 0 });
      if (body.action === "video_charge") {
        const { error: insErr } = await admin.from("video_tasks").insert({
          id: chargeId, user_id: uid, status: "charged", credited: true,
        });
        if (insErr) return json({ error: "try_again" }, 409);
        const { data: upd } = await admin.from("profiles")
          .update({ edits_used: p.edits_used + 3 })
          .eq("id", uid).eq("edits_used", p.edits_used).select("id");
        if (!upd || !upd.length) {
          await admin.from("video_tasks").delete()
            .eq("id", chargeId).eq("user_id", uid);
          return json({ error: "try_again" }, 409);
        }
        await admin.from("edit_logs").insert({ user_id: uid });
        return json({ ok: true, charged: true, tokens: 30 });
      }
      const { data: rows } = await admin.from("video_tasks")
        .update({ status: "refunded", updated_at: new Date().toISOString() })
        .eq("id", chargeId).eq("user_id", uid)
        .eq("status", "charged").eq("credited", true)
        .select("id");
      if (!rows || !rows.length) return json({ ok: true, refunded: false });
      const { data: cur } = await admin.from("profiles")
        .select("edits_used").eq("id", uid).single();
      if (cur) await admin.from("profiles")
        .update({ edits_used: Math.max(0, cur.edits_used - 3) }).eq("id", uid);
      await admin.from("video_tasks").update({ credited: false })
        .eq("id", chargeId).eq("user_id", uid);
      return json({ ok: true, refunded: true, tokens: 30 });
    }
    // Photo provider switch (Admin Settings). If the Cloudflare SQL
    // has not been run yet, fall back to the Agnes key only so the
    // existing Photo / Video / Chat keep working unchanged.
    let settings = null;
    const fullSettings = await admin.from("settings")
      .select("agnes_key, photo_provider, cloudflare_account_id, cloudflare_api_token")
      .eq("id", 1).maybeSingle();
    if (fullSettings.data) settings = fullSettings.data;
    else {
      const basic = await admin.from("settings")
        .select("agnes_key").eq("id", 1).maybeSingle();
      settings = basic.data;
    }
    const key = settings && settings.agnes_key;
    const photoProvider = ["agnes", "cloudflare", "auto"]
      .includes(settings && settings.photo_provider)
      ? settings.photo_provider : "auto";
    const cfAccount = String((settings && settings.cloudflare_account_id) || "").trim();
    const cfToken = String((settings && settings.cloudflare_api_token) || "").trim();
    const cfReady = !!(cfAccount && cfToken);
    // Cloudflare-only Photo edits do not need the Agnes key.
    // Chat / Video / prompt always stay on Agnes.
    if (!key && !(body.action === "edit" && photoProvider === "cloudflare") &&
        body.action !== "test_cloudflare")
      return json({ error: "key_not_set" }, 400);

    // Cloudflare Workers AI photo edit: FLUX.2 klein 4B takes the
    // uploaded photo(s) as reference images (multipart, each input
    // under 512x512 - the website sends small copies for this).
    // Real reference-based edit; the token stays on the server.
    const tryCloudflare = async (promptText, account, token) => {
      const acct = String(account || cfAccount).trim();
      const tok = String(token || cfToken).trim();
      if (!acct || !tok)
        return { ok: false, status: 400, detail: "cloudflare_not_set" };
      if (!/^[a-f0-9]{32}$/i.test(acct) || tok.length < 20 || tok.length > 512)
        return { ok: false, status: 400, detail: "cloudflare_not_set" };
      const form = new FormData();
      form.append("prompt", String(promptText || "").slice(0, 4000));
      const ratio = String(body.ratio || "1:1");
      form.append("width", ratio === "4:3" ? "1024" : ratio === "3:4" ? "768" : "1024");
      form.append("height", ratio === "4:3" ? "768" : ratio === "3:4" ? "1024" : "1024");
      const imgs = (Array.isArray(body.images_small) && body.images_small.length
        ? body.images_small : (body.images || [])).slice(0, 4);
      let added = 0;
      for (const u of imgs) {
        if (!isDataImage(u, 1200000)) continue;
        const m = u.match(/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i);
        if (!m) continue;
        const bin = atob(m[2]);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        form.append("input_image_" + added,
          new Blob([bytes], { type: m[1] }), "photo" + added + ".jpg");
        added++;
      }
      const r = await fetch("https://api.cloudflare.com/client/v4/accounts/" +
        encodeURIComponent(acct) +
        "/ai/run/@cf/black-forest-labs/flux-2-klein-4b", {
        method: "POST",
        headers: { "Authorization": "Bearer " + tok },
        body: form,
      });
      const ctype = r.headers.get("content-type") || "";
      if (r.ok && ctype.indexOf("image/") === 0) {
        const buf = new Uint8Array(await r.arrayBuffer());
        let b64 = "";
        for (let i = 0; i < buf.length; i += 32768)
          b64 += btoa(String.fromCharCode.apply(null, buf.subarray(i, i + 32768)));
        return { ok: true, url: "data:" + ctype.split(";")[0] + ";base64," + b64,
          status: r.status, detail: "" };
      }
      const d = await r.json().catch(() => null);
      const img = d && ((d.result && d.result.image) || d.image || null);
      if (r.ok && img)
        return { ok: true,
          url: String(img).indexOf("data:") === 0 ? img
            : "data:image/png;base64," + img,
          status: r.status, detail: "" };
      const errs = d && Array.isArray(d.errors)
        ? d.errors.map((e) => e && e.message).filter(Boolean).join("; ") : "";
      return { ok: false, status: r.status,
        detail: String(errs || (d && d.message) || "").slice(0, 300) };
    };

    if (body.action === "test_cloudflare") {
      if (!isAdminUser) return json({ error: "not_admin" }, 403);
      // Typed-but-unsaved values win, so Test works before Save.
      // One tiny test image proves account + token + permission.
      const out = await tryCloudflare("a small blue circle on a white background",
        body.account_id, body.api_token);
      if (!out.ok)
        return json({ error: "cloudflare_" + out.status, detail: safeDetail(out.detail) }, 502);
      return json({ ok: true, provider: "cloudflare",
        model: "@cf/black-forest-labs/flux-2-klein-4b" });
    }

    if (body.action === "chat") {
      const history = Array.isArray(body.messages) ? body.messages.slice(-20) : [];
      const messages = [{ role: "system",
        content: "You are Vizluna Chat. Give the direct answer first in 1-2 short sentences; " +
          "no filler openings. Unless the user or active tool explicitly asks for another length or format, " +
          "keep normal answers concise (about 80-180 words; simple questions 1-3 lines). " +
          "Use short paragraphs, clean Markdown headings only when useful, bold labels, at most 5 bullets/steps, " +
          "Markdown tables for comparisons, and fenced code blocks with language names. " +
          "Never produce a long wall of text, repeat the question, or add a generic conclusion. " +
          "For explain, how-it-works, process, cycle or system questions where a visual helps, include exactly one fenced block labelled vizluna-diagram after the direct answer and before bullets, containing only JSON such as {\"title\":\"Photosynthesis\",\"columns\":[{\"label\":\"Inputs\",\"items\":[\"Sunlight\",\"Carbon dioxide\",\"Water\"]},{\"label\":\"Process\",\"items\":[\"Chlorophyll captures light\"]},{\"label\":\"Outputs\",\"items\":[\"Glucose\",\"Oxygen\"]}]} or {\"title\":\"Water cycle\",\"items\":[\"Evaporation\",\"Condensation\",\"Precipitation\",\"Collection\"]}. Maximum 4 columns and 5 items; labels under 4 words; diagram excluded from word limit; no diagram for simple facts, comparisons, code, maths or translation. " +
          "Match the user's language; Roman Telugu gets simple Roman Telugu. " +
          "Never assume a normal photo request (outfit, dress, saree, background, style or object change) is explicit; only refuse truly nude or sexually explicit requests. " +
          "The user may attach photos, text/code files and ZIP contents - read them carefully and answer about them." }];
      for (const m of history) {
        if (!m || (m.role !== "user" && m.role !== "assistant")) continue;
        let text = String(m.content || "").slice(0, 60000).trim();
        const imgs = (m.role === "user" && Array.isArray(m.images))
          ? m.images.filter((u) => typeof u === "string" &&
              u.indexOf("data:image/") === 0 && u.length < 3000000).slice(0, 4)
          : [];
        if (!text && imgs.length) text = "Please look at the attached photo(s).";
        if (!text) continue;
        if (imgs.length) {
          const parts = [{ type: "text", text }];
          for (const u of imgs)
            parts.push({ type: "image_url", image_url: { url: u } });
          messages.push({ role: m.role, content: parts });
        } else {
          messages.push({ role: m.role, content: text });
        }
      }
      if (messages.length < 2) return json({ error: "empty_message" }, 400);
      let chargedUnits = 0;
      if (!isAdminUser) {
        chargedUnits = body.kind === "tool" ? 0.2 : 0.1;
        const { data: upd } = await admin.from("profiles")
          .update({ edits_used: Math.round((Number(p.edits_used) + chargedUnits) * 10) / 10 })
          .eq("id", uid).eq("edits_used", p.edits_used).select("id");
        if (!upd || !upd.length) return json({ error: "try_again" }, 409);
      }
      const refundChat = async () => {
        if (!chargedUnits) return;
        const { data: cur } = await admin.from("profiles")
          .select("edits_used").eq("id", uid).single();
        if (cur) await admin.from("profiles").update({
          edits_used: Math.max(0, Math.round((Number(cur.edits_used) - chargedUnits) * 10) / 10)
        }).eq("id", uid);
        chargedUnits = 0;
      };
      // Primary model with a hard 45s cap so the function always
      // answers with JSON instead of hanging until the connection is
      // dropped ("Failed to fetch" in the browser). On timeout /
      // unreachable / 429 / 5xx, one fallback try on the lighter model.
      const callAgnes = async (model, maxTokens) => {
        const r = await fetch("https://apihub.agnes-ai.com/v1/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Authorization": "Bearer " + key },
          body: JSON.stringify({ model, messages, temperature: 0.4, max_tokens: maxTokens }),
          signal: AbortSignal.timeout(45000),
        });
        const d = await r.json().catch(() => null);
        return { r, d };
      };
      let res, data;
      try {
        ({ r: res, d: data } = await callAgnes("agnes-3.0-flash",
          body.kind === "tool" ? 1400 : 800));
        if (!res.ok && (res.status === 429 || res.status >= 500))
          ({ r: res, d: data } = await callAgnes("agnes-2.0-flash", 600));
      } catch (e) {
        try {
          ({ r: res, d: data } = await callAgnes("agnes-2.0-flash", 600));
        } catch (e2) {
          await refundChat(); return json({ error: "agnes_unreachable" }, 502);
        }
      }
      if (!res.ok) { await refundChat(); return json({ error: "agnes_" + res.status,
        detail: safeDetail((data && (data.error && (data.error.message || data.error) ||
          data.message)) || "") }, 502); }
      const text = data && data.choices && data.choices[0] &&
        data.choices[0].message && data.choices[0].message.content;
      if (!text) { await refundChat(); return json({ error: "no_reply" }, 502); }
      return json({ text: String(text).trim(),
        tokens_charged: isAdminUser ? 0 : (body.kind === "tool" ? 2 : 1) });
    }

    if (body.action === "prompt") {
      if (!isSafeImageRef(body.image, 4500000))
        return json({ error: "invalid_image" }, 400);
      const res = await fetch("https://apihub.agnes-ai.com/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + key },
        body: JSON.stringify({
          model: "agnes-3.0-flash",
          messages: [{ role: "user", content: [
            { type: "text", text: cleanText(body.instruction, 4000) +
              " Include photorealistic, sharp, natural-skin detail and " +
              "state that the input person's face, skin and hairstyle " +
              "stay unchanged." },
            { type: "image_url", image_url: { url: String(body.image || "") } },
          ] }],
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) return json({ error: "agnes_" + res.status,
        detail: safeDetail((data && (data.error && (data.error.message || data.error) ||
          data.message)) || "") }, 502);
      const text = data && data.choices && data.choices[0] &&
        data.choices[0].message && data.choices[0].message.content;
      if (!text) return json({ error: "no_prompt" }, 502);
      return json({ text: String(text).trim() });
    }

    if (body.action === "edit") {
      const rawPrompt = cleanText(body.prompt, 6000);
      const editImages = Array.isArray(body.images) ? body.images.slice(0, 3) : [];
      const smallImages = Array.isArray(body.images_small)
        ? body.images_small.slice(0, 3) : [];
      if (!rawPrompt) return json({ error: "no_prompt" }, 400);
      if (editImages.some((u) => !isSafeImageRef(u, 4500000)) ||
          smallImages.some((u) => !isDataImage(u, 1200000)))
        return json({ error: "invalid_image" }, 400);
      const quality = body.quality === "standard" ? "standard" : "high";
      // Text-to-image (chat) must NOT get the photo identity lock:
      // with a blank-canvas input it invents a person portrait and
      // ignores the requested subject (e.g. a car).
      const editPrompt = (editImages.length && body.text_to_image !== true)
        ? enhancePhotoPrompt(rawPrompt, quality)
        : rawPrompt + " High quality, detailed, clean composition, no watermark, no distorted text.";
      const ratio = ["1:1", "4:3", "3:4", "16:9", "9:16"].includes(body.ratio)
        ? body.ratio : "1:1";
      body.ratio = ratio; // Cloudflare sizing reads the validated ratio
      // Increment the count first (admin unlimited), roll back on failure
      if (!isAdminUser) {
        const { data: upd } = await admin.from("profiles")
          .update({ edits_used: p.edits_used + 1 })
          .eq("id", uid).eq("edits_used", p.edits_used).select("id");
        if (!upd || !upd.length) return json({ error: "try_again" }, 409);
      }
      const refund = async () => {
        if (isAdminUser) return;
        const { data: cur } = await admin.from("profiles")
          .select("edits_used").eq("id", uid).single();
        if (cur) await admin.from("profiles")
          .update({ edits_used: Math.max(0, cur.edits_used - 1) }).eq("id", uid);
      };
      const tryEditOnce = async (promptText, size) => {
        const r = await fetch("https://apihub.agnes-ai.com/v1/images/generations", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Authorization": "Bearer " + key },
          body: JSON.stringify({
            model: "agnes-image-2.1-flash",
            prompt: promptText,
            size,
            ratio,
            extra_body: editImages.length
              ? { image: editImages, response_format: "url" }
              : { response_format: "url" },
          }),
        });
        const d = await r.json().catch(() => null);
        const it = d && d.data && d.data[0];
        const u = r.ok && it && (it.url ||
          (it.b64_json ? "data:image/png;base64," + it.b64_json : null));
        const detail = String((d && (d.error && (d.error.message || d.error) ||
          d.message)) || "").slice(0, 300);
        return { ok: !!u, url: u || null, status: r.status, detail };
      };
      // High detail asks Agnes for 2K. If this account/model rejects
      // that size, fall back once to the proven 1K instead of failing.
      const tryEdit = async (promptText) => {
        if (quality !== "high") return tryEditOnce(promptText, "1K");
        const out = await tryEditOnce(promptText, "2K");
        if (!out.ok && (out.status === 400 || out.status === 422) &&
            /size|resolution|dimension|2k|unsupported/i.test(out.detail || ""))
          return tryEditOnce(promptText, "1K");
        return out;
      };
      // Provider switch: the saved Admin setting decides. In Auto,
      // the website may ask for one side at a time (force_provider)
      // so the user sees "Trying backup" - honoured only in Auto.
      const forced = ["agnes", "cloudflare"].includes(body.force_provider)
        ? body.force_provider : null;
      const useProvider = photoProvider === "auto" && forced
        ? forced : photoProvider;
      let out, retried = false, usedProvider = useProvider;
      if (useProvider === "cloudflare") {
        out = await tryCloudflare(editPrompt);
      } else {
      out = await tryEdit(editPrompt);
      // Agnes safety runs on the Agnes server and cannot be removed here.
      // If it blocks the edit, Safe retry re-asks once with tasteful,
      // fully-clothed fashion wording so a result still comes.
      if (!out.ok && body.safe_retry &&
          (out.status === 400 || out.status === 403 || out.status === 422)) {
        retried = true;
        out = await tryEdit(editPrompt +
          " Tasteful, fully-clothed, elegant fashion editorial photo, " +
          "modest outfit with full coverage, same pose, outfit colors, " +
          "background and lighting. Family-friendly, no nudity, no revealing clothing.");
      }
      // Auto (single request, no force): Agnes failed -> Cloudflare.
      if (!out.ok && photoProvider === "auto" && !forced && cfReady) {
        const cfOut = await tryCloudflare(editPrompt);
        if (cfOut.ok) { out = cfOut; usedProvider = "cloudflare"; }
      }
      }
      if (!out.ok) {
        await refund();
        if (usedProvider === "cloudflare")
          return json({ error: "cloudflare_" + out.status,
            detail: safeDetail(out.detail) }, 502);
        const blocked = out.status === 400 || out.status === 403 || out.status === 422;
        return json({ error: blocked ? "agnes_blocked" : "agnes_" + out.status,
          detail: safeDetail(out.detail) }, 502);
      }
      await admin.from("edit_logs").insert({ user_id: uid });
      return json({ url: out.url, retried, provider: usedProvider });
    }


    if (body.action === "video_prompt") {
      // Frames (in time order) taken from the user's reference video in
      // the browser. Write one image-to-video prompt describing the motion.
      const frames = (Array.isArray(body.frames) ? body.frames : [])
        .filter((u) => isDataImage(u, 3000000)).slice(0, 8);
      if (!frames.length) return json({ error: "no_frames" }, 400);
      const refSeconds = Math.min(30, Math.max(0, Number(body.duration) || 0));
      const instruction =
        "These images are frames from ONE reference video, in time order " +
        "(first frame = start, last frame = end)" +
        (refSeconds ? ", covering about " + Math.round(refSeconds) +
          " seconds of motion" : "") +
        ". Write ONE detailed image-to-video prompt so an AI video model " +
        "recreates this same motion with a DIFFERENT person taken from a " +
        "separate input photo. IMPORTANT RULE: from the input photo take " +
        "ONLY the person's original face, original skin (skin tone and " +
        "natural skin texture) and original hairstyle - nothing else from " +
        "that photo. Everything else comes from this reference video: " +
        "outfit, body pose and movement, background, location, lighting " +
        "and camera. Describe in order: the subject's body movement and " +
        "pose changes from start to end (dance steps, hand gestures, head " +
        "turns, walking, expressions) with the timing spread across the " +
        "full video length, the camera movement and framing, the " +
        "background and location, lighting, outfit style and colors in " +
        "tasteful fully-clothed fashion terms, mood and video style. " +
        "Do NOT describe the reference person's face, hairstyle, skin tone " +
        "or identity. Say clearly, at the start and again at the end, " +
        "that the face, skin and hairstyle from the uploaded input photo " +
        "are swapped into the video, replacing the reference person's " +
        "face and hairstyle completely, and ONLY the original face, " +
        "skin and hairstyle come from the " +
        "input photo, unchanged and consistent in every frame, with no " +
        "flicker, morphing, face drift, melting, distorted hands or " +
        "warped background, stable camera unless the reference clearly " +
        "moves it, sharp photorealistic detail and natural skin, and the " +
        "outfit, pose, motion and background come from the reference " +
        "video. Smooth natural motion, photorealistic. " +
        "Reply with only the prompt text, no explanation.";
      const parts = [{ type: "text", text: instruction }];
      for (const u of frames)
        parts.push({ type: "image_url", image_url: { url: u } });
      const res = await fetch("https://apihub.agnes-ai.com/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + key },
        body: JSON.stringify({ model: "agnes-3.0-flash",
          messages: [{ role: "user", content: parts }] }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) return json({ error: "agnes_" + res.status,
        detail: safeDetail((data && (data.error && (data.error.message || data.error) ||
          data.message)) || "") }, 502);
      const text = data && data.choices && data.choices[0] &&
        data.choices[0].message && data.choices[0].message.content;
      if (!text) return json({ error: "no_prompt" }, 502);
      return json({ text: String(text).trim() });
    }

    if (body.action === "video_create") {
      // Image-to-video (agnes-video-2.5-flash, async): 1 video = 30 tokens (3 units).
      // agnes-video-v2.0 was retired by Agnes (2026-09-25) and now always
      // returns "temporarily unavailable", so 2.5 Flash reference mode is
      // used: mode + images[] + seconds ("4"-"12") + size "720P" +
      // aspect_ratio. Old num_frames/width/height fields from an older
      // website copy are still accepted and converted.
      const image = String(body.image || "");
      if (!isSafeImageRef(image, 4500000))
        return json({ error: "invalid_image" }, 400);
      let promptText = cleanText(body.prompt, 6000);
      if (!promptText) return json({ error: "no_prompt" }, 400);
      promptText = enhanceVideoPrompt(promptText,
        body.quality === "standard" ? "standard" : "high");
      if (promptText.indexOf("<Picture 1>") === -1)
        promptText = "Use the person in <Picture 1> as the subject. " +
          promptText;
      let seconds = Math.round(Number(body.seconds) || 0);
      if (!seconds && Number(body.num_frames) && Number(body.frame_rate))
        seconds = Math.round(Number(body.num_frames) / Number(body.frame_rate));
      seconds = Math.min(12, Math.max(4, seconds || 5));
      let aspect = String(body.aspect_ratio || "");
      if (!["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"].includes(aspect)) {
        const w = Number(body.width) || 0, h = Number(body.height) || 0;
        aspect = h > w * 1.15 ? "9:16" : w > h * 1.15 ? "16:9" : "1:1";
      }
      if (!isAdminUser) {
        const { data: upd } = await admin.from("profiles")
          .update({ edits_used: p.edits_used + 3 })
          .eq("id", uid).eq("edits_used", p.edits_used).select("id");
        if (!upd || !upd.length) return json({ error: "try_again" }, 409);
      }
      const refundVideo = async () => {
        if (isAdminUser) return;
        const { data: cur } = await admin.from("profiles")
          .select("edits_used").eq("id", uid).single();
        if (cur) await admin.from("profiles")
          .update({ edits_used: Math.max(0, cur.edits_used - 3) }).eq("id", uid);
      };
      // ONE creation attempt only. The free video queue is often full
      // (503 video_queue_full) and allows about 1 request/minute, so
      // the website retries busy responses itself every 30-60 seconds
      // for up to 10 minutes. Retrying here too would multiply the
      // attempts and hit the rate limit. A busy rejection refunds the
      // tokens below, so only a successfully created video uses 30 tokens.
      const r = await fetch("https://apihub.agnes-ai.com/v1/videos", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + key },
        body: JSON.stringify({
          model: "agnes-video-2.5-flash",
          prompt: promptText,
          mode: "reference",
          images: [image],
          seconds: String(seconds),
          size: "720P",
          aspect_ratio: aspect,
          n: 1,
        }),
      });
      const d = await r.json().catch(() => null);
      const videoId = d && (d.video_id || d.id || d.task_id);
      if (!r.ok || !videoId) {
        await refundVideo();
        const blocked = r.status === 400 || r.status === 403 || r.status === 422;
        const code = d && (d.code || (d.error && d.error.code) || "");
        const text = d && (d.detail ||
          (d.error && (d.error.message || d.error)) || d.message) || "";
        return json({ error: blocked ? "agnes_blocked" : "agnes_" + r.status,
          detail: safeDetail((code ? code + " " : "") + text) }, 502);
      }
      // Track the task (if the video_tasks table exists) so a video that
      // later fails refunds its 30 tokens automatically. Missing table is OK.
      try {
        await admin.from("video_tasks").insert({
          id: String(videoId), user_id: uid, status: "queued",
          credited: !isAdminUser,
        });
      } catch (e) { /* table not created yet - video still works */ }
      await admin.from("edit_logs").insert({ user_id: uid });
      return json({ video_id: String(videoId),
        task_id: d.task_id ? String(d.task_id) : null,
        status: String(d.status || "queued") });
    }

    if (body.action === "video_status") {
      const videoId = String(body.video_id || "").trim();
      const taskId = String(body.task_id || "").trim();
      if (!videoId && !taskId) return json({ error: "no_video_id" }, 400);
      const auth = { "Authorization": "Bearer " + key };
      let d = null;
      if (videoId) {
        const r = await fetch("https://apihub.agnes-ai.com/agnesapi?video_id=" +
          encodeURIComponent(videoId) + "&model_name=agnes-video-2.5-flash",
          { headers: auth });
        d = await r.json().catch(() => null);
        if (!r.ok || !d || (!d.status && !d.video_url)) d = null;
      }
      if (!d) {
        const id = taskId || videoId;
        const r = await fetch("https://apihub.agnes-ai.com/v1/videos/" +
          encodeURIComponent(id), { headers: auth });
        d = await r.json().catch(() => null);
        if (!r.ok || !d) {
          const code = d && (d.code || (d.error && d.error.code) || "");
          const text = d && (d.detail ||
            (d.error && (d.error.message || d.error)) || d.message) || "";
          return json({ error: "agnes_" + r.status,
            detail: safeDetail((code ? code + " " : "") + text) }, 502);
        }
      }
      const url = d.video_url || d.url ||
        (typeof d.remixed_from_video_id === "string" &&
         d.remixed_from_video_id.indexOf("http") === 0
          ? d.remixed_from_video_id : null) ||
        (d.data && d.data[0] && (d.data[0].video_url || d.data[0].url)) || null;
      let status = String(d.status || (url ? "completed" : "in_progress"))
        .toLowerCase();
      if (url) status = "completed";
      if (status === "succeeded" || status === "success") status = "completed";
      const progress = Number(d.progress);
      // Refund the 30 tokens once if the video failed (guarded by the
      // video_tasks row transition, so repeated polls cannot refund twice).
      let refunded = false;
      if (status === "failed" || status === "completed") {
        try {
          const ids = [videoId, taskId].filter(Boolean);
          const { data: rows } = await admin.from("video_tasks")
            .update({ status, updated_at: new Date().toISOString() })
            .in("id", ids).eq("user_id", uid).neq("status", status)
            .select("id, credited");
          if (status === "failed" && rows && rows.length &&
              rows[0].credited && !isAdminUser && p) {
            const { data: cur } = await admin.from("profiles")
              .select("edits_used").eq("id", uid).single();
            if (cur) {
              await admin.from("profiles")
                .update({ edits_used: Math.max(0, cur.edits_used - 3) })
                .eq("id", uid);
              await admin.from("video_tasks")
                .update({ credited: false }).in("id", ids).eq("user_id", uid);
              refunded = true;
            }
          }
        } catch (e) { /* table not created yet */ }
      }
      return json({ status, url,
        progress: isNaN(progress) ? null : progress, refunded,
        detail: safeDetail(d.detail ||
          (d.error && (d.error.message || d.error)) ||
          d.message || "") });
    }

    return json({ error: "bad_action" }, 400);
  } catch (e) {
    return json({ error: "server_error" }, 500);
  }
}

async function processChatQueue(req, admin) {
  let processed = 0;
  for (let n = 0; n < 3; n++) {
    const stale = new Date(Date.now() - 180000).toISOString();
    const { data: rows } = await admin.from("chat_requests")
      .select("id,user_id,kind,payload,created_at,status,updated_at")
      .or("status.eq.pending,and(status.eq.processing,updated_at.lt." + stale + ")")
      .order("created_at", { ascending: true }).limit(1);
    const row = rows && rows[0];
    if (!row) break;
    const { data: claimed } = await admin.from("chat_requests")
      .update({ status: "processing", updated_at: new Date().toISOString() })
      .eq("id", row.id).eq("status", row.status)
      .eq("updated_at", row.updated_at).select("id");
    if (!claimed || !claimed.length) continue;
    processed++;
    if (Date.now() - new Date(row.created_at).getTime() > 10 * 60 * 1000) {
      await admin.from("chat_requests").update({
        status: "error", error: "request_timeout",
        updated_at: new Date().toISOString(),
      }).eq("id", row.id);
      continue;
    }
    const payload = (row.payload && typeof row.payload === "object")
      ? row.payload : {};
    /* Chat image generation also rides this queue: the browser POST to
       /functions/v1/* drops with "Failed to fetch" on some networks,
       while REST works. Only chat_image edits may queue this way. */
    const qBody = (["edit", "prompt", "video_create"].includes(payload.queue_action) &&
        payload.body && payload.body.action === payload.queue_action)
      ? payload.body
      : { action: "chat", kind: row.kind === "tool" ? "tool" : "chat",
          messages: Array.isArray(payload.messages) ? payload.messages : [] };
    let out = null, errCode = "";
    /* Heartbeat so a long image generation is never reclaimed as
       stale (which would generate and charge twice). */
    const heartbeat = setInterval(() => {
      admin.from("chat_requests")
        .update({ updated_at: new Date().toISOString() })
        .eq("id", row.id).eq("status", "processing")
        .then(() => {}, () => {});
    }, 60000);
    try {
      const resp = await handleRequest(req, { uid: row.user_id, body: qBody });
      out = await resp.json().catch(() => null);
      if (!resp.ok || !out || out.error)
        errCode = String((out && out.error) || "server_error").slice(0, 80);
    } catch (e) { errCode = "server_error"; }
    clearInterval(heartbeat);
    await admin.from("chat_requests").update(errCode
      ? { status: "error", error: errCode,
          updated_at: new Date().toISOString() }
      : { status: "done", result: out, error: "",
          updated_at: new Date().toISOString() })
      .eq("id", row.id);
  }
  return processed;
}
Deno.serve((req) => handleRequest(req));

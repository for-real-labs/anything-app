import express from "express";
import { startCreditConfirmationWorker } from "./credit-email.mjs";
import { createClient } from "@supabase/supabase-js";
import { generateApp, allowedUser, MIN_PAID_CREDITS, PAID_CREDIT_LIMIT } from "./generator.mjs";
import { createReviewStoreVerifier, purchaseDetails } from "./store.mjs";
import { generateLegacyApp } from "./legacy-generator.mjs";
const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, OPENAI_API_KEY } =
  process.env;
const legacyKey = process.env.KEEP_LEGACY_GENERATION === "true" ? process.env.ANTHROPIC_API_KEY : null;
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !OPENAI_API_KEY)
  throw new Error("Missing backend configuration");
const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const store = process.env.APP_STORE_PURCHASES === "true"
  ? createReviewStoreVerifier({
    sandboxOnly: process.env.APP_STORE_SANDBOX === "true",
    acceptReviewSandbox: process.env.APP_STORE_REVIEW_SANDBOX === "true",
  })
  : null;
const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "64kb" }));
app.get("/health", (_req, res) => res.json({ ok: true }));
app.get("/.well-known/apple-app-site-association", (_req, res) =>
  res.json({
    applinks: {
      details: [
        {
          appIDs: ["F3M935826C.com.forreallabs.anythingapp"],
          components: [{ "/": "/apps/*" }],
        },
      ],
    },
  })
);
app.get("/apps/:id", (req, res) =>
  res
    .type("html")
    .send(
      '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Anything App</title><body style="font:20px system-ui;padding:40px;background:#F7F8FC"><h1>Your private app.</h1><p>Open Anything App and sign in to the account that owns this app. You’ll find it in your library.</p><a href="https://for-real-labs.github.io/anything-app/">About Anything App</a></body>'
    )
);
app.post("/apple/notifications", async (req, res) => {
  if (!store) return res.sendStatus(404);
  let details;
  let isRefund;
  let eventAt;
  try {
    const notification = await store.verifyAndDecodeNotification(req.body.signedPayload);
    if (!["REFUND", "REFUND_REVERSED"].includes(notification.notificationType))
      return res.sendStatus(204);
    const transaction = await store.verifyAndDecodeTransaction(notification.data.signedTransactionInfo);
    details = purchaseDetails(transaction);
    isRefund = notification.notificationType === "REFUND";
    eventAt = notification.signedDate;
    if (!Number.isSafeInteger(eventAt) || eventAt <= 0) return res.sendStatus(400);
  } catch {
    return res.sendStatus(400);
  }
  const { error } = await db.rpc("apply_app_credit_purchase", {
    ...details, is_refund: isRefund, event_at: eventAt,
  });
  res.sendStatus(error ? 503 : 204);
});
app.use(async (req, res, next) => {
  try {
    const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    if (!token)
      return res.status(401).json({ error: "Sign in to create apps." });
    const { data, error } = await db.auth.getUser(token);
    if (error || !allowedUser(data.user, process.env.APPLE_ONLY !== "false"))
      return res
        .status(401)
        .json({ error: "Sign in with Apple to create apps." });
    req.user = data.user;
    next();
  } catch {
    res.status(503).json({ error: "Sign-in is temporarily unavailable." });
  }
});
const check = ({ data, error }) => {
  if (error) throw error;
  return data;
};
const uuid = (s) =>
  typeof s === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    s
  );
app.get("/me", async (req, res) => {
  const account = check(
    await db.rpc("ensure_app_account", { uid: req.user.id })
  );
  const stale = check(
    await db
      .from("app_jobs")
      .select("id")
      .eq("user_id", req.user.id)
      .eq("status", "pending")
      .lt("created_at", new Date(Date.now() - 600000).toISOString())
  );
  for (const job of stale)
    check(
      await db.rpc("fail_app_job", {
        jid: job.id,
        reason: "Generation interrupted. Any reserved credits were returned.",
      })
    );
  const current = stale.length
    ? check(await db.rpc("ensure_app_account", { uid: req.user.id }))
    : account;
  res.json({ ...current, ai_provider: "openai", store_enabled: !!store, paid_credit_limit: PAID_CREDIT_LIMIT, min_paid_credits: MIN_PAID_CREDITS });
});
app.get("/credits/activity", async (req, res) => {
  const uid = req.user.id;
  const [purchases, jobs] = await Promise.all([
    db.from("app_credit_purchases").select("credits,refunded,created_at")
      .eq("user_id", uid).order("created_at", { ascending: false }).limit(12),
    db.from("app_jobs").select("spent_paid_credits,created_at")
      .eq("user_id", uid).gt("spent_paid_credits", 0)
      .order("created_at", { ascending: false }).limit(12),
  ]);
  if (purchases.error || jobs.error) return res.status(503).json({ error: "Couldn’t load credit activity." });
  const entries = [
    ...purchases.data.map((row) => ({
      kind: row.refunded ? "refund" : "purchase",
      label: row.refunded ? "Pack refunded" : "Credit pack",
      credits: row.refunded ? -row.credits : row.credits, date: row.created_at,
    })),
    ...jobs.data.map((row) => ({
      kind: "usage", label: "App generation", credits: -row.spent_paid_credits,
      date: row.created_at,
    })),
  ].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 12);
  res.json(entries.map((row, index) => ({ ...row, id: row.date + ":" + index })));
});
app.post("/credits/redeem", async (req, res) => {
  if (!store) return res.sendStatus(404);
  const account = check(await db.rpc("ensure_app_account", { uid: req.user.id }));
  if (!account.adult_declared_at)
    return res.status(403).json({ error: "Confirm you are 18 or older to use credits." });
  let details;
  try {
    const transaction = await store.verifyAndDecodeTransaction(req.body.transaction);
    details = purchaseDetails(transaction);
    if (transaction.revocationDate || details.uid !== req.user.id)
      return res.status(409).json({ error: "This purchase cannot be applied to this account." });
  } catch {
    return res.status(400).json({ error: "Apple could not verify this purchase. Try syncing again." });
  }
  const grant = details.store_environment === "Sandbox"
    ? "apply_sandbox_app_credit_purchase" : "apply_app_credit_purchase";
  const { error } = await db.rpc(grant, { ...details, is_refund: false });
  if (error?.code === "P0001") return res.status(409).json({ error: error.message });
  if (error) throw error;
  res.json({ ok: true });
});
app.post("/account/age", async (req, res) => {
  if (req.body.adult !== true)
    return res
      .status(400)
      .json({ error: "You must be 18 or older to create apps." });
  check(await db.rpc("ensure_app_account", { uid: req.user.id }));
  check(
    await db
      .from("app_accounts")
      .update({ adult_declared_at: new Date().toISOString() })
      .eq("user_id", req.user.id)
  );
  res.json({ ok: true });
});
app.post("/reports", async (req, res) => {
  const { appId, reason } = req.body;
  if (
    !uuid(appId) ||
    typeof reason !== "string" ||
    !reason.trim() ||
    reason.length > 2000
  )
    return res.status(400).json({ error: "Invalid report." });
  const own = check(
    await db
      .from("created_apps")
      .select("id")
      .eq("id", appId)
      .eq("user_id", req.user.id)
      .maybeSingle()
  );
  if (!own) return res.status(404).json({ error: "App not found." });
  const recent = check(
    await db
      .from("app_reports")
      .select("id")
      .eq("user_id", req.user.id)
      .gte("created_at", new Date(Date.now() - 86400000).toISOString())
  );
  if (recent.length >= 10)
    return res
      .status(429)
      .json({ error: "Report limit reached. Please contact support." });
  check(
    await db
      .from("app_reports")
      .insert({ user_id: req.user.id, app_id: appId, reason: reason.trim() })
  );
  res.json({ ok: true });
});
app.delete("/apps/:id", async (req, res) => {
  if (!uuid(req.params.id))
    return res.status(400).json({ error: "Invalid app." });
  const { data: removed, error } = await db.rpc("delete_idle_app", {
    uid: req.user.id, gid: req.params.id,
  });
  if (error?.code === "55006") return res.status(409).json({ error: error.message });
  if (error) throw error;
  if (!removed) return res.status(404).json({ error: "App not found." });
  res.json({ ok: true });
});
app.get("/apps", async (req, res) =>
  res.json(
    check(
      await db
        .from("created_apps")
        .select("*")
        .eq("user_id", req.user.id)
        .order("updated_at", { ascending: false })
    )
  )
);
app.patch("/apps/:id", async (req, res) => {
  if (!uuid(req.params.id) || typeof req.body.saved !== "boolean")
    return res.status(400).json({ error: "Invalid app." });
  const app = check(
    await db
      .from("created_apps")
      .update({ saved: req.body.saved })
      .eq("id", req.params.id)
      .eq("user_id", req.user.id)
      .select()
      .maybeSingle()
  );
  if (!app) return res.status(404).json({ error: "App not found." });
  res.json(app);
});
const running = new Set();
async function run(job) {
  if (running.has(job.id)) return;
  running.add(job.id);
  try {
    const claimed = check(
      await db
        .from("app_jobs")
        .update({ worker_claimed: true })
        .eq("id", job.id)
        .eq("status", "pending")
        .eq("worker_claimed", false)
        .select("id")
        .maybeSingle()
    );
    if (!claimed) return;
    const old = job.app_id
      ? check(
          await db
            .from("created_apps")
            .select("html")
            .eq("id", job.app_id)
            .eq("user_id", job.user_id)
            .single()
        )
      : null;
    if (job.generation_provider === "anthropic") {
      if (!legacyKey) throw new Error("Legacy generation disabled");
      const app = await generateLegacyApp(job.prompt, old?.html, {
        key: legacyKey,
        model: process.env.ANTHROPIC_MODEL || "claude-sonnet-4-6",
      });
      check(await db.rpc("complete_app_job", {
        jid: job.id, app_title: app.title, app_html: app.html,
      }));
      return;
    }
    const app = await generateApp(job.prompt, old?.html, {
      key: OPENAI_API_KEY,
      paidLimit: job.reserved_paid_credits,
    });
    check(
      await db.rpc("complete_metered_app_job", {
        jid: job.id,
        app_title: app.title,
        app_html: app.html,
        provider_cost: app.providerCostNanoUsd,
      })
    );
  } catch (e) {
    console.error("Generation failed", job.id, e.message);
    await db.rpc("fail_app_job", {
      jid: job.id,
      reason: e.message?.startsWith("CONTENT_REFUSED")
        ? "This request can’t be created. Try a different idea. Any reserved credits were returned."
        : e.message === "APP_TOO_LARGE"
        ? "This app is too large to revise. Any reserved credits were returned."
        : e.message === "CREDIT_LIMIT_TOO_LOW"
        ? "This build needs a higher credit limit. Your credits were returned."
        : "Couldn’t finish this app. Any reserved credits were returned.",
    });
  } finally {
    running.delete(job.id);
  }
}
app.post("/generateApp", (req, res) =>
  legacyKey ? startGeneration(req, res, "anthropic")
    : res.status(428).json({ error: "Update Anything App and allow OpenAI to create apps." })
);
app.post("/generateOpenAIApp", (req, res) => startGeneration(req, res, "openai"));

async function startGeneration(req, res, provider) {
  const account = check(
    await db.rpc("ensure_app_account", { uid: req.user.id })
  );
  if (!account.adult_declared_at)
    return res
      .status(403)
      .json({ error: "Confirm you are 18 or older before creating apps." });
  const { requestId, appId = null, prompt, aiProvider, paidCreditLimit } = req.body;
  if (provider === "openai" && aiProvider !== "openai")
    return res.status(428).json({ error: "Update Anything App and allow OpenAI to create apps." });
  if (
    !uuid(requestId) ||
    (appId !== null && !uuid(appId)) ||
    typeof prompt !== "string" ||
    !prompt.trim() ||
    prompt.length > 12000
  )
    return res
      .status(400)
      .json({ error: "Enter a prompt up to 12,000 characters." });
  const { data: existing, error: lookupError } = await db
    .from("app_jobs")
    .select("*")
    .eq("id", requestId)
    .eq("user_id", req.user.id)
    .maybeSingle();
  if (lookupError) throw lookupError;
  if (existing) {
    if (existing.generation_provider !== provider)
      return res.status(409).json({ error: "Start a new request for this AI provider." });
    if (existing.status === "pending") void run(existing);
    return res.status(202).json(existing);
  }
  const reservation = { uid: req.user.id, jid: requestId, gid: appId, instruction: prompt };
  const { data: job, error } = provider === "anthropic"
    ? await db.rpc("reserve_app_job", reservation)
    : await db.rpc("reserve_metered_app_job", {
      ...reservation,
      paid_limit: Number.isInteger(paidCreditLimit) &&
        paidCreditLimit >= MIN_PAID_CREDITS && paidCreditLimit <= PAID_CREDIT_LIMIT
        ? paidCreditLimit : 0,
    });
  if (error) return res.status(409).json({ error: error.message });
  if (job.generation_provider !== provider)
    return res.status(409).json({ error: "Start a new request for this AI provider." });
  if (job.status === "pending") void run(job);
  res.status(202).json(job);
}
app.get("/jobs", async (req, res) =>
  res.json(
    check(
      await db
        .from("app_jobs")
        .select("*")
        .eq("user_id", req.user.id)
        .order("created_at", { ascending: false })
        .limit(1)
    )
  )
);
app.get("/jobs/:id", async (req, res) => {
  if (!uuid(req.params.id))
    return res.status(400).json({ error: "Invalid request." });
  const job = check(
    await db
      .from("app_jobs")
      .select("*")
      .eq("id", req.params.id)
      .eq("user_id", req.user.id)
      .maybeSingle()
  );
  if (!job) return res.status(404).json({ error: "Request not found." });
  res.json(job);
});
app.delete("/account", async (req, res) => {
  check(await db.auth.admin.deleteUser(req.user.id));
  res.json({ ok: true });
});
app.use((err, req, res, _next) => {
  console.error("Request failed", req.path, err.message);
  res
    .status(err.status === 413 ? 413 : 500)
    .json({ error: "Couldn’t complete the request. Please try again." });
});
startCreditConfirmationWorker(db, {
  appName: "Anything App",
  table: "app_credit_purchases",
  key: process.env.CREDIT_EMAIL_API_KEY,
  sender: process.env.CREDIT_EMAIL_FROM,
});
app.listen(process.env.PORT || 3000, "0.0.0.0");

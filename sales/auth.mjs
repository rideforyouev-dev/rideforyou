import { Router } from "express";
import { randomBytes, randomUUID, createHash } from "node:crypto";

export const sessionHash = (token) =>
  createHash("sha256").update(token).digest("hex");
export function normalizePhone(value) {
  let digits = String(value ?? "").replace(/[\s()+-]/g, "");
  if (/^[6-9]\d{9}$/.test(digits)) digits = "91" + digits;
  return /^91[6-9]\d{9}$/.test(digits) ? "+" + digits : null;
}
export function authRouter(db) {
  const router = Router();
  const allowed = new Set(
    (process.env.OTP_ALLOWED_PHONES || "")
      .split(",")
      .map(normalizePhone)
      .filter(Boolean),
  );
  const secret = process.env.OTP_HASH_SECRET;
  // Dev login: WhatsApp removed. Any 6-digit code signs in an authorized phone.
  const configured = Boolean(allowed.size && secret);
  db.exec(`CREATE TABLE IF NOT EXISTS app_meta(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE IF NOT EXISTS otp_challenges(id TEXT PRIMARY KEY,phone TEXT,hash TEXT,expires INTEGER,attempts INTEGER DEFAULT 0,used INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS otp_requests(phone TEXT,ip TEXT,created INTEGER);`);
  // Invalidate legacy password sessions once; password routes are no longer mounted.
  if (
    !db.prepare("SELECT 1 FROM app_meta WHERE key='whatsapp-auth-v1'").get()
  ) {
    db.exec("DELETE FROM sessions");
    db.prepare("INSERT INTO app_meta VALUES(?,?)").run(
      "whatsapp-auth-v1",
      "enabled",
    );
  }
  const issueSession = (res) => {
    const token = randomBytes(32).toString("hex");
    db.prepare("DELETE FROM sessions WHERE expires<?").run(Date.now());
    db.prepare("INSERT INTO sessions VALUES(?,?)").run(
      sessionHash(token),
      Date.now() + 43200000,
    );
    res.cookie("rfy_sales", token, {
      httpOnly: true,
      sameSite: "strict",
      secure: process.env.NODE_ENV === "production",
      maxAge: 43200000,
      path: (process.env.BASE_PATH || "") + "/",
    });
  };
  router.get("/session", (_req, res) =>
    res.json({ mode: "whatsapp", configured }),
  );
  router.post("/auth/otp/request", (req, res, next) => {
    try {
      if (!configured)
        return res.status(503).json({
          error: "Login is not configured. Contact the workspace administrator.",
        });
      const phone = normalizePhone(req.body.phone);
      if (!phone)
        return res
          .status(400)
          .json({ error: "Enter a valid Indian WhatsApp mobile number." });
      const now = Date.now();
      db.prepare("DELETE FROM otp_challenges WHERE expires<?").run(
        now - 86400000,
      );
      if (!allowed.has(phone))
        return res.status(403).json({
          error: "This number is not authorized for this sales workspace.",
        });
      // Dev mode: no code is sent. Any 6-digit code will verify this challenge.
      const id = randomUUID();
      db.prepare("UPDATE otp_challenges SET used=1 WHERE phone=? AND used=0").run(
        phone,
      );
      db.prepare(
        "INSERT INTO otp_challenges(id,phone,hash,expires) VALUES(?,?,?,?)",
      ).run(id, phone, "dev", now + 300000);
      res.json({
        challengeId: id,
        phone,
        expiresIn: 300,
        resendAfter: 0,
        message: "Dev mode: enter any 6-digit code to sign in.",
      });
    } catch (e) {
      next(e);
    }
  });
  router.post("/auth/otp/verify", (req, res) => {
    if (!configured)
      return res.status(503).json({ error: "Login is not configured." });
    const id =
        typeof req.body.challengeId === "string" ? req.body.challengeId : "",
      code = String(req.body.code || "");
    const row = db.prepare("SELECT * FROM otp_challenges WHERE id=?").get(id);
    if (
      !row ||
      row.used ||
      row.expires <= Date.now() ||
      row.attempts >= 5 ||
      !allowed.has(row.phone)
    )
      return res
        .status(400)
        .json({ error: "Session expired. Request a new code." });
    db.prepare("UPDATE otp_challenges SET attempts=attempts+1 WHERE id=?").run(
      id,
    );
    if (!/^\d{6}$/.test(code))
      return res.status(400).json({ error: "Enter any 6-digit code." });
    db.exec("BEGIN IMMEDIATE");
    try {
      const changed = db
        .prepare(
          "UPDATE otp_challenges SET used=1 WHERE id=? AND used=0 AND expires>?",
        )
        .run(id, Date.now());
      if (!changed.changes) throw Error("Code already used.");
      issueSession(res);
      db.exec("COMMIT");
      res.json({ ok: true });
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  });
  return router;
}

/**
 * OTP brute-force protection integration checks (issue #365).
 * Run from repo: node server/scripts/run-otp-rate-limit-integration.mjs
 *
 * Covers:
 *   - per-OTP failed-attempt counter: 5 wrong guesses invalidate the code
 *     and lock verification for that email (cross-IP, lock is per account)
 *   - lock clears when the user explicitly requests a new code (resend_otp)
 *   - dedicated per-IP rate limit on /verify (5 per window, separate from
 *     the resend_otp limit of 3 per window)
 *   - correct OTP still verifies and resets the attempt budget
 *
 * Uses mongodb-memory-server when MONGO_URI is unset (no local mongod needed).
 * Uses the in-memory cache fallback when no Redis URL is configured.
 * MAIL_TRANSPORT=console so no live SMTP is touched.
 *
 * Rate-limit keys are per remote IP, so the test app enables Express
 * "trust proxy" and sends X-Forwarded-For headers to simulate distinct
 * clients with independent per-IP budgets.
 */
import "dotenv/config";

import config from "../src/config/index.js";

import express from "express";
import http from "http";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";

function ensureTestEnv() {
  if (!config.ACCESS_TOKEN) {
    config.ACCESS_TOKEN =
      "otp-rate-limit-test-jwt-secret-do-not-use-prod-32chars";
  }
  if (!config.DEFAULT_PROFILE_PIC) {
    config.DEFAULT_PROFILE_PIC = "https://example.com/default.png";
  }
}

ensureTestEnv();
config.MAIL_TRANSPORT = "console";

let memoryServer = null;
if (!config.MONGO_URI) {
  const { MongoMemoryServer } = await import("mongodb-memory-server");
  memoryServer = await MongoMemoryServer.create();
  config.MONGO_URI = memoryServer.getUri("piperchat_otp_itest");
}

const { connectDatabase } = await import("../src/config/db.js");
const User = (await import("../src/models/User.js")).default;
const otpService = await import("../src/services/otpService.js");
const { closeRedis } = await import("../src/lib/cache.js");
const authRoutes = (await import("../src/routes/auth.js")).default;

const LOCK_MESSAGE = "Too many incorrect attempts. Please request a new code.";
const VERIFY_LIMIT_MESSAGE =
  "Too many verification attempts. Please try again later.";
const RESEND_LIMIT_MESSAGE =
  "Too many OTP requests. Please wait before trying again.";

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function request(baseUrl, path, body, clientIp) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(clientIp ? { "X-Forwarded-For": clientIp } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { _raw: text };
  }
  return { res, json };
}

async function main() {
  await connectDatabase();

  const suffix = `${Date.now()}`;
  const emailA = `otp-a-${suffix}@example.com`;
  const emailB = `otp-b-${suffix}@example.com`;
  const passwordHash = await bcrypt.hash("Passw0rd-ok", 10);

  await User.create({
    username: `otp_user_a_${suffix}`,
    tag: "0001",
    email: emailA,
    password: passwordHash,
    dob: "01/01/1995",
    profile_pic: "",
    authorized: false,
  });
  await User.create({
    username: `otp_user_b_${suffix}`,
    tag: "0002",
    email: emailB,
    password: passwordHash,
    dob: "01/01/1996",
    profile_pic: "",
    authorized: false,
  });

  const app = express();
  // Trust exactly one proxy hop so X-Forwarded-For selects req.ip for tests
  // (express-rate-limit keys on req.ip).
  app.set("trust proxy", 1);
  app.use(express.json());
  app.use("/", authRoutes);

  const server = http.createServer(app);
  const baseUrl = await new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve(`http://127.0.0.1:${port}`);
    });
    server.on("error", reject);
  });

  // Distinct simulated client IPs (TEST-NET-3 ranges).
  const clientA = "203.0.113.10";
  const clientB = "203.0.113.20";

  try {
    // ---------- Phase 1: per-OTP attempt counter locks after 5 wrong guesses ----------
    await otpService.storeOtp(emailA, "1234");

    for (let i = 1; i <= 4; i++) {
      const r = await request(
        baseUrl,
        "/verify",
        { email: emailA, otp_value: "9999" },
        clientA
      );
      assert(
        r.res.status === 432,
        `wrong guess #${i} expected 432, got ${r.res.status} ${JSON.stringify(r.json)}`
      );
    }

    const fifth = await request(
      baseUrl,
      "/verify",
      { email: emailA, otp_value: "9999" },
      clientA
    );
    assert(
      fifth.res.status === 429,
      `5th wrong guess expected 429 lock, got ${fifth.res.status}`
    );
    assert(
      fifth.json.error === LOCK_MESSAGE,
      `lock message mismatch: ${JSON.stringify(fifth.json)}`
    );

    assert(
      (await otpService.getStoredOtp(emailA)) === null,
      "OTP should be invalidated after 5 failed attempts"
    );
    assert(
      (await otpService.isOtpLocked(emailA)) === true,
      "OTP lock should be set after 5 failed attempts"
    );

    // ---------- Phase 2: lock is per account, not per IP ----------
    const rotated = await request(
      baseUrl,
      "/verify",
      { email: emailA, otp_value: "1234" },
      clientB
    );
    assert(
      rotated.res.status === 429,
      `locked account expected 429 from a different IP, got ${rotated.res.status}`
    );
    assert(
      rotated.json.error === LOCK_MESSAGE,
      `cross-IP lock message mismatch: ${JSON.stringify(rotated.json)}`
    );

    // ---------- Phase 3: explicit resend clears the lock; correct OTP verifies ----------
    const resend = await request(
      baseUrl,
      "/resend_otp",
      { email: emailA },
      clientA
    );
    assert(
      resend.res.status === 201,
      `resend expected 201, got ${resend.res.status} ${JSON.stringify(resend.json)}`
    );
    assert(
      (await otpService.isOtpLocked(emailA)) === false,
      "resend_otp should clear the brute-force lock"
    );
    const freshOtp = await otpService.getStoredOtp(emailA);
    assert(freshOtp && freshOtp.length === 4, "resend should store a new OTP");

    const verified = await request(
      baseUrl,
      "/verify",
      { email: emailA, otp_value: freshOtp },
      clientB
    );
    assert(
      verified.res.status === 201,
      `correct OTP after resend expected 201, got ${verified.res.status} ${JSON.stringify(verified.json)}`
    );
    const userA = await User.findOne({ email: emailA }).lean();
    assert(userA.authorized === true, "user should be authorized after verify");
    assert(
      (await otpService.getStoredOtp(emailA)) === null,
      "OTP should be consumed after successful verify"
    );

    // ---------- Phase 4: /verify per-IP rate limit (5 per window, own budget) ----------
    // clientA already spent its 5 verify attempts in phase 1.
    const limited = await request(
      baseUrl,
      "/verify",
      { email: emailB, otp_value: "1234" },
      clientA
    );
    assert(
      limited.res.status === 429,
      `6th verify from same IP expected 429 rate limit, got ${limited.res.status}`
    );
    assert(
      limited.json.message === VERIFY_LIMIT_MESSAGE,
      `verify rate-limit message mismatch: ${JSON.stringify(limited.json)}`
    );
    assert(
      !limited.json.error,
      "rate-limit response should not use the lock error shape"
    );

    // ---------- Phase 5: /resend_otp has its own 3-per-window budget ----------
    const r1 = await request(baseUrl, "/resend_otp", { email: emailB }, clientA);
    assert(r1.res.status === 201, `resend #2 (budget) expected 201, got ${r1.res.status}`);
    const r2 = await request(baseUrl, "/resend_otp", { email: emailB }, clientA);
    assert(r2.res.status === 201, `resend #3 (budget) expected 201, got ${r2.res.status}`);
    const r3 = await request(baseUrl, "/resend_otp", { email: emailB }, clientA);
    assert(
      r3.res.status === 429,
      `4th resend expected 429 rate limit, got ${r3.res.status}`
    );
    assert(
      r3.json.message === RESEND_LIMIT_MESSAGE,
      `resend rate-limit message mismatch: ${JSON.stringify(r3.json)}`
    );

    // Other client IP still has its own resend budget (per-IP, not global)
    const rOther = await request(
      baseUrl,
      "/resend_otp",
      { email: emailB },
      clientB
    );
    assert(
      rOther.res.status === 201,
      `resend from fresh IP expected 201, got ${rOther.res.status}`
    );

    console.log("otp rate-limit integration: all checks passed");
  } finally {
    server.close();
    await User.deleteMany({ email: { $in: [emailA, emailB] } });
    await mongoose.disconnect();
    await closeRedis();
    if (memoryServer) {
      await memoryServer.stop();
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

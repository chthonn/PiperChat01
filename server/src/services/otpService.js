import config from "../config/index.js";
import { del, getJson, setJson } from "../lib/cache.js";

const OTP_KEY_PREFIX = "auth:otp:";
const OTP_ATTEMPTS_KEY_PREFIX = "auth:otp:attempts:";
const OTP_LOCK_KEY_PREFIX = "auth:otp:lock:";

// Maximum incorrect guesses against a single stored OTP before it is
// invalidated, regardless of the rate-limit window (issue #365).
export const MAX_OTP_ATTEMPTS = 5;

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function otpKey(email) {
  return `${OTP_KEY_PREFIX}${normalizeEmail(email)}`;
}

function otpAttemptsKey(email) {
  return `${OTP_ATTEMPTS_KEY_PREFIX}${normalizeEmail(email)}`;
}

function otpLockKey(email) {
  return `${OTP_LOCK_KEY_PREFIX}${normalizeEmail(email)}`;
}

function getOtpTtlSeconds() {
  return Math.ceil(config.OTP_TTL_MS / 1000);
}

function getAttemptsTtlSeconds() {
  return Math.ceil(config.RATE_LIMIT_WINDOW_MS / 1000);
}

export async function storeOtp(email, otp) {
  return setJson(otpKey(email), { code: otp }, getOtpTtlSeconds());
}

export async function getStoredOtp(email) {
  const data = await getJson(otpKey(email));
  return typeof data?.code === "string" ? data.code : null;
}

export async function deleteOtp(email) {
  return del(otpKey(email));
}

export async function isOtpLocked(email) {
  const data = await getJson(otpLockKey(email));
  return Boolean(data?.locked);
}

export async function clearOtpLock(email) {
  return del(otpLockKey(email));
}

export async function resetOtpAttempts(email) {
  return del(otpAttemptsKey(email));
}

/**
 * Records a failed guess against the currently stored OTP.
 * After MAX_OTP_ATTEMPTS failures the OTP is deleted and a temporary
 * lock is set so further verify attempts (from any IP) are rejected
 * until the user explicitly requests a new code.
 */
export async function recordFailedOtpAttempt(email) {
  const key = otpAttemptsKey(email);
  const current = await getJson(key);
  const count = (Number(current?.count) || 0) + 1;

  if (count >= MAX_OTP_ATTEMPTS) {
    await deleteOtp(email);
    await del(key);
    await setJson(otpLockKey(email), { locked: true }, getAttemptsTtlSeconds());
    return { attempts: count, locked: true };
  }

  await setJson(key, { count }, getAttemptsTtlSeconds());
  return { attempts: count, locked: false };
}

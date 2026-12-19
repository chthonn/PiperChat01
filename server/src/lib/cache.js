import config from "../config/index.js";
import { createClient } from "redis";
import logger from "./winston.js";

const redisUrl =
  config.REDIS_URL ||
  config.UPSTASH_REDIS_URL ||
  config.UPSTASH_REDIS_TLS_URL ||
  "";

let redisConnectPromise = null;

// Used only when no Redis URL is configured at all, so OTP storage and
// caching still work in local/dev environments without a Redis server.
// When a Redis URL IS configured but unreachable, behavior is unchanged
// (null/false) to avoid split-brain between the two stores.
const memoryStore = new Map();

function memoryGet(key) {
  const entry = memoryStore.get(key);
  if (!entry) return null;
  if (entry.expiresAt && Date.now() >= entry.expiresAt) {
    memoryStore.delete(key);
    return null;
  }
  return entry.value;
}

function memorySet(key, value, ttlSeconds) {
  const ttl = Number(ttlSeconds);
  const expiresAt =
    Number.isFinite(ttl) && ttl > 0 ? Date.now() + ttl * 1000 : 0;
  memoryStore.set(key, { value, expiresAt });
  return true;
}

function memoryDel(key) {
  memoryStore.delete(key);
  return true;
}

async function getRedis() {
  if (!redisUrl) return null;

  if (!redisConnectPromise) {
    const client = createClient({ url: redisUrl });
    client.on("error", (err) => {
      logger.warn(`[redis] client error: ${err?.message || err}`);
    });

    redisConnectPromise = client
      .connect()
      .then(() => client)
      .catch((err) => {
        logger.warn(`[redis] connect failed: ${err?.message || err}`);
        redisConnectPromise = null;
        return null;
      });
  }

  return redisConnectPromise;
}

async function getJson(key) {
  const client = await getRedis();
  if (!client) return redisUrl ? null : memoryGet(key);

  try {
    const raw = await client.get(key);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (err) {
    return null;
  }
}

async function setJson(key, value, ttlSeconds = config.REDIS_CACHE_TTL_SECONDS) {
  const client = await getRedis();
  if (!client) return redisUrl ? false : memorySet(key, value, ttlSeconds);

  try {
    const ttl = Number(ttlSeconds);
    const payload = JSON.stringify(value);
    if (Number.isFinite(ttl) && ttl > 0) {
      await client.set(key, payload, { EX: ttl });
    } else {
      await client.set(key, payload);
    }
    return true;
  } catch (err) {
    return false;
  }
}

async function del(key) {
  const client = await getRedis();
  if (!client) return redisUrl ? false : memoryDel(key);

  try {
    await client.del(key);
    return true;
  } catch (err) {
    return false;
  }
}

async function closeRedis() {
  if (!redisConnectPromise) return;

  const client = await redisConnectPromise;

  if (client?.isOpen) {
    await client.quit();
  }

  redisConnectPromise = null;
}

export { getJson, setJson, del, closeRedis };

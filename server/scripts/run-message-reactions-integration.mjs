/**
 * Message reactions integration checks (MongoDB + HTTP + socket emit capture).
 * Run from repo: node server/scripts/run-message-reactions-integration.mjs
 *
 * Covers the feature requested by issue #356:
 *   - toggle emoji reactions on channel messages and DMs (add + remove)
 *   - reactions persist and survive cache read paths
 *   - socket events server_message_reaction_updated / direct_message_reaction_updated
 *   - validation and auth error paths
 *
 * Uses mongodb-memory-server when MONGO_URI is unset (no local mongod needed).
 */
import "dotenv/config";

import config from "../src/config/index.js";

import express from "express";
import http from "http";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";

function ensureTestEnv() {
  if (!config.ACCESS_TOKEN) {
    config.ACCESS_TOKEN =
      "message-reactions-test-jwt-secret-do-not-use-prod-32chars";
  }
  if (!config.DEFAULT_PROFILE_PIC) {
    config.DEFAULT_PROFILE_PIC = "https://example.com/default.png";
  }
}

ensureTestEnv();

let memoryServer = null;
if (!config.MONGO_URI) {
  const { MongoMemoryServer } = await import("mongodb-memory-server");
  memoryServer = await MongoMemoryServer.create();
  config.MONGO_URI = memoryServer.getUri("piperchat_reactions_itest");
}

const { connectDatabase } = await import("../src/config/db.js");
const User = (await import("../src/models/User.js")).default;
const ServerModel = (await import("../src/models/Server.js")).default;
const Chat = (await import("../src/models/Chat.js")).default;
const DirectMessageThread = (await import("../src/models/DirectMessageThread.js")).default;
const { closeRedis } = await import("../src/lib/cache.js");
const { setIO } = await import("../src/socket/runtime.js");
const { buildAuthUserJwtPayload } = await import("../src/lib/authJwtPayload.js");
const chatRoutes = (await import("../src/routes/chat.js")).default;
const dmRoutes = (await import("../src/routes/directMessages.js")).default;

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function request(baseUrl, path, options = {}) {
  const url = `${baseUrl}${path}`;
  const res = await fetch(url, {
    method: options.method || "POST",
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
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
  const passwordHash = await bcrypt.hash("Passw0rd-ok", 10);

  const userA = await User.create({
    username: `alice_${suffix}`,
    tag: "0001",
    email: `alice-${suffix}@example.com`,
    password: passwordHash,
    dob: "01/01/1995",
    profile_pic: "",
    authorized: true,
    friends: [],
  });
  const userB = await User.create({
    username: `bob_${suffix}`,
    tag: "0002",
    email: `bob-${suffix}@example.com`,
    password: passwordHash,
    dob: "01/01/1996",
    profile_pic: "",
    authorized: true,
    friends: [],
  });

  userA.friends = [
    { id: String(userB._id), username: userB.username, profile_pic: "", tag: userB.tag },
  ];
  userB.friends = [
    { id: String(userA._id), username: userA.username, profile_pic: "", tag: userA.tag },
  ];
  await userA.save();
  await userB.save();

  const serverId = String(new mongoose.Types.ObjectId());
  const channelId = `channel-${suffix}`;

  await ServerModel.create({
    server_name: `itest_server_${suffix}`,
    server_pic: "",
    active: true,
    users: [
      {
        user_name: userA.username,
        user_profile_pic: "",
        user_tag: userA.tag,
        user_id: String(userA._id),
        user_role: "author",
      },
      {
        user_name: userB.username,
        user_profile_pic: "",
        user_tag: userB.tag,
        user_id: String(userB._id),
        user_role: "member",
      },
    ],
    categories: [
      { category_name: "Text", channels: [{ channel_name: "general" }] },
    ],
  });

  await Chat.create({
    server_id: serverId,
    channels: [{ channel_id: channelId, channel_name: "general", chat_details: [] }],
  });

  const tokenA = jwt.sign(buildAuthUserJwtPayload(userA), config.ACCESS_TOKEN);
  const tokenB = jwt.sign(buildAuthUserJwtPayload(userB), config.ACCESS_TOKEN);
  const auth = (token) => ({ "x-auth-token": token });

  // Capture socket emits without running a real Socket.IO server.
  const emitted = [];
  setIO({
    to: (room) => ({
      emit: (event, payload) => {
        emitted.push({ room, event, payload });
      },
    }),
  });

  const app = express();
  app.use(express.json());
  app.use("/chat", chatRoutes);
  app.use("/direct-messages", dmRoutes);

  const server = http.createServer(app);
  const baseUrl = await new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve(`http://127.0.0.1:${port}`);
    });
    server.on("error", reject);
  });

  try {
    // ---------- Channel message reactions ----------
    const t1 = Date.now();
    let r = await request(baseUrl, "/chat/store_message", {
      headers: auth(tokenA),
      body: {
        message: "react to me",
        server_id: serverId,
        channel_id: channelId,
        channel_name: "general",
        timestamp: t1,
        username: userA.username,
        tag: userA.tag,
        id: String(userA._id),
        profile_pic: "",
      },
    });
    assert(r.json.status === 200, `store_message expected 200, got ${JSON.stringify(r.json)}`);

    // B reacts with 👍 -> add, persisted, socket event to channel room
    emitted.length = 0;
    r = await request(baseUrl, "/chat/toggle_server_message_reaction", {
      headers: auth(tokenB),
      body: {
        server_id: serverId,
        channel_id: channelId,
        timestamp: t1,
        sender_id: String(userA._id),
        emoji: "👍",
      },
    });
    assert(r.json.status === 200, `react expected 200, got ${JSON.stringify(r.json)}`);
    assert(r.json.action === "add", `expected action add, got ${r.json.action}`);
    assert(
      Array.isArray(r.json.reactions) && r.json.reactions.length === 1,
      `expected 1 reaction, got ${JSON.stringify(r.json.reactions)}`
    );
    assert(r.json.reactions[0].emoji === "👍", "reaction emoji mismatch");
    assert(
      r.json.reactions[0].users.length === 1 &&
        r.json.reactions[0].users[0] === String(userB._id),
      `reaction users mismatch: ${JSON.stringify(r.json.reactions[0].users)}`
    );

    const reactEvents = emitted.filter((e) => e.event === "server_message_reaction_updated");
    assert(reactEvents.length === 1, `expected 1 reaction event, got ${reactEvents.length}`);
    assert(
      reactEvents[0].room === `channel:${channelId}`,
      `unexpected room for reaction event: ${reactEvents[0].room}`
    );
    assert(reactEvents[0].payload.action === "add", "reaction event action mismatch");
    assert(
      reactEvents[0].payload.user_id === String(userB._id),
      "reaction event user_id mismatch"
    );
    assert(
      String(reactEvents[0].payload.sender_id) === String(userA._id),
      "reaction event sender_id mismatch"
    );
    assert(
      Array.isArray(reactEvents[0].payload.reactions) &&
        reactEvents[0].payload.reactions[0].emoji === "👍",
      "reaction event reactions payload mismatch"
    );

    // Reaction survives the (re-cached) read path
    r = await request(baseUrl, "/chat/get_messages", {
      body: { channel_id: channelId, server_id: serverId },
    });
    let stored = (r.json.chats || []).find((m) => String(m.timestamp) === String(t1));
    assert(stored, "message missing after reaction");
    assert(
      Array.isArray(stored.reactions) &&
        stored.reactions.length === 1 &&
        stored.reactions[0].emoji === "👍",
      `reactions not persisted: ${JSON.stringify(stored.reactions)}`
    );

    // B toggles the same emoji again -> remove, empty entries pruned
    emitted.length = 0;
    r = await request(baseUrl, "/chat/toggle_server_message_reaction", {
      headers: auth(tokenB),
      body: {
        server_id: serverId,
        channel_id: channelId,
        timestamp: t1,
        sender_id: String(userA._id),
        emoji: "👍",
      },
    });
    assert(r.json.status === 200, `untoggle expected 200, got ${JSON.stringify(r.json)}`);
    assert(r.json.action === "remove", `expected action remove, got ${r.json.action}`);
    assert(
      Array.isArray(r.json.reactions) && r.json.reactions.length === 0,
      `expected no reactions after untoggle, got ${JSON.stringify(r.json.reactions)}`
    );
    const removeEvents = emitted.filter((e) => e.event === "server_message_reaction_updated");
    assert(removeEvents.length === 1, "expected 1 remove event");
    assert(removeEvents[0].payload.action === "remove", "remove event action mismatch");

    // Two users react with different + same emoji
    r = await request(baseUrl, "/chat/toggle_server_message_reaction", {
      headers: auth(tokenA),
      body: {
        server_id: serverId,
        channel_id: channelId,
        timestamp: t1,
        sender_id: String(userA._id),
        emoji: "❤️",
      },
    });
    assert(r.json.status === 200, "A ❤️ add failed");

    r = await request(baseUrl, "/chat/toggle_server_message_reaction", {
      headers: auth(tokenB),
      body: {
        server_id: serverId,
        channel_id: channelId,
        timestamp: t1,
        sender_id: String(userA._id),
        emoji: "👍",
      },
    });
    assert(r.json.status === 200, "B 👍 add failed");

    r = await request(baseUrl, "/chat/toggle_server_message_reaction", {
      headers: auth(tokenA),
      body: {
        server_id: serverId,
        channel_id: channelId,
        timestamp: t1,
        sender_id: String(userA._id),
        emoji: "👍",
      },
    });
    assert(r.json.status === 200, "A 👍 add failed");
    const thumbs = r.json.reactions.find((e) => e.emoji === "👍");
    const hearts = r.json.reactions.find((e) => e.emoji === "❤️");
    assert(thumbs && thumbs.users.length === 2, `expected 👍 from 2 users, got ${JSON.stringify(thumbs)}`);
    assert(
      thumbs.users.includes(String(userA._id)) && thumbs.users.includes(String(userB._id)),
      "👍 users mismatch"
    );
    assert(hearts && hearts.users.length === 1 && hearts.users[0] === String(userA._id), "❤️ users mismatch");

    r = await request(baseUrl, "/chat/get_messages", {
      body: { channel_id: channelId, server_id: serverId },
    });
    stored = (r.json.chats || []).find((m) => String(m.timestamp) === String(t1));
    assert(
      stored.reactions.length === 2,
      `expected 2 reaction entries after multi-user toggle, got ${JSON.stringify(stored.reactions)}`
    );

    // Unknown message -> 404
    r = await request(baseUrl, "/chat/toggle_server_message_reaction", {
      headers: auth(tokenA),
      body: {
        server_id: serverId,
        channel_id: channelId,
        timestamp: Date.now() + 12345,
        sender_id: String(userA._id),
        emoji: "👍",
      },
    });
    assert(r.res.status === 404, `unknown message react expected 404, got ${r.res.status}`);

    // Missing emoji -> 400
    r = await request(baseUrl, "/chat/toggle_server_message_reaction", {
      headers: auth(tokenA),
      body: {
        server_id: serverId,
        channel_id: channelId,
        timestamp: t1,
        sender_id: String(userA._id),
      },
    });
    assert(r.res.status === 400, `missing emoji expected 400, got ${r.res.status}`);

    // Missing sender_id -> 400
    r = await request(baseUrl, "/chat/toggle_server_message_reaction", {
      headers: auth(tokenA),
      body: {
        server_id: serverId,
        channel_id: channelId,
        timestamp: t1,
        emoji: "👍",
      },
    });
    assert(r.res.status === 400, `missing sender_id expected 400, got ${r.res.status}`);

    // Invalid token -> 401
    r = await request(baseUrl, "/chat/toggle_server_message_reaction", {
      headers: auth("not-a-jwt"),
      body: {
        server_id: serverId,
        channel_id: channelId,
        timestamp: t1,
        sender_id: String(userA._id),
        emoji: "👍",
      },
    });
    assert(r.res.status === 401, `invalid token expected 401, got ${r.res.status}`);

    // ---------- Direct message reactions ----------
    r = await request(baseUrl, "/direct-messages/send_direct_message", {
      headers: auth(tokenA),
      body: { friend_id: String(userB._id), content: "dm react to me" },
    });
    assert(r.json.status === 200, `dm send expected 200, got ${JSON.stringify(r.json)}`);
    const dmTimestamp = r.json.data.timestamp;
    assert(typeof dmTimestamp === "number", "dm timestamp should be numeric");

    // B reacts to A's DM -> events to both participant rooms, persisted
    emitted.length = 0;
    r = await request(baseUrl, "/direct-messages/toggle_direct_message_reaction", {
      headers: auth(tokenB),
      body: {
        friend_id: String(userA._id),
        timestamp: dmTimestamp,
        sender_id: String(userA._id),
        emoji: "🎉",
      },
    });
    assert(r.json.status === 200, `dm react expected 200, got ${JSON.stringify(r.json)}`);
    assert(r.json.action === "add", `dm react action expected add, got ${r.json.action}`);
    assert(
      r.json.reactions.length === 1 &&
        r.json.reactions[0].users[0] === String(userB._id),
      `dm reactions mismatch: ${JSON.stringify(r.json.reactions)}`
    );

    const dmReactEvents = emitted.filter((e) => e.event === "direct_message_reaction_updated");
    assert(
      dmReactEvents.length === 2,
      `expected 2 dm reaction events (both rooms), got ${dmReactEvents.length}`
    );
    const dmReactRooms = dmReactEvents.map((e) => e.room).sort();
    assert(
      dmReactRooms[0] === String(userA._id) && dmReactRooms[1] === String(userB._id),
      `unexpected dm reaction rooms: ${dmReactRooms.join(", ")}`
    );
    for (const e of dmReactEvents) {
      assert(e.payload.action === "add", "dm reaction event action mismatch");
      assert(
        String(e.payload.sender_id) === String(userA._id),
        "dm reaction event sender_id mismatch"
      );
      assert(
        e.payload.user_id === String(userB._id),
        "dm reaction event user_id mismatch"
      );
    }

    r = await request(baseUrl, "/direct-messages/get_direct_messages", {
      headers: auth(tokenA),
      body: { friend_id: String(userB._id) },
    });
    const dmStored = (r.json.messages || []).find(
      (m) => String(m.timestamp) === String(dmTimestamp)
    );
    assert(dmStored, "dm missing after reaction");
    assert(
      Array.isArray(dmStored.reactions) &&
        dmStored.reactions.length === 1 &&
        dmStored.reactions[0].emoji === "🎉",
      `dm reactions not persisted: ${JSON.stringify(dmStored.reactions)}`
    );

    // B toggles again -> removed
    r = await request(baseUrl, "/direct-messages/toggle_direct_message_reaction", {
      headers: auth(tokenB),
      body: {
        friend_id: String(userA._id),
        timestamp: dmTimestamp,
        sender_id: String(userA._id),
        emoji: "🎉",
      },
    });
    assert(r.json.status === 200, `dm untoggle expected 200, got ${JSON.stringify(r.json)}`);
    assert(r.json.action === "remove", `dm untoggle action expected remove, got ${r.json.action}`);
    assert(r.json.reactions.length === 0, "dm reactions should be empty after untoggle");

    r = await request(baseUrl, "/direct-messages/get_direct_messages", {
      headers: auth(tokenA),
      body: { friend_id: String(userB._id) },
    });
    const dmAfter = (r.json.messages || []).find(
      (m) => String(m.timestamp) === String(dmTimestamp)
    );
    assert(
      Array.isArray(dmAfter.reactions) && dmAfter.reactions.length === 0,
      "dm reactions not pruned after untoggle"
    );

    // Reacting to a non-existent DM message -> 404
    r = await request(baseUrl, "/direct-messages/toggle_direct_message_reaction", {
      headers: auth(tokenA),
      body: {
        friend_id: String(userB._id),
        timestamp: Date.now() + 99999,
        sender_id: String(userB._id),
        emoji: "👍",
      },
    });
    assert(r.res.status === 404, `unknown dm react expected 404, got ${r.res.status}`);

    console.log("message reactions integration: all checks passed");
  } finally {
    server.close();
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

/**
 * Message edit/delete integration checks (MongoDB + HTTP + socket emit capture).
 * Run from repo: node server/scripts/run-message-edit-delete-integration.mjs
 *
 * Covers the feature requested by issue #366:
 *   - edit own channel message / DM (sender only)
 *   - delete own channel message / DM (sender only)
 *   - socket events server_message_updated/deleted and direct_message_updated/deleted
 *   - is_edited flag persistence and validation/auth error paths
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
      "message-edit-delete-test-jwt-secret-do-not-use-prod-32chars";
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
  config.MONGO_URI = memoryServer.getUri("piperchat_msg_itest");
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
    // ---------- Channel messages ----------
    const t1 = Date.now();
    let r = await request(baseUrl, "/chat/store_message", {
      headers: auth(tokenA),
      body: {
        message: "hello world",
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

    r = await request(baseUrl, "/chat/get_messages", {
      body: { channel_id: channelId, server_id: serverId },
    });
    assert(Array.isArray(r.json.chats), "get_messages should return chats array");
    assert(
      r.json.chats.some((m) => m.content === "hello world"),
      "stored message missing from get_messages"
    );

    // Edit own message -> 200, persisted with is_edited, socket event emitted
    emitted.length = 0;
    r = await request(baseUrl, "/chat/edit_server_message", {
      headers: auth(tokenA),
      body: {
        server_id: serverId,
        channel_id: channelId,
        timestamp: t1,
        content: "hello edited",
      },
    });
    assert(r.json.status === 200, `edit expected 200, got ${JSON.stringify(r.json)}`);

    const editEvents = emitted.filter((e) => e.event === "server_message_updated");
    assert(editEvents.length === 1, `expected 1 server_message_updated, got ${editEvents.length}`);
    assert(
      editEvents[0].room === `channel:${channelId}`,
      `unexpected room for edit event: ${editEvents[0].room}`
    );
    assert(editEvents[0].payload.content === "hello edited", "edit event content mismatch");
    assert(editEvents[0].payload.is_edited === true, "edit event missing is_edited");
    assert(
      String(editEvents[0].payload.sender_id) === String(userA._id),
      "edit event sender_id mismatch"
    );

    r = await request(baseUrl, "/chat/get_messages", {
      body: { channel_id: channelId, server_id: serverId },
    });
    const edited = (r.json.chats || []).find((m) => String(m.timestamp) === String(t1));
    assert(edited, "edited message missing after edit");
    assert(edited.content === "hello edited", "edited content not persisted");
    assert(edited.is_edited === true, "is_edited not persisted");

    // Another member cannot edit someone else's message -> 404
    r = await request(baseUrl, "/chat/edit_server_message", {
      headers: auth(tokenB),
      body: {
        server_id: serverId,
        channel_id: channelId,
        timestamp: t1,
        content: "hacked",
      },
    });
    assert(r.res.status === 404, `foreign edit expected 404, got ${r.res.status}`);

    // Empty content rejected by validator -> 400
    r = await request(baseUrl, "/chat/edit_server_message", {
      headers: auth(tokenA),
      body: {
        server_id: serverId,
        channel_id: channelId,
        timestamp: t1,
        content: "   ",
      },
    });
    assert(r.res.status === 400, `empty content edit expected 400, got ${r.res.status}`);

    // Missing/invalid token -> 401
    r = await request(baseUrl, "/chat/edit_server_message", {
      headers: auth("not-a-jwt"),
      body: {
        server_id: serverId,
        channel_id: channelId,
        timestamp: t1,
        content: "x",
      },
    });
    assert(r.res.status === 401, `invalid token edit expected 401, got ${r.res.status}`);

    // Another member cannot delete someone else's message -> 404
    r = await request(baseUrl, "/chat/delete_server_message", {
      headers: auth(tokenB),
      body: { server_id: serverId, channel_id: channelId, timestamp: t1 },
    });
    assert(r.res.status === 404, `foreign delete expected 404, got ${r.res.status}`);

    // Delete own message -> 200, gone, socket event emitted
    emitted.length = 0;
    r = await request(baseUrl, "/chat/delete_server_message", {
      headers: auth(tokenA),
      body: { server_id: serverId, channel_id: channelId, timestamp: t1 },
    });
    assert(r.json.status === 200, `delete expected 200, got ${JSON.stringify(r.json)}`);

    const delEvents = emitted.filter((e) => e.event === "server_message_deleted");
    assert(delEvents.length === 1, `expected 1 server_message_deleted, got ${delEvents.length}`);
    assert(
      delEvents[0].room === `channel:${channelId}`,
      `unexpected room for delete event: ${delEvents[0].room}`
    );
    assert(
      String(delEvents[0].payload.sender_id) === String(userA._id),
      "delete event sender_id mismatch"
    );

    r = await request(baseUrl, "/chat/get_messages", {
      body: { channel_id: channelId, server_id: serverId },
    });
    assert(
      !(r.json.chats || []).some((m) => String(m.timestamp) === String(t1)),
      "message still present after delete"
    );

    // Deleting again -> 404
    r = await request(baseUrl, "/chat/delete_server_message", {
      headers: auth(tokenA),
      body: { server_id: serverId, channel_id: channelId, timestamp: t1 },
    });
    assert(r.res.status === 404, `double delete expected 404, got ${r.res.status}`);

    // ---------- Direct messages ----------
    r = await request(baseUrl, "/direct-messages/send_direct_message", {
      headers: auth(tokenA),
      body: { friend_id: String(userB._id), content: "dm hello" },
    });
    assert(r.json.status === 200, `dm send expected 200, got ${JSON.stringify(r.json)}`);
    const dmTimestamp = r.json.data.timestamp;
    assert(typeof dmTimestamp === "number", "dm timestamp should be numeric");

    r = await request(baseUrl, "/direct-messages/get_direct_messages", {
      headers: auth(tokenB),
      body: { friend_id: String(userA._id) },
    });
    assert(
      (r.json.messages || []).some((m) => m.content === "dm hello"),
      "dm missing from get_direct_messages"
    );

    // Edit own DM -> 200, persisted with is_edited, events to both participants
    emitted.length = 0;
    r = await request(baseUrl, "/direct-messages/edit_direct_message", {
      headers: auth(tokenA),
      body: {
        friend_id: String(userB._id),
        timestamp: dmTimestamp,
        content: "dm edited",
      },
    });
    assert(r.json.status === 200, `dm edit expected 200, got ${JSON.stringify(r.json)}`);

    const dmEditEvents = emitted.filter((e) => e.event === "direct_message_updated");
    assert(
      dmEditEvents.length === 2,
      `expected 2 direct_message_updated (both rooms), got ${dmEditEvents.length}`
    );
    const dmEditRooms = dmEditEvents.map((e) => e.room).sort();
    assert(
      dmEditRooms[0] === String(userA._id) && dmEditRooms[1] === String(userB._id),
      `unexpected dm edit rooms: ${dmEditRooms.join(", ")}`
    );
    for (const e of dmEditEvents) {
      assert(e.payload.content === "dm edited", "dm edit event content mismatch");
      assert(e.payload.is_edited === true, "dm edit event missing is_edited");
      assert(
        String(e.payload.sender_id) === String(userA._id),
        "dm edit event sender_id mismatch"
      );
    }

    r = await request(baseUrl, "/direct-messages/get_direct_messages", {
      headers: auth(tokenB),
      body: { friend_id: String(userA._id) },
    });
    const dmEdited = (r.json.messages || []).find(
      (m) => String(m.timestamp) === String(dmTimestamp)
    );
    assert(dmEdited, "dm missing after edit");
    assert(dmEdited.content === "dm edited", "dm edited content not persisted");
    assert(dmEdited.is_edited === true, "dm is_edited not persisted");

    // The other participant cannot edit (sender only) -> 404
    r = await request(baseUrl, "/direct-messages/edit_direct_message", {
      headers: auth(tokenB),
      body: {
        friend_id: String(userA._id),
        timestamp: dmTimestamp,
        content: "hacked",
      },
    });
    assert(r.res.status === 404, `foreign dm edit expected 404, got ${r.res.status}`);

    // The other participant cannot delete (sender only) -> 404
    r = await request(baseUrl, "/direct-messages/delete_direct_message", {
      headers: auth(tokenB),
      body: { friend_id: String(userA._id), timestamp: dmTimestamp },
    });
    assert(r.res.status === 404, `foreign dm delete expected 404, got ${r.res.status}`);

    // Delete own DM -> 200, gone, events to both participants
    emitted.length = 0;
    r = await request(baseUrl, "/direct-messages/delete_direct_message", {
      headers: auth(tokenA),
      body: { friend_id: String(userB._id), timestamp: dmTimestamp },
    });
    assert(r.json.status === 200, `dm delete expected 200, got ${JSON.stringify(r.json)}`);

    const dmDelEvents = emitted.filter((e) => e.event === "direct_message_deleted");
    assert(
      dmDelEvents.length === 2,
      `expected 2 direct_message_deleted (both rooms), got ${dmDelEvents.length}`
    );
    for (const e of dmDelEvents) {
      assert(
        String(e.payload.sender_id) === String(userA._id),
        "dm delete event sender_id mismatch"
      );
    }

    r = await request(baseUrl, "/direct-messages/get_direct_messages", {
      headers: auth(tokenA),
      body: { friend_id: String(userB._id) },
    });
    assert(
      !(r.json.messages || []).some(
        (m) => String(m.timestamp) === String(dmTimestamp)
      ),
      "dm still present after delete"
    );

    // Deleting again -> 404
    r = await request(baseUrl, "/direct-messages/delete_direct_message", {
      headers: auth(tokenA),
      body: { friend_id: String(userB._id), timestamp: dmTimestamp },
    });
    assert(r.res.status === 404, `double dm delete expected 404, got ${r.res.status}`);

    console.log("message edit/delete integration: all checks passed");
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

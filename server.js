import express from "express";
import http from "http";
import { Server } from "socket.io";

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

app.use(express.static("public"));

/**
 * Secret Santa Online (Dynamic Rematching + Private Results + Host Locked Panel)
 * - Every draw recomputes a valid matching for remaining players (no self)
 * - Only commits current user's pair, others recompute next time
 * - Result only returned to the drawer's socket
 * - Paper pool sync updates for everyone (but names can be hidden on client)
 * - 12-hour auto-force finish remaining
 * - Host can force-finish + download CSV report
 */

const rooms = new Map();

function normalize(s) {
  return String(s || "").trim().replace(/\s+/g, " ");
}

function makeRoomCode() {
  const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i = 0; i < 6; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

/**
 * Find random perfect matching without self-pairing (giver != receiver)
 * Returns Map(giver->receiver) or null.
 */
function randomMatchingNoSelf(givers, receivers) {
  const R = new Set(receivers);
  const G = [...givers];

  // MRV heuristic: givers with fewer options first
  const optionsCount = (g) => {
    let c = 0;
    for (const r of R) if (r !== g) c++;
    return c;
  };
  G.sort((a, b) => optionsCount(a) - optionsCount(b));

  const result = new Map();

  function backtrack(i) {
    if (i >= G.length) return true;
    const g = G[i];

    const candidates = [];
    for (const r of R) if (r !== g) candidates.push(r);

    // shuffle candidates
    for (let k = candidates.length - 1; k > 0; k--) {
      const j = Math.floor(Math.random() * (k + 1));
      [candidates[k], candidates[j]] = [candidates[j], candidates[k]];
    }

    for (const r of candidates) {
      result.set(g, r);
      R.delete(r);

      // prune: next giver must have at least one valid receiver
      let ok = true;
      if (i + 1 < G.length) {
        const nextG = G[i + 1];
        let has = false;
        for (const rr of R) { if (rr !== nextG) { has = true; break; } }
        if (!has) ok = false;
      }

      if (ok && backtrack(i + 1)) return true;

      // undo
      R.add(r);
      result.delete(g);
    }
    return false;
  }

  return backtrack(0) ? result : null;
}

function snapshot(room) {
  return {
    started: room.started,
    names: room.names,
    startedAt: room.startedAt,
    slipPool: Array.from(room.remainingReceivers),
    lockedGivers: room.names.filter(n => !room.remainingGivers.has(n)),
  };
}

function forceDrawRemaining(code) {
  const room = rooms.get(code);
  if (!room || !room.started) return;

  const givers = Array.from(room.remainingGivers);
  const receivers = Array.from(room.remainingReceivers);
  if (givers.length === 0) return;

  let matching = null;
  for (let tries = 0; tries < 400; tries++) {
    matching = randomMatchingNoSelf(givers, receivers);
    if (matching) break;
  }
  if (!matching) return;

  const now = Date.now();
  for (const g of givers) {
    const to = matching.get(g);
    if (!to) continue;

    room.assignments.set(g, to);
    room.drawLog.set(g, { to, method: "forced", at: now });

    room.remainingGivers.delete(g);
    room.remainingReceivers.delete(to);
  }

  io.to(code).emit("room:state", { code, state: snapshot(room) });
}

io.on("connection", (socket) => {
  socket.on("room:create", ({ hostPin }) => {
    let code;
    do { code = makeRoomCode(); } while (rooms.has(code));

    rooms.set(code, {
      hostPin: hostPin ? String(hostPin) : null,
      names: [],
      started: false,
      startedAt: null,
      forceTimer: null,

      assignments: new Map(),              // committed pairs only
      remainingGivers: new Set(),
      remainingReceivers: new Set(),
      drawLog: new Map(),                  // giver -> {to, method, at}
      createdAt: Date.now(),
    });

    socket.emit("room:created", { code });
  });

  socket.on("room:join", ({ code }) => {
    code = String(code || "").toUpperCase().trim();
    const room = rooms.get(code);
    if (!room) return socket.emit("err", { msg: "房間碼不存在。" });

    socket.join(code);
    socket.emit("room:state", { code, state: snapshot(room) });
  });

  // Host auth for UI lock
  socket.on("host:auth", ({ code, hostPin }) => {
    code = String(code || "").toUpperCase().trim();
    const room = rooms.get(code);
    if (!room) return socket.emit("host:authed", { ok: false });

    if (!room.hostPin) return socket.emit("host:authed", { ok: true });
    const ok = String(hostPin || "") === room.hostPin;
    socket.emit("host:authed", { ok });
  });

  socket.on("host:setNames", ({ code, hostPin, names }) => {
    code = String(code || "").toUpperCase().trim();
    const room = rooms.get(code);
    if (!room) return socket.emit("err", { msg: "房間碼不存在。" });

    if (room.hostPin && String(hostPin || "") !== room.hostPin) {
      return socket.emit("err", { msg: "Host PIN 錯。" });
    }
    if (room.started) return socket.emit("err", { msg: "已開始抽獎，唔可以再改名單。" });

    const clean = (names || []).map(normalize).filter(Boolean);
    const seen = new Set();
    const dedup = [];
    for (const n of clean) {
      const k = n.toLowerCase();
      if (!seen.has(k)) { seen.add(k); dedup.push(n); }
    }

    room.names = dedup;
    socket.emit("ok", { msg: "✅ 名單已更新。" });
    io.to(code).emit("room:state", { code, state: snapshot(room) });
  });

  socket.on("host:start", ({ code, hostPin }) => {
    code = String(code || "").toUpperCase().trim();
    const room = rooms.get(code);
    if (!room) return socket.emit("err", { msg: "房間碼不存在。" });

    if (room.hostPin && String(hostPin || "") !== room.hostPin) {
      return socket.emit("err", { msg: "Host PIN 錯。" });
    }
    if (room.started) return socket.emit("err", { msg: "已開始。" });
    if (room.names.length < 2) return socket.emit("err", { msg: "最少要 2 個人。" });

    room.started = true;
    room.startedAt = Date.now();

    room.assignments = new Map();
    room.drawLog = new Map();
    room.remainingGivers = new Set(room.names);
    room.remainingReceivers = new Set(room.names);

    if (room.forceTimer) clearTimeout(room.forceTimer);
    room.forceTimer = setTimeout(() => forceDrawRemaining(code), 12 * 60 * 60 * 1000);

    socket.emit("ok", { msg: "🎲 已開始！大家可以入房揀名抽。" });
    io.to(code).emit("room:state", { code, state: snapshot(room) });
  });

  socket.on("draw", ({ code, me }) => {
    code = String(code || "").toUpperCase().trim();
    const room = rooms.get(code);
    if (!room) return socket.emit("err", { msg: "房間碼不存在。" });
    if (!room.started) return socket.emit("err", { msg: "未開始抽獎。" });

    me = normalize(me);
    if (!room.names.includes(me)) return socket.emit("err", { msg: "你揀嘅名唔喺名單。" });
    if (!room.remainingGivers.has(me)) return socket.emit("err", { msg: "呢個名已經抽過。" });

    const givers = Array.from(room.remainingGivers);
    const receivers = Array.from(room.remainingReceivers);

    let matching = null;
    for (let tries = 0; tries < 160; tries++) {
      matching = randomMatchingNoSelf(givers, receivers);
      if (matching) break;
    }
    if (!matching) return socket.emit("err", { msg: "剩餘名單出現死局，請 Host Reset 再試。" });

    const to = matching.get(me);
    if (!to) return socket.emit("err", { msg: "系統錯誤：搵唔到你嘅配對。" });

    room.assignments.set(me, to);
    room.drawLog.set(me, { to, method: "manual", at: Date.now() });
    room.remainingGivers.delete(me);
    room.remainingReceivers.delete(to);

    // Private result ONLY to this user
    socket.emit("draw:result", { from: me, to });

    // Pool update for everyone
    io.to(code).emit("room:state", { code, state: snapshot(room) });
  });

  socket.on("host:forceDrawRemaining", ({ code, hostPin }) => {
    code = String(code || "").toUpperCase().trim();
    const room = rooms.get(code);
    if (!room) return socket.emit("err", { msg: "房間碼不存在。" });

    if (room.hostPin && String(hostPin || "") !== room.hostPin) {
      return socket.emit("err", { msg: "Host PIN 錯。" });
    }
    if (!room.started) return socket.emit("err", { msg: "未開始抽獎。" });

    forceDrawRemaining(code);
    socket.emit("ok", { msg: "✅ 已幫未抽嘅人即刻抽晒（強制完成）。" });
  });

  socket.on("host:reset", ({ code, hostPin }) => {
    code = String(code || "").toUpperCase().trim();
    const room = rooms.get(code);
    if (!room) return socket.emit("err", { msg: "房間碼不存在。" });

    if (room.hostPin && String(hostPin || "") !== room.hostPin) {
      return socket.emit("err", { msg: "Host PIN 錯。" });
    }

    if (room.forceTimer) clearTimeout(room.forceTimer);
    room.forceTimer = null;

    room.started = false;
    room.startedAt = null;
    room.assignments = new Map();
    room.remainingGivers = new Set();
    room.remainingReceivers = new Set();
    room.drawLog = new Map();

    socket.emit("ok", { msg: "🔁 已 Reset（保留名單）。" });
    io.to(code).emit("room:state", { code, state: snapshot(room) });
  });
});

// Host-only CSV report download
app.get("/report", (req, res) => {
  const code = String(req.query.code || "").toUpperCase().trim();
  const pin = String(req.query.pin || "");
  const room = rooms.get(code);
  if (!room) return res.status(404).send("Room not found");

  if (room.hostPin && pin !== room.hostPin) return res.status(403).send("Forbidden");

  const rows = [];
  rows.push(["giver","receiver","method","timestamp_iso"].join(","));

  for (const giver of room.names) {
    const log = room.drawLog.get(giver);
    const to = log?.to || room.assignments.get(giver) || "";
    const method = log?.method || (to ? "unknown" : "not_drawn");
    const atIso = log?.at ? new Date(log.at).toISOString() : "";
    rows.push([giver, to, method, atIso].map(v => `"${String(v).replaceAll('"','""')}"`).join(","));
  }

  const csv = rows.join("\n");
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="secret_santa_${code}.csv"`);
  res.send(csv);
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log("🎄 Server running at http://localhost:" + PORT));

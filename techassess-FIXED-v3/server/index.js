const express = require('express');
const { createServer } = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const path = require('path');

const app = express();
const httpServer = createServer(app);

// ── CORS for Railway + any hosted frontend ──────────────────────────
app.use(cors({ origin: '*' }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const io = new Server(httpServer, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  transports: ['websocket', 'polling'],
  pingTimeout: 60000,
  pingInterval: 25000,
});

// ════════════════════════════════════════════════════════════════════
//  IN-MEMORY STATE
// ════════════════════════════════════════════════════════════════════
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'Admin@TechAssess2025';

// Registered candidates (created by admin only)
// Map: candidateId → { id, name, email, level, createdAt, used, pin }
const registeredCandidates = new Map();

// Active exam sessions
// Map: candidateId → { ...candidate, socketId, progress, total, score, status, joinedAt }
const activeSessions = new Map();

// Admin socket IDs
const adminSockets = new Set();

// socketId → candidateId
const socketToCandidate = new Map();

// ════════════════════════════════════════════════════════════════════
//  REST API
// ════════════════════════════════════════════════════════════════════
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    registered: registeredCandidates.size,
    active: activeSessions.size,
    admins: adminSockets.size,
    uptime: Math.floor(process.uptime()),
  });
});

// Serve client for any non-API route
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public/index.html'));
});

// ════════════════════════════════════════════════════════════════════
//  SOCKET.IO
// ════════════════════════════════════════════════════════════════════
io.on('connection', (socket) => {
  console.log(`[+] Connected: ${socket.id}`);

  // ── ADMIN: authenticate ────────────────────────────────────────
  socket.on('admin:login', ({ password }) => {
    if (password !== ADMIN_PASSWORD) {
      socket.emit('admin:login_fail', { message: 'Incorrect password.' });
      return;
    }
    adminSockets.add(socket.id);
    socket.join('admins');
    socket.emit('admin:login_ok');
    // Send current state
    socket.emit('admin:registered_candidates', Array.from(registeredCandidates.values()));
    socket.emit('admin:sessions', Array.from(activeSessions.values()));
    console.log(`[ADMIN] Authenticated: ${socket.id}`);
  });

  // ── ADMIN: create candidate ────────────────────────────────────
  socket.on('admin:create_candidate', ({ name, email, level }) => {
    if (!adminSockets.has(socket.id)) return;
    const id  = generateCandidateId();
    const pin = generatePin();
    const entry = {
      id, name, email, level,
      pin,
      used: false,
      createdAt: new Date().toLocaleString(),
    };
    registeredCandidates.set(id, entry);
    // Broadcast to all admins
    io.to('admins').emit('admin:candidate_created', entry);
    console.log(`[ADMIN] Created candidate: ${name} (${id})`);
  });

  // ── ADMIN: bulk create candidates ──────────────────────────────
  socket.on('admin:bulk_create', ({ candidates }) => {
    if (!adminSockets.has(socket.id)) return;
    const created = [];
    candidates.forEach(({ name, email, level }) => {
      const id  = generateCandidateId();
      const pin = generatePin();
      const entry = { id, name, email, level, pin, used: false, createdAt: new Date().toLocaleString() };
      registeredCandidates.set(id, entry);
      created.push(entry);
    });
    io.to('admins').emit('admin:bulk_created', created);
  });

  // ── ADMIN: delete candidate ────────────────────────────────────
  socket.on('admin:delete_candidate', ({ candidateId }) => {
    if (!adminSockets.has(socket.id)) return;
    registeredCandidates.delete(candidateId);
    io.to('admins').emit('admin:candidate_deleted', { candidateId });
  });

  // ── ADMIN: reset candidate (allow re-take) ─────────────────────
  socket.on('admin:reset_candidate', ({ candidateId }) => {
    if (!adminSockets.has(socket.id)) return;
    const c = registeredCandidates.get(candidateId);
    if (c) {
      c.used = false;
      c.pin = generatePin();
      io.to('admins').emit('admin:candidate_updated', c);
    }
  });

  // ── CANDIDATE: verify credentials ─────────────────────────────
  socket.on('candidate:verify', ({ candidateId, pin }) => {
    const reg = registeredCandidates.get(candidateId);
    if (!reg) {
      socket.emit('candidate:verify_fail', { message: 'Candidate ID not found. Contact your administrator.' });
      return;
    }
    if (reg.pin !== pin) {
      socket.emit('candidate:verify_fail', { message: 'Incorrect PIN. Please check your credentials.' });
      return;
    }
    if (reg.used) {
      socket.emit('candidate:verify_fail', { message: 'This credential has already been used. Contact admin to reset.' });
      return;
    }
    socket.emit('candidate:verify_ok', {
      id: reg.id,
      name: reg.name,
      email: reg.email,
      level: reg.level,
    });
  });

  // ── CANDIDATE: register (start exam) ──────────────────────────
  socket.on('candidate:register', ({ candidateId, pin, total }) => {
    const reg = registeredCandidates.get(candidateId);
    if (!reg || reg.pin !== pin) {
      socket.emit('candidate:register_fail', { message: 'Invalid credentials.' });
      return;
    }
    // Mark as used
    reg.used = true;
    io.to('admins').emit('admin:candidate_updated', reg);

    const session = {
      id: reg.id,
      name: reg.name,
      email: reg.email,
      level: reg.level,
      socketId: socket.id,
      progress: 0,
      total,
      score: null,
      status: 'active',
      joinedAt: new Date().toLocaleTimeString(),
    };
    activeSessions.set(candidateId, session);
    socketToCandidate.set(socket.id, candidateId);
    socket.join(`candidate:${candidateId}`);

    socket.emit('candidate:register_ok');
    io.to('admins').emit('admin:session_started', session);
    console.log(`[EXAM] Started: ${reg.name} (${candidateId})`);
  });

  // ── CANDIDATE: progress update ─────────────────────────────────
  socket.on('candidate:progress', ({ candidateId, progress, total }) => {
    const s = activeSessions.get(candidateId);
    if (s) {
      s.progress = progress;
      s.total    = total;
      io.to('admins').emit('admin:session_updated', s);
    }
  });

  // ── CANDIDATE: done ────────────────────────────────────────────
  socket.on('candidate:done', ({ candidateId, score }) => {
    const s = activeSessions.get(candidateId);
    if (s) {
      s.status   = 'done';
      s.score    = score;
      s.progress = s.total;
      io.to('admins').emit('admin:session_updated', s);
      console.log(`[EXAM] Done: ${s.name} Score: ${score}`);
    }
  });

  // ── CANDIDATE: terminated ──────────────────────────────────────
  socket.on('candidate:terminated', ({ candidateId }) => {
    const s = activeSessions.get(candidateId);
    if (s) {
      s.status = 'terminated';
      s.score  = '–';
      io.to('admins').emit('admin:session_updated', s);
      console.log(`[EXAM] Terminated: ${s.name}`);
    }
  });

  // ══════════════════════════════════════════════════════════════
  //  WebRTC SIGNALING
  // ══════════════════════════════════════════════════════════════

  // Candidate → sends offer to all admins
  socket.on('webrtc:offer', ({ candidateId, offer }) => {
    io.to('admins').emit('webrtc:offer', { candidateId, offer });
  });

  // Admin → sends answer to specific candidate
  socket.on('webrtc:answer', ({ candidateId, answer }) => {
    io.to(`candidate:${candidateId}`).emit('webrtc:answer', { answer });
  });

  // Candidate → ICE candidate to admins
  socket.on('webrtc:ice_candidate', ({ candidateId, ice }) => {
    io.to('admins').emit('webrtc:ice_candidate', { candidateId, ice });
  });

  // Admin → ICE candidate to specific candidate
  socket.on('webrtc:ice_to_candidate', ({ candidateId, ice }) => {
    io.to(`candidate:${candidateId}`).emit('webrtc:ice_from_admin', { ice });
  });

  // Admin requests fresh offer from a candidate
  socket.on('webrtc:request_offer', ({ candidateId }) => {
    io.to(`candidate:${candidateId}`).emit('webrtc:request_offer');
  });

  // ── DISCONNECT ─────────────────────────────────────────────────
  socket.on('disconnect', () => {
    adminSockets.delete(socket.id);
    const candidateId = socketToCandidate.get(socket.id);
    if (candidateId) {
      const s = activeSessions.get(candidateId);
      if (s && s.status === 'active') {
        s.status = 'disconnected';
        io.to('admins').emit('admin:session_updated', s);
      }
      socketToCandidate.delete(socket.id);
    }
    console.log(`[-] Disconnected: ${socket.id}`);
  });
});

// ════════════════════════════════════════════════════════════════════
//  HELPERS
// ════════════════════════════════════════════════════════════════════
function generateCandidateId() {
  const prefix = 'TA';
  const year   = new Date().getFullYear();
  const rand   = Math.floor(1000 + Math.random() * 9000);
  return `${prefix}${year}${rand}`;
}

function generatePin() {
  return Math.floor(100000 + Math.random() * 900000).toString();
}

// ════════════════════════════════════════════════════════════════════
//  START
// ════════════════════════════════════════════════════════════════════
const PORT = process.env.PORT || 3000;
httpServer.listen(PORT, () => {
  console.log(`\n🚀 TechAssess Pro Server running on port ${PORT}`);
  console.log(`📋 Admin password: ${ADMIN_PASSWORD}`);
  console.log(`🌐 Health check: http://localhost:${PORT}/api/health\n`);
});

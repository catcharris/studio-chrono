const express = require('express');
const app = express();
const http = require('http').createServer(app);
const io = require('socket.io')(http, {
    pingTimeout: 20000,
    pingInterval: 10000,
    transports: ['websocket', 'polling']
});

app.use(express.static('public'));

app.get('/health', (req, res) => {
    res.status(200).send('OK');
});

// roomId -> { peers: { socketId: { role, clientId, joinedAt } } }
const rooms = {};

function getOtherPeers(roomId, excludeSocketId) {
    if (!rooms[roomId] || !rooms[roomId].peers) return [];
    return Object.entries(rooms[roomId].peers)
        .filter(([id]) => id !== excludeSocketId)
        .map(([id, info]) => ({
            id,
            role: info.role,
            clientId: info.clientId,
            joinedAt: info.joinedAt
        }));
}

function cleanupStaleClientInRoom(roomId, clientId, currentSocketId) {
    if (!clientId || !rooms[roomId] || !rooms[roomId].peers) return;
    for (const [oldSocketId, info] of Object.entries(rooms[roomId].peers)) {
        if (oldSocketId !== currentSocketId && info.clientId === clientId) {
            console.log(`Evicting stale socket ${oldSocketId} for clientId ${clientId} in room ${roomId}`);
            delete rooms[roomId].peers[oldSocketId];
            io.to(roomId).emit('user-disconnected', {
                id: oldSocketId,
                role: info.role,
                clientId: info.clientId,
                replacedBy: currentSocketId
            });
            const oldSock = io.sockets.sockets.get(oldSocketId);
            if (oldSock) {
                oldSock.leave(roomId);
                oldSock.roomId = null;
            }
        }
    }
}

io.on('connection', (socket) => {
    console.log('User connected:', socket.id);

    socket.on('join-room', (payload) => {
        const roomId = typeof payload === 'string' ? payload : payload.roomId;
        const role = (typeof payload === 'object' && payload.role) ? payload.role : 'monitor';
        const clientId = (typeof payload === 'object' && payload.clientId) ? payload.clientId : socket.id;

        if (!roomId) return;

        // 이전 방에 남아있었다면 정리
        if (socket.roomId && socket.roomId !== roomId) {
            socket.leave(socket.roomId);
            if (rooms[socket.roomId] && rooms[socket.roomId].peers) {
                delete rooms[socket.roomId].peers[socket.id];
            }
        }

        socket.join(roomId);
        socket.roomId = roomId;
        socket.role = role;
        socket.clientId = clientId;

        if (!rooms[roomId]) {
            rooms[roomId] = { peers: {} };
        }

        // 같은 기기(clientId)의 이전 좀비 소켓이 남아있으면 즉시 제거!
        cleanupStaleClientInRoom(roomId, clientId, socket.id);

        const alreadyInRoom = !!rooms[roomId].peers[socket.id];
        rooms[roomId].peers[socket.id] = {
            role,
            clientId,
            joinedAt: Date.now()
        };

        console.log(`User ${socket.id} (${role}, client:${clientId}) joined room ${roomId}`);

        // 현재 방에 있는 다른 참가자 목록 전달 (join 직후에는 기존 참가자가 Offer를 보내므로 source: 'join' 표기)
        socket.emit('room-peers', {
            peers: getOtherPeers(roomId, socket.id),
            source: 'join'
        });

        // 기존 참가자들에게 새 입장/재입장 알림 (기존 참가자가 새 Offer 전송)
        socket.to(roomId).emit('user-connected', {
            id: socket.id,
            role,
            clientId,
            isRejoin: alreadyInRoom
        });
    });

    // 백그라운드 복귀 시 현재 방 상태 확인 (소켓이 살아있는 상태에서 WebRTC만 복구할 때)
    socket.on('sync-room', (payload) => {
        const roomId = (payload && payload.roomId) || socket.roomId;
        const role = (payload && payload.role) || socket.role || 'monitor';
        const clientId = (payload && payload.clientId) || socket.clientId || socket.id;

        if (!roomId) return;

        socket.join(roomId);
        socket.roomId = roomId;
        socket.role = role;
        socket.clientId = clientId;

        if (!rooms[roomId]) {
            rooms[roomId] = { peers: {} };
        }

        cleanupStaleClientInRoom(roomId, clientId, socket.id);

        if (!rooms[roomId].peers[socket.id]) {
            rooms[roomId].peers[socket.id] = {
                role,
                clientId,
                joinedAt: Date.now()
            };
        }

        socket.emit('room-peers', {
            peers: getOtherPeers(roomId, socket.id),
            source: 'sync'
        });
    });

    // 특정 피어에게 깨끗한 새 WebRTC Offer 요청 (백그라운드 복귀 / ICE 실패 복구용)
    socket.on('request-offer', (payload) => {
        if (!payload || !payload.target) return;
        io.to(payload.target).emit('request-offer', {
            caller: socket.id,
            role: socket.role,
            clientId: socket.clientId
        });
    });

    socket.on('offer', (payload) => {
        if (!payload || !payload.target) return;
        io.to(payload.target).emit('offer', {
            ...payload,
            caller: socket.id,
            role: socket.role,
            clientId: socket.clientId
        });
    });

    socket.on('answer', (payload) => {
        if (!payload || !payload.target) return;
        io.to(payload.target).emit('answer', {
            ...payload,
            caller: socket.id,
            role: socket.role,
            clientId: socket.clientId
        });
    });

    socket.on('ice-candidate', (incoming) => {
        if (!incoming || !incoming.target) return;
        io.to(incoming.target).emit('ice-candidate', {
            candidate: incoming.candidate,
            sender: socket.id
        });
    });

    // 메시지 및 카메라 전환 이벤트 릴레이
    socket.on('room-event', (payload) => {
        const rId = (payload && payload.roomId) || socket.roomId;
        if (!rId) return;

        socket.join(rId);

        socket.to(rId).emit('room-event', {
            ...payload,
            sender: socket.id,
            senderRole: socket.role
        });
    });

    // 서버 유휴 절전 및 프록시 끊김 방지용 하트비트
    socket.on('heartbeat', () => {
        socket.emit('heartbeat-ack', Date.now());
    });

    socket.on('disconnect', () => {
        console.log('User disconnected:', socket.id);
        const roomId = socket.roomId;
        if (roomId && rooms[roomId] && rooms[roomId].peers) {
            if (rooms[roomId].peers[socket.id]) {
                delete rooms[roomId].peers[socket.id];
                socket.to(roomId).emit('user-disconnected', {
                    id: socket.id,
                    role: socket.role,
                    clientId: socket.clientId
                });
            }
            if (Object.keys(rooms[roomId].peers).length === 0) {
                delete rooms[roomId];
            }
        }
    });
});

const PORT = process.env.PORT || 3000;
http.listen(PORT, "0.0.0.0", () => {
    console.log(`Studio Chrono Server running on port ${PORT}`);
});

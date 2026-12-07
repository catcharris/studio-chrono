const socket = io({
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 800,
    reconnectionDelayMax: 4000,
    timeout: 15000,
    transports: ['websocket', 'polling']
});

// =====================================================
// 0. iOS 사파리 페이지 전체 확대(Pinch/Double-tap Zoom) 100% 원천 차단
// =====================================================
document.addEventListener('gesturestart', e => e.preventDefault(), { passive: false });
document.addEventListener('gesturechange', e => e.preventDefault(), { passive: false });
document.addEventListener('gestureend', e => e.preventDefault(), { passive: false });

document.addEventListener('touchmove', function(e) {
    if (e.touches && e.touches.length > 1) {
        e.preventDefault();
    }
}, { passive: false });

let lastTouchEndTime = 0;
document.addEventListener('touchend', function(e) {
    const now = Date.now();
    if (now - lastTouchEndTime <= 300) {
        e.preventDefault();
    }
    lastTouchEndTime = now;
}, { passive: false });

// =====================================================
// 0-1. 영구 기기 식별자(clientId) & 세션 저장소 관리 (좀비 소켓 차단 & 복구용)
// =====================================================
function getOrCreateClientId() {
    try {
        let id = sessionStorage.getItem('studio_chrono_client_id');
        if (!id) {
            id = 'c_' + Math.random().toString(36).slice(2, 10) + '_' + Date.now().toString(36);
            sessionStorage.setItem('studio_chrono_client_id', id);
        }
        return id;
    } catch (e) {
        return 'c_' + Math.random().toString(36).slice(2, 10);
    }
}

const myClientId = getOrCreateClientId();
const SESSION_STORAGE_KEY = 'studio_chrono_active_session';

function saveActiveSession() {
    if (!isInSession || !roomId) return;
    try {
        sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify({
            roomId,
            role: myRole,
            isRemoteAudioMuted,
            isLocalMicEnabled,
            isLocalCamEnabled,
            isMusicRawMode,
            displayMode: displayMode === 'blackout' ? previousDisplayMode : displayMode,
            isPipVisible,
            savedAt: Date.now()
        }));
    } catch (e) {}
}

function loadSavedSession() {
    try {
        const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        // 6시간 이내 세션만 유효
        if (parsed && parsed.roomId && (Date.now() - (parsed.savedAt || 0) < 6 * 60 * 60 * 1000)) {
            return parsed;
        }
    } catch (e) {}
    return null;
}

// 역할 및 방 상태
let isInSession = false;
let roomId = '';
let myRole = 'master'; // 'master' (지휘자) | 'monitor' (뷰어)
let localStream = null;
let isAcquiringMedia = false;

// 멀티 피어 및 스트림 관리
const peers = {};            // socketId -> RTCPeerConnection
const peerRoles = {};        // socketId -> 'master' | 'monitor'
const peerClientIds = {};    // socketId -> clientId
const peerStreams = {};      // socketId -> MediaStream
const peerTimestamps = {};   // socketId -> last active timestamp
const pendingCandidates = {}; // socketId -> RTCIceCandidateInit[]
const disconnectTimers = {}; // socketId -> setTimeout id
const lastOfferReqAt = {};   // socketId -> timestamp
let knownRoomPeers = [];     // 서버가 알려준 현재 방의 다른 피어들

// 오디오/비디오 상태
let isRemoteAudioMuted = true;
let isLocalMicEnabled = true;
let isLocalCamEnabled = true;
let isMusicRawMode = true;
let currentVideoDeviceId = null;
let currentFacingMode = 'user';

// 뷰어 채널 및 화면 모드
let displayMode = 'stealth'; // 'stealth' | 'video' | 'blackout'
let previousDisplayMode = 'stealth';
let activeViewerChannel = 'master-front';
let isPipVisible = false;
let isSwappedPip = false;

// 비디오 회전 / 배율 상태
let remoteRotation = 0;
let remoteZoom = 1;
let remoteMirrored = false;

// 타이머, WakeLock, Watchdog
let chronoSeconds = 0;
let chronoRunning = true;
let chronoInterval = null;
let wakeLock = null;
let heartbeatInterval = null;
let watchdogInterval = null;
let lastResumeRunAt = 0;

const rtcConfig = {
    iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
        {
            urls: 'turn:openrelay.metered.ca:80',
            username: 'openrelayproject',
            credential: 'openrelayproject'
        },
        {
            urls: 'turn:openrelay.metered.ca:443',
            username: 'openrelayproject',
            credential: 'openrelayproject'
        },
        {
            urls: 'turn:openrelay.metered.ca:443?transport=tcp',
            username: 'openrelayproject',
            credential: 'openrelayproject'
        }
    ]
};

const remoteVideo = document.getElementById('remoteVideo');
const remoteAudio = document.getElementById('remoteAudio');
const localVideo = document.getElementById('localVideo');
const peekVideo = document.getElementById('peekVideo');
const pipBox = document.getElementById('pipBox');

// 페이지 로드 시 직전 세션이 사파리 탭 리로드로 끊겼다면 원터치 복구 버튼 표시
(function checkSavedSessionOnBoot() {
    const saved = loadSavedSession();
    if (saved) {
        const input = document.getElementById('sessionInput');
        if (input) input.value = saved.roomId;
        const btn = document.getElementById('resumeSessionBtn');
        const label = document.getElementById('resumeSessionLabel');
        if (btn && label) {
            label.innerText = `RECONNECT (${saved.role.toUpperCase()})`;
            btn.style.display = 'flex';
        }
    }
})();

// =====================================================
// 0-2. 백그라운드 오디오 세션(MediaSession + 전용 <audio>) 유지
// =====================================================
function updateMediaSession(active) {
    if (!('mediaSession' in navigator)) return;
    try {
        if (active) {
            navigator.mediaSession.metadata = new MediaMetadata({
                title: 'Studio Chrono',
                artist: 'Acoustic Sync',
                album: 'Active Session'
            });
            navigator.mediaSession.playbackState = 'playing';
            // 지원 브라우저에서 탭/앱 전환 시 자동 PiP 전환 지원
            try {
                navigator.mediaSession.setActionHandler('enterpictureinpicture', () => {
                    window.toggleSystemPiP(true);
                });
            } catch (e) {}
        } else {
            navigator.mediaSession.playbackState = 'none';
        }
    } catch (e) {}
}

function syncRemoteAudioElement() {
    if (!remoteAudio) return;

    // 현재 연결된 원격 스트림들 중 가장 최신 스트림의 오디오 트랙을 <audio>에 연결
    const audioTracks = [];
    const orderedIds = Object.keys(peerStreams).sort((a, b) => (peerTimestamps[b] || 0) - (peerTimestamps[a] || 0));
    for (const id of orderedIds) {
        const stream = peerStreams[id];
        if (!stream) continue;
        const liveAudio = stream.getAudioTracks().filter(t => t.readyState === 'live');
        if (liveAudio.length > 0) {
            audioTracks.push(liveAudio[0]);
            break; // 1:1 통화에서 이중 오디오 출력 방지
        }
    }

    if (audioTracks.length > 0) {
        const currentTracks = remoteAudio.srcObject ? remoteAudio.srcObject.getAudioTracks() : [];
        const isSameTrack = currentTracks.length === 1 && currentTracks[0].id === audioTracks[0].id;
        if (!isSameTrack) {
            remoteAudio.srcObject = new MediaStream([audioTracks[0]]);
        }
    } else {
        remoteAudio.srcObject = null;
    }

    applyRemoteAudioState();
}

function unlockMediaOnGesture() {
    if (!isInSession) return;
    if (remoteVideo && remoteVideo.srcObject && remoteVideo.paused) {
        remoteVideo.play().catch(() => {});
    }
    if (localVideo && localVideo.srcObject && localVideo.paused) {
        localVideo.play().catch(() => {});
    }
    if (remoteAudio && !isRemoteAudioMuted && remoteAudio.srcObject && remoteAudio.paused) {
        remoteAudio.play().catch(() => {});
    }
}

document.addEventListener('touchstart', unlockMediaOnGesture, { passive: true });
document.addEventListener('click', unlockMediaOnGesture);

// =====================================================
// 1. 세션 시작 (MASTER vs MONITOR) 및 저장된 세션 즉시 복구
// =====================================================
window.resumeSavedSession = function() {
    const saved = loadSavedSession();
    if (!saved) return;
    document.getElementById('sessionInput').value = saved.roomId;
    window.startSession(saved.role, saved);
};

window.startSession = async function(role, restoredState = null) {
    const inputVal = document.getElementById('sessionInput').value.trim();
    if (!inputVal) return alert('Enter Session Code');

    roomId = inputVal;
    myRole = role;

    if (restoredState) {
        isRemoteAudioMuted = !!restoredState.isRemoteAudioMuted;
        isLocalMicEnabled = restoredState.isLocalMicEnabled !== false;
        isLocalCamEnabled = restoredState.isLocalCamEnabled !== false;
        isMusicRawMode = !!restoredState.isMusicRawMode;
        displayMode = restoredState.displayMode || (myRole === 'master' ? 'stealth' : 'video');
        isPipVisible = !!restoredState.isPipVisible;
        currentFacingMode = 'user';
    } else if (myRole === 'master') {
        isRemoteAudioMuted = true;
        isLocalMicEnabled = true;
        isLocalCamEnabled = true;
        isMusicRawMode = true;
        currentFacingMode = 'user';
        displayMode = 'stealth';
        isPipVisible = false;
    } else {
        isRemoteAudioMuted = false;
        isLocalMicEnabled = true;
        isLocalCamEnabled = true;
        isMusicRawMode = false;
        currentFacingMode = 'user';
        displayMode = 'video';
        isPipVisible = true;
    }

    document.getElementById('lobbyStatus').innerText = 'INITIALIZING...';

    // 사용자 클릭 제스처 안에서 <audio> 요소 언락 시도 (iOS Safari 백그라운드/자동재생 보장)
    if (remoteAudio && !isRemoteAudioMuted) {
        remoteAudio.muted = false;
        remoteAudio.play().catch(() => {});
    }

    try {
        await acquireMediaStream(null, currentFacingMode);
    } catch (err) {
        console.error('Camera error:', err);
        alert('카메라/마이크 권한이 필요합니다.');
        document.getElementById('lobbyStatus').innerText = 'PERMISSION REQUIRED';
        return;
    }

    isInSession = true;
    saveActiveSession();
    updateMediaSession(true);
    await requestWakeLock();

    document.getElementById('lobbyScreen').style.display = 'none';
    document.getElementById('mainScreen').style.display = 'block';

    configureRoleSpecificUI();
    applyRemoteAudioState();
    updateMicUI();
    setLocalCamEnabled(isLocalCamEnabled);
    updateMusicModeUI();
    updatePipButtonUI();
    setDisplayMode(displayMode);
    startTimers();
    setupPeekHoldEvents();
    setupSystemPiPListeners();
    startBackgroundLoops();

    setSyncStatus('connecting', 'WAIT');

    if (!socket.connected) {
        socket.connect();
    } else {
        socket.emit('join-room', { roomId, role: myRole, clientId: myClientId });
    }
};

function configureRoleSpecificUI() {
    const isMaster = (myRole === 'master');

    document.getElementById('masterModeSwitcher').style.display = isMaster ? 'flex' : 'none';

    document.querySelectorAll('.master-only').forEach(el => {
        el.style.display = isMaster ? 'flex' : 'none';
    });

    // 시스템 PiP 지원 여부에 따라 버튼 노출 (iPhone Safari/Chrome/iPad 모두 포함)
    const btnSysPip = document.getElementById('btnSysPip');
    if (btnSysPip) {
        const supportsPiP = !!(
            (remoteVideo && typeof remoteVideo.webkitSetPresentationMode === 'function') ||
            (remoteVideo && typeof remoteVideo.requestPictureInPicture === 'function') ||
            (remoteVideo && typeof remoteVideo.webkitEnterFullscreen === 'function') ||
            document.pictureInPictureEnabled
        );
        btnSysPip.style.display = supportsPiP ? 'flex' : 'none';
    }
}

// =====================================================
// 2. PIP 화면 켜기 / 끄기 & iOS 시스템 백그라운드 PiP
// =====================================================
window.togglePipVisibility = function() {
    isPipVisible = !isPipVisible;
    updatePipButtonUI();
    updateVideoLayout();
    saveActiveSession();
};

function updatePipButtonUI() {
    const btn = document.getElementById('btnPipToggle');
    const label = document.getElementById('labelPip');
    if (isPipVisible) {
        btn.className = 'dock-btn pip-active';
        label.innerText = 'PIP';
    } else {
        btn.className = 'dock-btn';
        label.innerText = 'PIP';
    }
}

window.toggleSystemPiP = async function(forceEnter = false) {
    // 항상 상대방 영상이 플로팅 창으로 뜨도록 스왑 상태 해제
    if (isSwappedPip) {
        isSwappedPip = false;
        updateVideoLayout();
    }

    const remoteStream = (myRole === 'monitor')
        ? (getStreamByRole('master') || getFirstRemoteStream())
        : (getStreamByRole('monitor') || getFirstRemoteStream());

    if (!remoteVideo || !remoteStream) {
        if (!forceEnter) showFloatingMsg('상대방 영상이 연결된 후 사용할 수 있습니다', 2500);
        return;
    }

    assignVideoSrc(remoteVideo, remoteStream);
    try { await remoteVideo.play(); } catch (e) {}

    try {
        // 1) iOS / macOS Safari 전용 직접 PiP 모드
        if (typeof remoteVideo.webkitSupportsPresentationMode === 'function' &&
            remoteVideo.webkitSupportsPresentationMode('picture-in-picture')) {
            const isCurrentlyPiP = remoteVideo.webkitPresentationMode === 'picture-in-picture';
            if (forceEnter && isCurrentlyPiP) return;
            const nextMode = isCurrentlyPiP ? 'inline' : 'picture-in-picture';
            remoteVideo.webkitSetPresentationMode(nextMode);
            if (nextMode === 'picture-in-picture') {
                showFloatingMsg('플로팅 창 켜짐 — 다른 앱을 열어도 영상이 보입니다', 3500);
            }
            return;
        }

        // 2) 표준 Web Picture-in-Picture API (iOS Safari 최신 / Chrome / Android / PC)
        if (document.pictureInPictureEnabled && typeof remoteVideo.requestPictureInPicture === 'function') {
            if (document.pictureInPictureElement) {
                if (!forceEnter) await document.exitPictureInPicture();
            } else {
                await remoteVideo.requestPictureInPicture();
                showFloatingMsg('플로팅 창 켜짐 — 다른 앱을 열어도 영상이 보입니다', 3500);
            }
            return;
        }

        // 3) iPhone Safari 구버전 폴백: 네이티브 전체화면 진입 후 홈 스와이프 시 iOS가 자동 PiP 전환
        if (!forceEnter && typeof remoteVideo.webkitEnterFullscreen === 'function') {
            remoteVideo.webkitEnterFullscreen();
            showFloatingMsg('전체화면에서 홈으로 스와이프하면 PiP로 전환됩니다', 3500);
            return;
        }

        if (!forceEnter) showFloatingMsg('이 브라우저에서는 외부 PiP를 지원하지 않습니다', 2500);
    } catch (e) {
        console.warn('System PiP error:', e);
        // 직접 PiP가 막힌 iOS 버전에서는 네이티브 전체화면(홈 스와이프 시 자동 PiP)으로 폴백
        if (!forceEnter && typeof remoteVideo.webkitEnterFullscreen === 'function') {
            try {
                remoteVideo.webkitEnterFullscreen();
                showFloatingMsg('전체화면에서 홈으로 스와이프하면 PiP로 전환됩니다', 3500);
                return;
            } catch (err) {}
        }
        if (!forceEnter) showFloatingMsg('플로팅 창을 열 수 없습니다 (영상 재생 후 다시 시도)', 2500);
    }
};

let pipListenersBound = false;
function setupSystemPiPListeners() {
    if (pipListenersBound || !remoteVideo) return;
    pipListenersBound = true;

    const btnSysPip = document.getElementById('btnSysPip');

    remoteVideo.addEventListener('webkitpresentationmodechanged', () => {
        const inPiP = remoteVideo.webkitPresentationMode === 'picture-in-picture';
        if (btnSysPip) btnSysPip.classList.toggle('active', inPiP);
        if (!inPiP) {
            remoteVideo.play().catch(() => {});
        }
    });

    remoteVideo.addEventListener('enterpictureinpicture', () => {
        if (btnSysPip) btnSysPip.classList.add('active');
    });

    remoteVideo.addEventListener('leavepictureinpicture', () => {
        if (btnSysPip) btnSysPip.classList.remove('active');
        remoteVideo.play().catch(() => {});
    });
}

// =====================================================
// 3. 카메라 & 오디오 스트림 획득 + 백그라운드 복귀 자동 치유
// =====================================================
function isLocalStreamHealthy() {
    if (!localStream) return false;
    const vTracks = localStream.getVideoTracks();
    const aTracks = localStream.getAudioTracks();
    if (vTracks.length === 0 || aTracks.length === 0) return false;
    if (vTracks.some(t => t.readyState === 'ended')) return false;
    if (aTracks.some(t => t.readyState === 'ended')) return false;
    return true;
}

function isLocalVideoSystemMuted() {
    if (!localStream || !isLocalCamEnabled) return false;
    const vTrack = localStream.getVideoTracks()[0];
    return !!(vTrack && vTrack.muted);
}

async function ensureLocalStreamHealthy(forceRefresh = false) {
    if (isAcquiringMedia) return;
    if (!forceRefresh && isLocalStreamHealthy() && !isLocalVideoSystemMuted()) {
        return;
    }
    try {
        console.log('Reviving local media stream...');
        await acquireMediaStream(currentVideoDeviceId, currentFacingMode);
    } catch (e) {
        console.warn('Local stream revive fallback:', e);
        try {
            currentVideoDeviceId = null;
            await acquireMediaStream(null, currentFacingMode);
        } catch (err) {
            console.warn('Local stream revive failed:', err);
        }
    }
}

async function acquireMediaStream(deviceId = null, facingMode = 'user') {
    if (isAcquiringMedia) return;
    isAcquiringMedia = true;

    try {
        const oldStream = localStream;

        const videoConstraints = deviceId
            ? { deviceId: { exact: deviceId }, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24, max: 30 } }
            : { facingMode: facingMode, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24, max: 30 } };

        const useEchoCancel = !isRemoteAudioMuted || !isMusicRawMode;
        const audioConstraints = {
            echoCancellation: useEchoCancel,
            noiseSuppression: !isMusicRawMode,
            autoGainControl: !isMusicRawMode
        };

        // 기존 트랙을 먼저 정리해야 iOS에서 카메라 하드웨어 점유 충돌이 나지 않음
        if (oldStream) {
            oldStream.getTracks().forEach(t => {
                t.onended = null;
                t.stop();
            });
        }

        try {
            localStream = await navigator.mediaDevices.getUserMedia({
                video: videoConstraints,
                audio: audioConstraints
            });
        } catch (err) {
            localStream = await navigator.mediaDevices.getUserMedia({
                video: true,
                audio: true
            });
        }

        localStream.getAudioTracks().forEach(track => {
            track.enabled = isLocalMicEnabled;
            track.onended = () => {
                if (isInSession && document.visibilityState === 'visible') {
                    setTimeout(() => ensureLocalStreamHealthy(true), 500);
                }
            };
        });

        localStream.getVideoTracks().forEach(track => {
            track.enabled = isLocalCamEnabled;
            track.onended = () => {
                if (isInSession && document.visibilityState === 'visible') {
                    setTimeout(() => ensureLocalStreamHealthy(true), 500);
                }
            };
        });

        const vTrack = localStream.getVideoTracks()[0];
        if (vTrack) {
            const settings = vTrack.getSettings ? vTrack.getSettings() : {};
            currentVideoDeviceId = settings.deviceId || deviceId;
            const isFront = (!deviceId && facingMode === 'user') || (vTrack.label && vTrack.label.toLowerCase().includes('front'));
            localVideo.style.transform = isFront ? 'scaleX(-1)' : 'scaleX(1)';
            if (isLocalCamEnabled) {
                document.getElementById('labelCam').innerText = getShortCamName(vTrack.label, facingMode);
            }
        }

        updateVideoLayout();

        // 연결된 모든 Peer의 송출 트랙을 끊김 없이 교체
        for (const peerId in peers) {
            const pc = peers[peerId];
            if (!pc || pc.signalingState === 'closed') continue;
            const senders = pc.getSenders();

            const newVideoTrack = localStream.getVideoTracks()[0];
            const videoSender = senders.find(s => (s.track && s.track.kind === 'video') || (!s.track && s === senders[0]));
            if (videoSender && newVideoTrack) {
                try { await videoSender.replaceTrack(newVideoTrack); } catch (e) {}
            }

            const newAudioTrack = localStream.getAudioTracks()[0];
            const audioSender = senders.find(s => s.track && s.track.kind === 'audio');
            if (audioSender && newAudioTrack) {
                try { await audioSender.replaceTrack(newAudioTrack); } catch (e) {}
            }
        }
    } finally {
        isAcquiringMedia = false;
    }
}

function getShortCamName(label, facing) {
    if (!label) return facing === 'environment' ? 'REAR' : 'FRONT';
    const lower = label.toLowerCase();
    if (lower.includes('ultra') || lower.includes('초광각') || lower.includes('0.5')) return '0.5x';
    if (lower.includes('back') || lower.includes('후면')) return 'REAR';
    if (lower.includes('front') || lower.includes('전면')) return 'FRONT';
    return 'CAM';
}

// =====================================================
// 4. 화면 배치 로직 (항상 가장 최신/살아있는 스트림 선택!)
// =====================================================
function isPeerConnectionHealthy(id) {
    const pc = peers[id];
    if (!pc) return false;
    return pc.connectionState === 'connected' || pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed';
}

function getStreamByRole(targetRole) {
    const candidates = Object.keys(peerStreams).filter(id => peerRoles[id] === targetRole);
    if (candidates.length === 0) return null;

    // 살아있는(connected) 연결 우선, 그다음 가장 최근 연결 우선!
    candidates.sort((a, b) => {
        const aHealthy = isPeerConnectionHealthy(a) ? 1 : 0;
        const bHealthy = isPeerConnectionHealthy(b) ? 1 : 0;
        if (aHealthy !== bHealthy) return bHealthy - aHealthy;
        return (peerTimestamps[b] || 0) - (peerTimestamps[a] || 0);
    });
    return peerStreams[candidates[0]];
}

function getFirstRemoteStream() {
    const ids = Object.keys(peerStreams);
    if (ids.length === 0) return null;
    ids.sort((a, b) => {
        const aHealthy = isPeerConnectionHealthy(a) ? 1 : 0;
        const bHealthy = isPeerConnectionHealthy(b) ? 1 : 0;
        if (aHealthy !== bHealthy) return bHealthy - aHealthy;
        return (peerTimestamps[b] || 0) - (peerTimestamps[a] || 0);
    });
    return peerStreams[ids[0]];
}

function assignVideoSrc(videoEl, stream) {
    if (!videoEl) return;
    if (videoEl.srcObject !== stream) {
        videoEl.srcObject = stream || null;
    }
    if (stream) {
        videoEl.muted = true; // iOS Safari 자동재생 및 이중 하울링 원천 차단
        if (videoEl.paused) {
            videoEl.play().catch(e => console.warn('play warning:', e));
        }
    }
}

function updateVideoLayout() {
    const masterStream = getStreamByRole('master');
    const monitorStream = getStreamByRole('monitor');
    const anyRemoteStream = getFirstRemoteStream();

    const badgeMaster = document.getElementById('badgeMaster');
    if (badgeMaster) badgeMaster.classList.toggle('live', !!(masterStream || anyRemoteStream));

    // 원격 오디오 요소 동기화
    syncRemoteAudioElement();

    // 1) 마스터 스텔스 타이머 모드
    if (displayMode === 'stealth') {
        if (isPipVisible) {
            pipBox.classList.remove('hidden-pip');
            pipBox.classList.add('stealth-mini');
            const targetPip = monitorStream || anyRemoteStream || localStream;
            assignVideoSrc(localVideo, targetPip);
            localVideo.style.transform = (monitorStream || anyRemoteStream) ? 'scaleX(1)' : 'scaleX(-1)';
            document.getElementById('pipLabel').innerText = (monitorStream || anyRemoteStream) ? 'MON' : 'CAM';
        } else {
            pipBox.classList.add('hidden-pip');
        }
        return;
    }

    // 2) VIEW 모드
    pipBox.classList.remove('stealth-mini');

    if (myRole === 'monitor') {
        const mainTarget = masterStream || anyRemoteStream || null;

        if (!isSwappedPip) {
            assignVideoSrc(remoteVideo, mainTarget);
            assignVideoSrc(localVideo, localStream);
            localVideo.style.transform = 'scaleX(-1)';
            document.getElementById('pipLabel').innerText = 'ME';
        } else {
            assignVideoSrc(remoteVideo, localStream);
            assignVideoSrc(localVideo, mainTarget);
            localVideo.style.transform = 'scaleX(1)';
            document.getElementById('pipLabel').innerText = 'STAGE';
        }

        if (isPipVisible) {
            pipBox.classList.remove('hidden-pip');
        } else {
            pipBox.classList.add('hidden-pip');
        }
    } else {
        const targetRemote = monitorStream || anyRemoteStream || null;

        if (!isSwappedPip) {
            assignVideoSrc(remoteVideo, targetRemote || localStream);
            assignVideoSrc(localVideo, localStream);
            localVideo.style.transform = 'scaleX(-1)';
            document.getElementById('pipLabel').innerText = 'CAM';
        } else {
            assignVideoSrc(remoteVideo, localStream);
            assignVideoSrc(localVideo, targetRemote);
            localVideo.style.transform = 'scaleX(1)';
            document.getElementById('pipLabel').innerText = 'MON';
        }

        if (isPipVisible) {
            pipBox.classList.remove('hidden-pip');
        } else {
            pipBox.classList.add('hidden-pip');
        }
    }
}

// =====================================================
// 5. 무중단 자동 재연결 WebRTC 시그널링 & 좀비 정리
// =====================================================
function cleanupPeer(peerId) {
    if (disconnectTimers[peerId]) {
        clearTimeout(disconnectTimers[peerId]);
        delete disconnectTimers[peerId];
    }
    if (peers[peerId]) {
        try {
            peers[peerId].onicecandidate = null;
            peers[peerId].ontrack = null;
            peers[peerId].onconnectionstatechange = null;
            peers[peerId].oniceconnectionstatechange = null;
            peers[peerId].close();
        } catch (e) {}
        delete peers[peerId];
    }
    delete peerStreams[peerId];
    delete peerRoles[peerId];
    delete peerClientIds[peerId];
    delete peerTimestamps[peerId];
    delete pendingCandidates[peerId];
}

function evictStalePeersByClientOrRole(newSocketId, role, clientId) {
    for (const existingId of Object.keys(peers)) {
        if (existingId === newSocketId) continue;
        const sameClient = clientId && peerClientIds[existingId] === clientId;
        const sameRoleUnhealthy = role && peerRoles[existingId] === role && !isPeerConnectionHealthy(existingId);
        if (sameClient || sameRoleUnhealthy) {
            console.log('Evicting stale peer locally:', existingId);
            cleanupPeer(existingId);
        }
    }
}

async function flushPendingCandidates(peerId, pc) {
    const queue = pendingCandidates[peerId];
    if (!queue || queue.length === 0) return;
    pendingCandidates[peerId] = [];
    for (const candidate of queue) {
        try {
            await pc.addIceCandidate(new RTCIceCandidate(candidate));
        } catch (e) {
            console.warn('Flush ICE candidate warning:', e);
        }
    }
}

async function sendFreshOfferTo(targetUserId, role, clientId) {
    try {
        await ensureLocalStreamHealthy();
        evictStalePeersByClientOrRole(targetUserId, role, clientId);

        if (role) peerRoles[targetUserId] = role;
        if (clientId) peerClientIds[targetUserId] = clientId;
        peerTimestamps[targetUserId] = Date.now();

        setSyncStatus('connecting', 'LINK');

        const pc = createPeerConnection(targetUserId);
        const offer = await pc.createOffer({
            offerToReceiveAudio: true,
            offerToReceiveVideo: true,
            iceRestart: true
        });
        await pc.setLocalDescription(offer);

        socket.emit('offer', {
            target: targetUserId,
            caller: socket.id,
            sdp: pc.localDescription,
            role: myRole,
            clientId: myClientId
        });
    } catch (e) {
        console.error('sendFreshOfferTo error:', e);
    }
}

function requestFreshOfferFrom(peerId, force = false) {
    if (!socket.connected || !peerId) return;
    const now = Date.now();
    if (!force && lastOfferReqAt[peerId] && (now - lastOfferReqAt[peerId] < 3500)) {
        return;
    }
    lastOfferReqAt[peerId] = now;
    setSyncStatus('connecting', 'SYNC...');
    socket.emit('request-offer', {
        target: peerId,
        roomId,
        role: myRole,
        clientId: myClientId
    });
}

// 소켓 재연결 시 자동으로 방에 다시 입장 → 남아있던 상대방과 즉시 자동 재연결!
socket.on('connect', async () => {
    if (isInSession && roomId) {
        console.log('Socket connected/reconnected, re-joining room:', roomId);
        setSyncStatus('connecting', 'SYNC...');
        await ensureLocalStreamHealthy();
        socket.emit('join-room', { roomId, role: myRole, clientId: myClientId });
    }
});

socket.on('disconnect', () => {
    if (isInSession) {
        setSyncStatus('connecting', 'RECON');
    }
});

// 서버로부터 현재 방의 피어 목록 수신 (백그라운드 복귀 / 재입장 시 누락 복구)
socket.on('room-peers', (data) => {
    const peerList = Array.isArray(data) ? data : (data && data.peers ? data.peers : []);
    const source = (data && data.source) ? data.source : 'sync';
    knownRoomPeers = peerList;

    // 서버 목록에 없는 오래된 좀비 피어 정리
    const liveIds = new Set(knownRoomPeers.map(p => p.id));
    for (const existingId of Object.keys(peers)) {
        if (!liveIds.has(existingId)) {
            cleanupPeer(existingId);
        }
    }

    if (knownRoomPeers.length === 0) {
        setSyncStatus('connecting', 'WAIT');
        updateVideoLayout();
        return;
    }

    for (const peer of knownRoomPeers) {
        peerRoles[peer.id] = peer.role;
        peerClientIds[peer.id] = peer.clientId;
    }

    // join 직후에는 기존 참가자가 user-connected를 받고 Offer를 즉시 보내므로 중복 요청 방지!
    // sync(백그라운드 복귀/수동 새로고침)일 때만 끊긴 피어에게 즉시 Offer 요청
    if (source === 'sync') {
        for (const peer of knownRoomPeers) {
            const pc = peers[peer.id];
            const stream = peerStreams[peer.id];
            const hasLiveTrack = stream && stream.getTracks().some(t => t.readyState === 'live');
            if (!pc || !isPeerConnectionHealthy(peer.id) || !hasLiveTrack) {
                requestFreshOfferFrom(peer.id);
            }
        }
    }
});

// 상대방이 방에 새로 들어왔거나 백그라운드에서 재접속했을 때 -> 즉시 새 Offer 전송!
socket.on('user-connected', async (peerInfo) => {
    if (!isInSession) return;
    const userId = typeof peerInfo === 'string' ? peerInfo : peerInfo.id;
    const role = (typeof peerInfo === 'object' && peerInfo.role) ? peerInfo.role : 'monitor';
    const clientId = (typeof peerInfo === 'object' && peerInfo.clientId) ? peerInfo.clientId : null;

    if (userId === socket.id) return;

    // knownRoomPeers 갱신
    knownRoomPeers = knownRoomPeers.filter(p => p.id !== userId && (!clientId || p.clientId !== clientId));
    knownRoomPeers.push({ id: userId, role, clientId });

    await sendFreshOfferTo(userId, role, clientId);
});

// 상대방이 백그라운드 복귀 후 깨끗한 재연결(Offer)을 요청했을 때
socket.on('request-offer', async (payload) => {
    if (!isInSession || !payload || !payload.caller || payload.caller === socket.id) return;
    console.log('Received request-offer from:', payload.caller);
    await sendFreshOfferTo(payload.caller, payload.role, payload.clientId);
});

socket.on('offer', async (payload) => {
    if (!isInSession || !payload || !payload.caller) return;
    try {
        await ensureLocalStreamHealthy();
        evictStalePeersByClientOrRole(payload.caller, payload.role, payload.clientId);

        if (payload.role) peerRoles[payload.caller] = payload.role;
        if (payload.clientId) peerClientIds[payload.caller] = payload.clientId;
        peerTimestamps[payload.caller] = Date.now();

        // knownRoomPeers에 없으면 추가
        if (!knownRoomPeers.some(p => p.id === payload.caller)) {
            knownRoomPeers.push({ id: payload.caller, role: payload.role, clientId: payload.clientId });
        }

        const pc = createPeerConnection(payload.caller);
        await pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
        await flushPendingCandidates(payload.caller, pc);

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);

        socket.emit('answer', {
            target: payload.caller,
            caller: socket.id,
            sdp: pc.localDescription,
            role: myRole,
            clientId: myClientId
        });
    } catch (e) {
        console.error('Offer handling error:', e);
    }
});

socket.on('answer', async (payload) => {
    if (!isInSession || !payload || !payload.caller) return;
    try {
        if (payload.role) peerRoles[payload.caller] = payload.role;
        if (payload.clientId) peerClientIds[payload.caller] = payload.clientId;
        peerTimestamps[payload.caller] = Date.now();

        const pc = peers[payload.caller];
        if (pc && pc.signalingState === 'have-local-offer') {
            await pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
            await flushPendingCandidates(payload.caller, pc);
            setSyncStatus('online', 'SYNC');
        }
    } catch (e) {
        console.error('Answer handling error:', e);
    }
});

socket.on('ice-candidate', async (incoming) => {
    if (!incoming || !incoming.sender || !incoming.candidate) return;
    const pc = peers[incoming.sender];
    if (pc && pc.remoteDescription && pc.remoteDescription.type) {
        try {
            await pc.addIceCandidate(new RTCIceCandidate(incoming.candidate));
        } catch (e) {
            console.warn('ICE add warning:', e);
        }
    } else {
        // remoteDescription 설정 전에 먼저 도착한 후보들은 버리지 않고 버퍼링!
        if (!pendingCandidates[incoming.sender]) {
            pendingCandidates[incoming.sender] = [];
        }
        pendingCandidates[incoming.sender].push(incoming.candidate);
    }
});

socket.on('user-disconnected', (data) => {
    const peerId = typeof data === 'string' ? data : data.id;
    knownRoomPeers = knownRoomPeers.filter(p => p.id !== peerId);
    cleanupPeer(peerId);

    if (Object.keys(peerStreams).length === 0) {
        setSyncStatus('connecting', 'WAIT');
    }
    updateVideoLayout();
});

function createPeerConnection(targetUserId) {
    if (disconnectTimers[targetUserId]) {
        clearTimeout(disconnectTimers[targetUserId]);
        delete disconnectTimers[targetUserId];
    }
    if (peers[targetUserId]) {
        try {
            peers[targetUserId].onicecandidate = null;
            peers[targetUserId].ontrack = null;
            peers[targetUserId].onconnectionstatechange = null;
            peers[targetUserId].oniceconnectionstatechange = null;
            peers[targetUserId].close();
        } catch (e) {}
    }

    const pc = new RTCPeerConnection(rtcConfig);
    peers[targetUserId] = pc;
    peerTimestamps[targetUserId] = Date.now();
    if (!pendingCandidates[targetUserId]) {
        pendingCandidates[targetUserId] = [];
    }

    pc.onicecandidate = (event) => {
        if (event.candidate) {
            socket.emit('ice-candidate', {
                target: targetUserId,
                candidate: event.candidate
            });
        }
    };

    pc.ontrack = (event) => {
        let stream = (event.streams && event.streams[0]) ? event.streams[0] : peerStreams[targetUserId];
        if (!stream) {
            stream = new MediaStream();
        }
        if (event.track && !stream.getTracks().some(t => t.id === event.track.id)) {
            stream.addTrack(event.track);
        }

        peerStreams[targetUserId] = stream;
        peerTimestamps[targetUserId] = Date.now();

        setSyncStatus('online', 'SYNC');
        updateVideoLayout();
    };

    const handleStateCheck = () => {
        const cState = pc.connectionState;
        const iState = pc.iceConnectionState;

        if (cState === 'connected' || iState === 'connected' || iState === 'completed') {
            if (disconnectTimers[targetUserId]) {
                clearTimeout(disconnectTimers[targetUserId]);
                delete disconnectTimers[targetUserId];
            }
            setSyncStatus('online', 'SYNC');
            updateVideoLayout();
        } else if (cState === 'disconnected' || iState === 'disconnected') {
            // 일시적 끊김(백그라운드 전환/네트워크 흔들림)에서는 바로 삭제하지 않고 3초 뒤 자동 복구 시도!
            setSyncStatus('connecting', 'RECON');
            if (!disconnectTimers[targetUserId]) {
                disconnectTimers[targetUserId] = setTimeout(() => {
                    delete disconnectTimers[targetUserId];
                    if (peers[targetUserId] === pc && !isPeerConnectionHealthy(targetUserId)) {
                        if (document.visibilityState === 'visible' && socket.connected) {
                            requestFreshOfferFrom(targetUserId);
                        }
                    }
                }, 3000);
            }
        } else if (cState === 'failed' || iState === 'failed') {
            setSyncStatus('connecting', 'RECON');
            if (document.visibilityState === 'visible' && socket.connected) {
                requestFreshOfferFrom(targetUserId);
            }
        }
    };

    pc.onconnectionstatechange = handleStateCheck;
    pc.oniceconnectionstatechange = handleStateCheck;

    if (localStream) {
        localStream.getTracks().forEach(track => {
            pc.addTrack(track, localStream);
        });
    }

    return pc;
}

// =====================================================
// 5-1. 사파리 백그라운드 복귀 & 수동/자동 연결 복구 엔진
// =====================================================
async function handleAppResume(reason = 'visibility') {
    if (!isInSession || !roomId) return;

    const now = Date.now();
    if (reason !== 'manual' && now - lastResumeRunAt < 900) return;
    lastResumeRunAt = now;

    console.log('App resume triggered by:', reason);
    requestWakeLock();
    updateMediaSession(true);

    // iOS Safari가 카메라/오디오 하드웨어를 복구할 짧은 여유 시간 확보
    await new Promise(r => setTimeout(r, 350));

    // 1) 백그라운드 동안 멈추거나 종료된 내 카메라/마이크 트랙 자동 복구
    await ensureLocalStreamHealthy(reason === 'manual');

    // 2) 일시정지된 비디오/오디오 요소 강제 재생 복구
    if (remoteVideo && remoteVideo.srcObject) {
        remoteVideo.muted = true;
        remoteVideo.play().catch(() => {});
    }
    if (localVideo && localVideo.srcObject) {
        localVideo.muted = true;
        localVideo.play().catch(() => {});
    }
    if (remoteAudio && !isRemoteAudioMuted && remoteAudio.srcObject) {
        remoteAudio.muted = false;
        remoteAudio.play().catch(() => {});
    }

    // 3) 소켓이 끊겼다면 재접속 (connect 핸들러가 자동으로 join-room 수행)
    if (!socket.connected) {
        setSyncStatus('connecting', 'RECON');
        socket.connect();
        return;
    }

    // 4) 소켓이 살아있다면 서버에 방 동기화 요청 -> 끊긴 WebRTC 즉시 재협상!
    socket.emit('sync-room', { roomId, role: myRole, clientId: myClientId });

    // 수동 새로고침이거나 기존 피어가 있으면 즉시 새 Offer 요청
    if (reason === 'manual') {
        for (const peer of knownRoomPeers) {
            requestFreshOfferFrom(peer.id, true);
        }
    }
}

window.manualReconnect = async function() {
    if (!isInSession) return;
    showFloatingMsg('연결 재동기화 중...', 2000);
    await handleAppResume('manual');
};

document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
        handleAppResume('visibility');
    } else if (isInSession) {
        // 백그라운드 진입 시 세션 상태 저장
        saveActiveSession();
    }
});

window.addEventListener('pageshow', (event) => {
    if (isInSession && (event.persisted || document.visibilityState === 'visible')) {
        handleAppResume('pageshow');
    }
});

window.addEventListener('focus', () => {
    if (isInSession) {
        handleAppResume('focus');
    }
});

window.addEventListener('online', () => {
    if (isInSession) {
        handleAppResume('online');
    }
});

function startBackgroundLoops() {
    if (heartbeatInterval) clearInterval(heartbeatInterval);
    if (watchdogInterval) clearInterval(watchdogInterval);

    // 15초마다 하트비트 전송 (Render 서버 및 프록시 유휴 끊김 방지)
    heartbeatInterval = setInterval(() => {
        if (isInSession && socket.connected) {
            socket.emit('heartbeat');
        }
    }, 15000);

    // 5초마다 연결 상태 감시 & 자동 복구 워치독
    watchdogInterval = setInterval(() => {
        if (!isInSession || !roomId) return;

        if (!socket.connected) {
            setSyncStatus('connecting', 'RECON');
            socket.connect();
            return;
        }

        if (document.visibilityState === 'visible') {
            // 1) 내 카메라/마이크 트랙이 죽었다면 복구
            if (!isLocalStreamHealthy()) {
                ensureLocalStreamHealthy(true);
            }

            // 2) 영상/오디오가 멈춰있으면 재생
            if (remoteVideo && remoteVideo.srcObject && remoteVideo.paused) {
                remoteVideo.play().catch(() => {});
            }
            if (remoteAudio && !isRemoteAudioMuted && remoteAudio.srcObject && remoteAudio.paused) {
                remoteAudio.play().catch(() => {});
            }

            // 3) 방에 상대방이 있는데 WebRTC가 죽어있으면 자동 재연결
            for (const peer of knownRoomPeers) {
                if (!isPeerConnectionHealthy(peer.id)) {
                    const lastReq = lastOfferReqAt[peer.id] || 0;
                    if (Date.now() - lastReq > 6000) {
                        requestFreshOfferFrom(peer.id);
                    }
                }
            }
        }
    }, 5000);
}

// =====================================================
// 6. 카메라 센서 선택 모달 (카메라 끄기 OFF 포함!)
// =====================================================
function setLocalCamEnabled(enabled) {
    isLocalCamEnabled = enabled;
    if (localStream) {
        localStream.getVideoTracks().forEach(track => {
            track.enabled = isLocalCamEnabled;
        });
    }
    const btnCam = document.getElementById('btnCam');
    const labelCam = document.getElementById('labelCam');
    if (!isLocalCamEnabled) {
        if (btnCam) btnCam.className = 'dock-btn mic-off';
        if (labelCam) labelCam.innerText = 'OFF';
    } else {
        if (btnCam) btnCam.className = 'dock-btn';
        const vTrack = localStream ? localStream.getVideoTracks()[0] : null;
        if (labelCam) labelCam.innerText = getShortCamName(vTrack ? vTrack.label : '', currentFacingMode);
    }
    saveActiveSession();
}

window.openCamModal = async function() {
    const modal = document.getElementById('camModal');
    const container = document.getElementById('camListContainer');
    container.innerHTML = '';

    try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const videoDevices = devices.filter(d => d.kind === 'videoinput');

        let ultraWideDev = null;
        const externalDevs = [];

        videoDevices.forEach(dev => {
            const l = (dev.label || '').toLowerCase();
            if (l.includes('ultra') || l.includes('초광각') || l.includes('0.5')) {
                if (!ultraWideDev) ultraWideDev = dev;
            } else if (l.includes('insta360') || l.includes('x5') || l.includes('usb') || l.includes('external') || l.includes('외장')) {
                externalDevs.push(dev);
            }
        });

        // 1) 전면 카메라 (Front)
        const isFrontSel = isLocalCamEnabled && (currentFacingMode === 'user' && !currentVideoDeviceId);
        const btnFront = document.createElement('button');
        btnFront.className = 'cam-item' + (isFrontSel ? ' selected' : '');
        btnFront.innerHTML = `<span>전면 카메라 (Front)</span><span>${isFrontSel ? '● FRONT' : 'FRONT'}</span>`;
        btnFront.onclick = async () => {
            currentFacingMode = 'user';
            currentVideoDeviceId = null;
            isLocalCamEnabled = true;
            closeCamModal();
            await acquireMediaStream(null, 'user');
            setLocalCamEnabled(true);
        };
        container.appendChild(btnFront);

        // 2) 후면 카메라 (Rear 1x)
        const isRearSel = isLocalCamEnabled && (currentFacingMode === 'environment' && !currentVideoDeviceId);
        const btnRear = document.createElement('button');
        btnRear.className = 'cam-item' + (isRearSel ? ' selected' : '');
        btnRear.innerHTML = `<span>후면 카메라 (Rear 1x)</span><span>${isRearSel ? '● REAR 1x' : 'REAR 1x'}</span>`;
        btnRear.onclick = async () => {
            currentFacingMode = 'environment';
            currentVideoDeviceId = null;
            isLocalCamEnabled = true;
            closeCamModal();
            await acquireMediaStream(null, 'environment');
            setLocalCamEnabled(true);
        };
        container.appendChild(btnRear);

        // 3) 후면 초광각 (Wide 0.5x)
        if (ultraWideDev) {
            const isUltraSel = isLocalCamEnabled && (currentVideoDeviceId === ultraWideDev.deviceId);
            const btnUltra = document.createElement('button');
            btnUltra.className = 'cam-item' + (isUltraSel ? ' selected' : '');
            btnUltra.innerHTML = `<span>후면 초광각 (Wide 0.5x)</span><span>${isUltraSel ? '● WIDE 0.5x' : 'WIDE 0.5x'}</span>`;
            btnUltra.onclick = async () => {
                currentFacingMode = 'environment';
                currentVideoDeviceId = ultraWideDev.deviceId;
                isLocalCamEnabled = true;
                closeCamModal();
                await acquireMediaStream(ultraWideDev.deviceId, 'environment');
                setLocalCamEnabled(true);
            };
            container.appendChild(btnUltra);
        }

        // 4) 외장 카메라
        externalDevs.forEach((dev) => {
            const isExtSel = isLocalCamEnabled && (currentVideoDeviceId === dev.deviceId);
            const btnExt = document.createElement('button');
            btnExt.className = 'cam-item' + (isExtSel ? ' selected' : '');
            btnExt.innerHTML = `<span>외장 카메라 (${dev.label})</span><span>${isExtSel ? '● EXT' : 'EXT'}</span>`;
            btnExt.onclick = async () => {
                currentVideoDeviceId = dev.deviceId;
                isLocalCamEnabled = true;
                closeCamModal();
                await acquireMediaStream(dev.deviceId, null);
                setLocalCamEnabled(true);
            };
            container.appendChild(btnExt);
        });

        // 5) 카메라 끄기 (Video OFF)
        const isOffSel = !isLocalCamEnabled;
        const btnOff = document.createElement('button');
        btnOff.className = 'cam-item' + (isOffSel ? ' selected' : '');
        btnOff.style.borderColor = isOffSel ? '#f59e0b' : '#2e2e38';
        btnOff.style.color = isOffSel ? '#fbbf24' : '#f87171';
        btnOff.innerHTML = `<span>카메라 끄기 (Video OFF)</span><span>${isOffSel ? '● OFF' : 'OFF'}</span>`;
        btnOff.onclick = () => {
            setLocalCamEnabled(false);
            closeCamModal();
            showFloatingMsg('내 카메라가 꺼졌습니다 (오디오만 유지)');
        };
        container.appendChild(btnOff);
    } catch (e) {
        console.error('Device enumeration error:', e);
    }

    modal.style.display = 'flex';
};

window.closeCamModal = function() {
    document.getElementById('camModal').style.display = 'none';
};

// =====================================================
// 7. 뷰어(MONITOR) 상단 카메라 전환 (지휘자 / 합창단)
// =====================================================
window.selectViewerChannel = function(channel) {
    activeViewerChannel = channel;

    ['chMasterFront', 'chMasterRear'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.classList.remove('active');
    });

    if (channel === 'master-front') {
        document.getElementById('chMasterFront').classList.add('active');
        socket.emit('room-event', { roomId, type: 'set-master-cam', mode: 'front' });
        updateVideoLayout();
        showFloatingMsg('지휘자 (전면) 뷰');
    } else if (channel === 'master-rear') {
        document.getElementById('chMasterRear').classList.add('active');
        socket.emit('room-event', { roomId, type: 'set-master-cam', mode: 'rear-wide' });
        updateVideoLayout();
        showFloatingMsg('합창단 (후면) 뷰');
    }
};

// =====================================================
// 8. 깔끔한 비디오 회전 / 배율 / 반전
// =====================================================
window.rotateRemoteVideo = function() {
    remoteRotation = (remoteRotation + 90) % 360;
    applyVideoTransform();
};

window.zoomRemoteVideo = function() {
    const levels = [1, 1.4, 1.8, 2.2];
    const nextIdx = (levels.indexOf(remoteZoom) + 1) % levels.length;
    remoteZoom = levels[nextIdx];
    document.getElementById('zoomBtn').innerText = remoteZoom + 'x';
    applyVideoTransform();
};

window.mirrorRemoteVideo = function() {
    remoteMirrored = !remoteMirrored;
    applyVideoTransform();
};

function applyVideoTransform() {
    const scaleX = remoteMirrored ? -remoteZoom : remoteZoom;
    const scaleY = remoteZoom;
    remoteVideo.style.transform = `rotate(${remoteRotation}deg) scale(${scaleX}, ${scaleY})`;
}

// =====================================================
// 9. 절대 안전 오디오 제어 (백그라운드 유지 & 하울링 원천 차단)
// =====================================================
window.toggleRemoteAudio = async function() {
    isRemoteAudioMuted = !isRemoteAudioMuted;
    applyRemoteAudioState();
    saveActiveSession();

    if (localStream) {
        const audioTrack = localStream.getAudioTracks()[0];
        if (audioTrack && audioTrack.applyConstraints) {
            try {
                await audioTrack.applyConstraints({
                    echoCancellation: !isRemoteAudioMuted || !isMusicRawMode,
                    noiseSuppression: !isRemoteAudioMuted || !isMusicRawMode
                });
            } catch (e) {}
        }
    }
};

function applyRemoteAudioState() {
    // video 태그는 항상 muted=true (이중 출력 하울링 방지 + iOS 자동재생 보장)
    remoteVideo.muted = true;
    localVideo.muted = true;
    peekVideo.muted = true;

    // 1차 안전장치: 모든 원격 오디오 트랙 활성/비활성
    for (const id in peerStreams) {
        peerStreams[id].getAudioTracks().forEach(track => {
            track.enabled = !isRemoteAudioMuted;
        });
    }

    // 2차 안전장치: 전용 <audio> 요소 제어 (백그라운드 재생 지원 + MUTE 시 100% 무음)
    if (remoteAudio) {
        remoteAudio.muted = isRemoteAudioMuted;
        remoteAudio.volume = isRemoteAudioMuted ? 0 : 1.0;
        if (isRemoteAudioMuted) {
            try { remoteAudio.pause(); } catch (e) {}
        } else if (remoteAudio.srcObject) {
            remoteAudio.play().catch(e => console.warn('remoteAudio play warning:', e));
        }
    }

    const btn = document.getElementById('btnSpeaker');
    const icon = document.getElementById('iconSpeaker');
    const label = document.getElementById('labelSpeaker');

    if (isRemoteAudioMuted) {
        btn.className = 'dock-btn safe-muted';
        icon.innerText = 'volume_off';
        label.innerText = 'MUTE';
    } else {
        btn.className = 'dock-btn live-warn';
        icon.innerText = 'volume_up';
        label.innerText = 'SPK';
    }
}

window.toggleLocalMic = function() {
    isLocalMicEnabled = !isLocalMicEnabled;
    if (localStream) {
        localStream.getAudioTracks().forEach(track => {
            track.enabled = isLocalMicEnabled;
        });
    }
    updateMicUI();
    saveActiveSession();
};

function updateMicUI() {
    const btn = document.getElementById('btnMic');
    const icon = document.getElementById('iconMic');
    const label = document.getElementById('labelMic');

    if (isLocalMicEnabled) {
        btn.className = 'dock-btn';
        icon.innerText = 'mic';
        label.innerText = 'MIC';
    } else {
        btn.className = 'dock-btn mic-off';
        icon.innerText = 'mic_off';
        label.innerText = 'OFF';
    }
}

window.toggleMusicAudioMode = async function() {
    isMusicRawMode = !isMusicRawMode;
    updateMusicModeUI();
    saveActiveSession();
    await acquireMediaStream(currentVideoDeviceId, currentFacingMode);
};

function updateMusicModeUI() {
    const btn = document.getElementById('btnMusicMode');
    const label = document.getElementById('labelMusicMode');
    label.innerText = isMusicRawMode ? 'RAW' : 'STD';
    btn.className = isMusicRawMode ? 'dock-btn master-only pip-active' : 'dock-btn master-only';
}

// =====================================================
// 10. 스텔스 화면 모드 전환 (TIMER / VIEW / DIM)
// =====================================================
window.setDisplayMode = function(mode) {
    if (mode !== 'blackout') {
        previousDisplayMode = mode;
    }
    displayMode = mode;
    saveActiveSession();

    const stealthDeck = document.getElementById('stealthDeck');
    const blackoutOverlay = document.getElementById('blackoutOverlay');
    const viewerTools = document.getElementById('viewerTools');
    const channelBar = document.getElementById('channelBar');

    document.getElementById('btnStealthMode').classList.toggle('active', mode === 'stealth');
    document.getElementById('btnVideoMode').classList.toggle('active', mode === 'video');
    document.getElementById('btnBlackoutMode').classList.toggle('active', mode === 'blackout');

    if (mode === 'stealth') {
        stealthDeck.style.display = 'flex';
        blackoutOverlay.style.display = 'none';
        viewerTools.style.display = 'none';
        channelBar.style.display = 'none';
        updateVideoLayout();
    } else if (mode === 'video') {
        stealthDeck.style.display = 'none';
        blackoutOverlay.style.display = 'none';
        viewerTools.style.display = 'flex';
        channelBar.style.display = (myRole === 'monitor') ? 'flex' : 'none';
        updateVideoLayout();
    } else if (mode === 'blackout') {
        blackoutOverlay.style.display = 'flex';
    }
};

let peekEventsBound = false;
function setupPeekHoldEvents() {
    if (peekEventsBound) return;
    peekEventsBound = true;

    const timerEl = document.getElementById('elapsedTimer');
    const peekOverlay = document.getElementById('peekOverlay');

    const showPeek = (e) => {
        if (e.cancelable) e.preventDefault();
        const monitorStream = getStreamByRole('monitor') || getFirstRemoteStream();
        assignVideoSrc(peekVideo, monitorStream || localStream);
        peekOverlay.style.display = 'flex';
    };
    const hidePeek = () => {
        peekOverlay.style.display = 'none';
    };

    timerEl.addEventListener('touchstart', showPeek, { passive: false });
    timerEl.addEventListener('touchend', hidePeek);
    timerEl.addEventListener('touchcancel', hidePeek);
    timerEl.addEventListener('mousedown', showPeek);
    window.addEventListener('mouseup', hidePeek);
}

window.handleBlackoutTap = function(e) {
    if (e && e.cancelable) e.preventDefault();
    if (e && e.stopPropagation) e.stopPropagation();
    setDisplayMode(previousDisplayMode || (myRole === 'monitor' ? 'video' : 'stealth'));
};

window.swapMainAndPip = function() {
    if (displayMode === 'stealth') return;
    isSwappedPip = !isSwappedPip;
    updateVideoLayout();
};

function setSyncStatus(state, text) {
    document.getElementById('syncDot').className = 'sync-dot ' + state;
    document.getElementById('syncText').innerText = text;
}

// =====================================================
// 11. 무음 메모 & 원격 렌즈 전환
// =====================================================
window.toggleNotePopup = function() {
    const popup = document.getElementById('notePopup');
    const isVisible = popup.style.display === 'flex';
    popup.style.display = isVisible ? 'none' : 'flex';
    if (!isVisible) document.getElementById('noteInput').focus();
};

window.sendNote = function() {
    const input = document.getElementById('noteInput');
    const msg = input.value.trim();
    if (!msg) return;

    if (roomId) {
        socket.emit('room-event', { roomId, type: 'note', data: msg });
    }
    displayIncomingNote(msg);
    input.value = '';
    document.getElementById('notePopup').style.display = 'none';
};

socket.on('room-event', async (payload) => {
    if (payload.type === 'note') {
        displayIncomingNote(payload.data);
    } else if (payload.type === 'set-master-cam' && myRole === 'master') {
        if (payload.mode === 'front') {
            currentFacingMode = 'user';
            currentVideoDeviceId = null;
            isLocalCamEnabled = true;
            await acquireMediaStream(null, 'user');
            setLocalCamEnabled(true);
        } else if (payload.mode === 'rear-wide') {
            const ultraWideId = await findUltraWideRearDeviceId();
            currentFacingMode = 'environment';
            currentVideoDeviceId = ultraWideId;
            isLocalCamEnabled = true;
            await acquireMediaStream(ultraWideId, 'environment');
            setLocalCamEnabled(true);
        }
    }
});

async function findUltraWideRearDeviceId() {
    try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const videoDevices = devices.filter(d => d.kind === 'videoinput');
        const ultra = videoDevices.find(d => {
            const l = (d.label || '').toLowerCase();
            return l.includes('ultra') || l.includes('초광각') || l.includes('0.5');
        });
        return ultra ? ultra.deviceId : null;
    } catch (e) {
        return null;
    }
}

function displayIncomingNote(msg) {
    const noteBar = document.getElementById('stealthNoteBar');
    const noteText = document.getElementById('stealthNoteText');
    if (noteText) noteText.innerText = msg;

    if (noteBar) {
        noteBar.classList.add('new-msg');
        setTimeout(() => noteBar.classList.remove('new-msg'), 6000);
    }

    showFloatingMsg('💬 ' + msg, 10000);
}

let floatingTimer = null;
function showFloatingMsg(msg, duration = 4000) {
    const el = document.getElementById('floatingMsg');
    if (!el) return;
    el.innerText = msg;
    el.style.display = 'block';
    el.onclick = () => { el.style.display = 'none'; };
    clearTimeout(floatingTimer);
    floatingTimer = setTimeout(() => {
        el.style.display = 'none';
    }, duration);
}

// =====================================================
// 12. 리허설 타이머 & WakeLock
// =====================================================
function startTimers() {
    if (chronoInterval) clearInterval(chronoInterval);
    chronoInterval = setInterval(() => {
        const now = new Date();
        document.getElementById('realClock').innerText = now.toTimeString().split(' ')[0];

        if (chronoRunning) {
            chronoSeconds++;
            const mins = String(Math.floor(chronoSeconds / 60)).padStart(2, '0');
            const secs = String(chronoSeconds % 60).padStart(2, '0');
            document.getElementById('elapsedTimer').innerText = `${mins}:${secs}`;
        }
    }, 1000);
}

window.toggleChrono = function() {
    chronoRunning = !chronoRunning;
    document.getElementById('chronoToggleBtn').innerText = chronoRunning ? 'PAUSE' : 'RESUME';
};

window.resetChrono = function() {
    chronoSeconds = 0;
    document.getElementById('elapsedTimer').innerText = '00:00';
};

async function requestWakeLock() {
    if ('wakeLock' in navigator) {
        try {
            wakeLock = await navigator.wakeLock.request('screen');
        } catch (e) {}
    }
}

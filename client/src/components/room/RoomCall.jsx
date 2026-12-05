import { Maximize2, Mic, MicOff, Minimize2, MonitorUp, Phone, PhoneOff, Video, VideoOff } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MeetingWebRTCManager } from "../../services/meetingWebRTC";
import { getSocket } from "../../services/socket";

const emptyCall = { active: false, startedBy: null, participants: [] };

function emitCall(event) {
  const socket = getSocket();
  if (!socket.connected) return Promise.resolve({ ok: false, error: "Room connection lost. Try again." });
  return new Promise((resolve) => {
    socket.timeout(10000).emit(event, {}, (error, ack) => {
      resolve(error ? { ok: false, error: "Call request timed out. Try again." } : ack ?? { ok: false, error: "No response from server" });
    });
  });
}

function CallTile({ tile, expanded, onExpand }) {
  const videoRef = useRef(null);
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.srcObject = tile.stream ?? null;
    if (tile.stream) void video.play().catch(() => {});
    return () => { video.srcObject = null; };
  }, [tile.stream]);
  return <div className={`ds-room-call-tile ${expanded ? "expanded" : ""}`}>
    <video ref={videoRef} autoPlay playsInline muted={tile.isYou} hidden={!tile.stream || tile.isCameraOff} aria-label={`${tile.name} video`} />
    {(!tile.stream || tile.isCameraOff) && <div className="ds-room-call-placeholder"><VideoOff size={24} aria-hidden="true" /></div>}
    <div className="ds-room-call-tile-footer"><span>{tile.name}{tile.isMuted ? " · muted" : ""}</span><button type="button" onClick={onExpand} aria-label={expanded ? `Collapse ${tile.name} video` : `Expand ${tile.name} video`} title={expanded ? "Collapse video" : "Expand video"}>{expanded ? <Minimize2 size={18} /> : <Maximize2 size={18} />}</button></div>
  </div>;
}

export function RoomCall({ room, participantId, requestCount }) {
  const [call, setCall] = useState(emptyCall);
  const [joined, setJoined] = useState(false);
  const [localStream, setLocalStream] = useState(null);
  const [remoteStreams, setRemoteStreams] = useState({});
  const [remoteMedia, setRemoteMedia] = useState({});
  const [isMuted, setIsMuted] = useState(false);
  const [isCameraOff, setIsCameraOff] = useState(false);
  const [isScreenSharing, setIsScreenSharing] = useState(false);
  const [expandedId, setExpandedId] = useState(null);
  const [minimized, setMinimized] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const managerRef = useRef(new MeetingWebRTCManager());
  const localStreamRef = useRef(null);
  const screenStreamRef = useRef(null);
  const joinedRef = useRef(false);
  const callRef = useRef(emptyCall);

  const stopMedia = useCallback((resetUi = true) => {
    managerRef.current.dispose();
    localStreamRef.current?.getTracks().forEach((track) => track.stop());
    screenStreamRef.current?.getTracks().forEach((track) => track.stop());
    localStreamRef.current = null;
    screenStreamRef.current = null;
    joinedRef.current = false;
    if (!resetUi) return;
    setJoined(false);
    setLocalStream(null);
    setRemoteStreams({});
    setRemoteMedia({});
    setIsMuted(false);
    setIsCameraOff(false);
    setIsScreenSharing(false);
    setExpandedId(null);
  }, []);

  useEffect(() => {
    const socket = getSocket();
    const onState = (next) => {
      callRef.current = next;
      setCall(next);
      if (!next.active || !next.participants.includes(participantId)) {
        if (joinedRef.current) stopMedia();
      }
    };
    const onMedia = ({ participantId: id, ...state }) => {
      setRemoteMedia((previous) => ({ ...previous, [id]: { ...previous[id], ...state } }));
    };
    socket.on("room-call-state", onState);
    socket.on("room-call-media", onMedia);
    if (socket.connected) void emitCall("room-call-get").then((ack) => { if (ack.ok) onState(ack.call); });
    return () => {
      socket.off("room-call-state", onState);
      socket.off("room-call-media", onMedia);
      if (joinedRef.current && socket.connected) socket.emit("room-call-leave", {});
      stopMedia(false);
    };
  }, [participantId, room.code, stopMedia]);

  useEffect(() => {
    if (room.status !== "active" && joinedRef.current) stopMedia();
  }, [room.status, stopMedia]);

  useEffect(() => {
    if (!joined || !call.active) return;
    void managerRef.current.syncPeers(call.participants.filter((id) => id !== participantId)).then((result) => {
      if (!result.ok) setError(result.error);
    });
  }, [call.active, call.participants, joined, participantId]);

  useEffect(() => {
    if (expandedId && !call.participants.includes(expandedId)) setExpandedId(null);
  }, [call.participants, expandedId]);

  const joinCall = useCallback(async () => {
    if (joinedRef.current) return;
    setBusy(true);
    setError("");
    const ack = await emitCall("room-call-join");
    if (!ack.ok) { setError(ack.error); setBusy(false); return; }
    callRef.current = ack.call;
    setCall(ack.call);
    const manager = managerRef.current;
    manager.configure({
      selfId: participantId,
      socket: getSocket(),
      signalPrefix: "room-call",
      onRemoteStream: (id, stream) => setRemoteStreams((previous) => {
        if (!stream) { const next = { ...previous }; delete next[id]; return next; }
        return { ...previous, [id]: stream };
      }),
      onMeshError: setError,
    });
    try {
      let stream;
      try { stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true }); }
      catch { stream = await navigator.mediaDevices.getUserMedia({ video: false, audio: true }); }
      localStreamRef.current = stream;
      setLocalStream(stream);
      setIsCameraOff(stream.getVideoTracks().length === 0);
      manager.setLocalStream(stream);
      getSocket().emit("room-call-media", { isMuted: false, isCameraOff: stream.getVideoTracks().length === 0 });
    } catch {
      setError("Camera and microphone are unavailable. You can still view the call and use the room.");
      getSocket().emit("room-call-media", { isMuted: true, isCameraOff: true });
    }
    if (!callRef.current.active || !callRef.current.participants.includes(participantId)) {
      stopMedia();
      setBusy(false);
      return;
    }
    joinedRef.current = true;
    setJoined(true);
    setMinimized(false);
    setBusy(false);
  }, [participantId, stopMedia]);

  const startCall = useCallback(async () => {
    if (call.active) { setMinimized(false); return; }
    setBusy(true);
    setError("");
    const ack = await emitCall("room-call-start");
    if (!ack.ok) { setError(ack.error); setBusy(false); return; }
    callRef.current = ack.call;
    setCall(ack.call);
    setBusy(false);
    await joinCall();
  }, [call.active, joinCall]);

  useEffect(() => {
    if (requestCount > 0) void startCall();
    // One request corresponds to one click in the room header.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestCount]);

  const leaveCall = async () => {
    stopMedia();
    const ack = await emitCall("room-call-leave");
    if (ack.ok) setCall(ack.call);
    else setError(ack.error);
  };
  const endCall = async () => {
    setBusy(true);
    const ack = await emitCall("room-call-end");
    if (ack.ok) { stopMedia(); setCall(ack.call); }
    else setError(ack.error);
    setBusy(false);
  };
  const publishMedia = (patch) => getSocket().emit("room-call-media", patch);
  const toggleMute = () => {
    const audio = localStreamRef.current?.getAudioTracks();
    if (!audio?.length) { setError("No microphone is available."); return; }
    audio.forEach((track) => { track.enabled = isMuted; });
    managerRef.current.setAudioEnabled(isMuted);
    setIsMuted(!isMuted);
    publishMedia({ isMuted: !isMuted });
  };
  const toggleCamera = async () => {
    let video = localStreamRef.current?.getVideoTracks()[0];
    if (!video) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        video = stream.getVideoTracks()[0];
        if (!video) throw new Error("No video track");
        if (!localStreamRef.current) localStreamRef.current = new MediaStream();
        localStreamRef.current.addTrack(video);
        setLocalStream(new MediaStream(localStreamRef.current.getTracks()));
      } catch { setError("Camera is unavailable. Check browser permissions."); return; }
    }
    const nextOff = !isCameraOff;
    video.enabled = !nextOff;
    if (!isScreenSharing) await managerRef.current.replaceVideoTrack(nextOff ? null : video);
    setIsCameraOff(nextOff);
    publishMedia({ isCameraOff: nextOff });
  };
  const stopScreenShare = async () => {
    screenStreamRef.current?.getTracks().forEach((track) => track.stop());
    screenStreamRef.current = null;
    setIsScreenSharing(false);
    publishMedia({ isScreenSharing: false });
    await managerRef.current.replaceVideoTrack(isCameraOff ? null : localStreamRef.current?.getVideoTracks()[0] ?? null);
  };
  const toggleScreenShare = async () => {
    if (isScreenSharing) { await stopScreenShare(); return; }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      const track = stream.getVideoTracks()[0];
      if (!track) throw new Error("No display track");
      screenStreamRef.current = stream;
      setIsScreenSharing(true);
      publishMedia({ isScreenSharing: true });
      await managerRef.current.replaceVideoTrack(track);
      track.addEventListener("ended", () => { void stopScreenShare(); }, { once: true });
    } catch { setError("Screen sharing was cancelled or unavailable."); }
  };

  const tiles = useMemo(() => call.participants.map((id) => {
    const person = room.participants.find((item) => item.id === id);
    const isYou = id === participantId;
    return {
      id, isYou, name: isYou ? "You" : person?.name ?? "Participant",
      stream: isYou ? (isScreenSharing ? screenStreamRef.current : localStream) : remoteStreams[id],
      isMuted: isYou ? isMuted : remoteMedia[id]?.isMuted,
      isCameraOff: isYou ? (isScreenSharing ? false : isCameraOff) : remoteMedia[id]?.isCameraOff,
    };
  }), [call.participants, room.participants, participantId, localStream, remoteStreams, remoteMedia, isMuted, isCameraOff, isScreenSharing]);
  const expanded = tiles.find((tile) => tile.id === expandedId);
  const starterOnline = room.participants.some((person) => person.id === call.startedBy && person.isOnline);

  if (room.status !== "active") return null;
  return <section className={`ds-room-call ${minimized ? "minimized" : ""}`} aria-label="Room video call">
    <div className="ds-room-call-heading"><div><strong>{call.active ? `Live call · ${call.participants.length}/6` : "Video call"}</strong><span>{call.active ? "Room sharing stays available" : "Talk while you share messages and files"}</span></div>
      <div className="ds-room-call-actions">
        {call.active && <button type="button" onClick={() => setMinimized(!minimized)}>{minimized ? "Show call" : "Minimize"}</button>}
        {!call.active && <button type="button" className="primary" disabled={busy} onClick={() => void startCall()}><Phone size={16} />{busy ? "Starting…" : "Start call"}</button>}
        {call.active && !joined && <button type="button" className="primary" disabled={busy} onClick={() => void joinCall()}><Video size={16} />{busy ? "Joining…" : "Join call"}</button>}
        {call.active && (call.startedBy === participantId || !starterOnline) && <button type="button" className="end" disabled={busy} onClick={() => void endCall()} aria-label="End call for everyone" title="End call for everyone">End call</button>}
      </div>
    </div>
    {call.active && !minimized && joined && <><div className={expanded ? "ds-room-call-stage" : "ds-room-call-grid"}>
      {expanded && <CallTile key={expanded.id} tile={expanded} expanded onExpand={() => setExpandedId(null)} />}
      <div className={expanded ? "ds-room-call-strip" : "ds-room-call-grid-inner"}>{(expanded ? tiles.filter((tile) => tile.id !== expanded.id) : tiles).map((tile) => <CallTile key={tile.id} tile={tile} onExpand={() => setExpandedId(tile.id)} />)}</div>
    </div><div className="ds-room-call-controls">
      <button type="button" onClick={toggleMute} aria-label={isMuted ? "Unmute microphone" : "Mute microphone"}>{isMuted ? <MicOff size={18} /> : <Mic size={18} />}<span>{isMuted ? "Unmute" : "Mute"}</span></button>
      <button type="button" onClick={() => void toggleCamera()} aria-label={isCameraOff ? "Turn camera on" : "Turn camera off"}>{isCameraOff ? <VideoOff size={18} /> : <Video size={18} />}<span>{isCameraOff ? "Camera on" : "Camera off"}</span></button>
      <button type="button" onClick={() => void toggleScreenShare()} aria-label={isScreenSharing ? "Stop screen sharing" : "Share screen"}><MonitorUp size={18} /><span>{isScreenSharing ? "Stop sharing" : "Share screen"}</span></button>
      <button type="button" onClick={() => void leaveCall()} aria-label="Leave call"><PhoneOff size={18} /><span>Leave call</span></button>
    </div></>}
    {error && <p className="ds-room-call-error" role="alert">{error}</p>}
  </section>;
}

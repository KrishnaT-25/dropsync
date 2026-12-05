# Manual meeting WebRTC check (two participants)

Automated Playwright coverage for live camera/mic tracks is intentionally **not** in CI:
browser media permissions, fake devices, and ICE timing make it too flaky for a reliable gate.

## Steps

1. Start client + server (`npm run dev` from repo root).
2. Open two browser profiles/windows (or two devices on the same LAN).
3. Host: create a meeting from the Meet flow and allow camera/mic.
4. Guest: join via invite link, allow camera/mic, enter the call.
5. Confirm each side sees/hears the other’s live video and audio (not placeholders).
6. Mute on one side → other side should stop hearing audio (tile may still show video).
7. Start screen share → remote tile shows the shared screen updating live.
8. Host force-mute guest → guest mic stops and remote audio is silent.
9. Close one tab → the other side cleans up without hanging.
10. With TURN configured, repeat with two different networks (for example home Wi-Fi and mobile data). Confirm the selected ICE candidate pair includes a `relay` candidate in `chrome://webrtc-internals` when direct connectivity is unavailable. See [TURN setup](turn-setup.md).

If any step fails, treat Task 1 (meeting mesh) as incomplete.

## In-room call check (room sharing must survive)

Use a staging room and two separate devices or browser profiles. The first device creates the sharing room; the second joins it by room invite. Record the room code, browser versions, and network type.

1. From the room, select the video button or **Start call**. The URL must stay at `/room/:code`; the room name, messages, and files must remain.
2. The second member must see the live call invitation in that same room. Select **Join call** and allow camera/microphone. Confirm both sides see and hear live media.
3. Send a message from each side during the call. Switch between Chat, Files, Code, People, and Settings, then return to Chat. Media must continue and the messages must remain.
4. Expand a participant video, then collapse it with the button and keyboard. On a phone, confirm the room composer and navigation are still reachable while expanded.
5. Mute/unmute, turn the camera off/on, and share/stop the screen. Confirm the other side receives the correct media and can still upload or download a small test file.
6. Have the second member select **Leave call**. Their media tracks must stop, while their room access and shared content remain. Rejoin the same call.
7. Have the starter select **End call**. Both sides must return to the normal room view. Refresh both browsers; room messages and files must still be present, and a new call must be startable.
8. Repeat with camera permission denied, microphone permission denied, temporary network loss, and a member who joins the room after a call has started. The room must remain usable in each case.
9. Repeat on different networks with TURN configured and inspect the selected ICE candidate pair in browser WebRTC diagnostics when a relay is needed.
10. At six video participants, the call should work; a seventh room member should see a clear call-full message while retaining room access.

Do not release the in-room call solely on fake-device browser tests. Run this real-media check before merging or deploying the call feature.

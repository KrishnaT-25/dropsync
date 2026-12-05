# DropSync feature test plan

## Goal and current baseline

Test every user-facing flow before release, beginning with video calls inside a sharing room. Record pass/fail evidence for both the browser experience and the server rules. Keep the existing standalone Meet flow working.

Baseline on `main` before the room-call work (December 2026):

- A room's video button links to the separate Meet entry flow (`/?view=meet`). Meeting state lives under `/meet/:meetingCode`, so an in-room call is not implemented yet.
- Standalone Meet already has pin/unpin and stage fullscreen. These controls need a room version that can expand a participant while leaving room tools usable.
- Server Vitest tests cover room lifecycle, HTTP, sockets, meeting storage, rate limits, readiness, and storage logic. CI builds and lints the client and runs the server tests. There is no client browser test stage in CI.
- `docs/manual-webrtc-meeting.md` covers a basic two-person standalone call. Extend it for room calls, multiple networks, and recovery scenarios.

Phase 1 is being implemented on `codex/room-video-call`. The room-call server and inline client UI are in progress; passing CI and real two-device media checks remain release gates.

## Start here: repeatable test environment

1. Use a staging deployment with the same client/API architecture as production. Keep test uploads, room data, and cleanup jobs isolated from real users. Locally, use Redis, a MongoDB replica set, and a private test S3 bucket as documented in the README.
2. Record the client commit, API commit, browser versions, device model, network, and whether TURN is configured for each run.
3. Prepare three distinct browser profiles or devices: room creator, participant B, and participant C. Use different profiles so their local/session storage and camera permissions do not overlap.
4. Prepare a room with a short lifetime, a password-protected room, an expired room with its recovery key, and files of 0 B, small text, an image, and near the 500 MiB limit. Use generated non-sensitive data.
5. Capture a result per case: steps, expected result, actual result, screenshot or short recording, browser console errors, network request, and server log correlation. File bugs with a reproducible room/call state and severity.
6. Run the existing baseline first: `npm run build`, `npm run lint --prefix client`, `npm test` (with Redis and MongoDB running), and the two-person WebRTC manual guide. Record existing failures before changing code.

## Phase 1 — in-room video call (first implementation and test target)

### Product contract

- A member in an **active** sharing room selects **Start call**. The call opens in the current `/room/:code` page. The URL and sharing room remain the same.
- All current room members see a call invitation or live call area immediately. Each member chooses whether to enable camera and microphone; no browser can silently grant media access. New room members see the active call when they join.
- A room member needs no second meeting code or separate Meet lobby. Room membership authorizes call participation. A member who cannot get camera permission can still use the room and may join audio only if available.
- Chat, links, code, files, participant list, and settings remain usable during the call. Switching room sections does not stop media or disconnect the call.
- **Leave call** stops only that person's media and call connection. **End call for everyone** stops the call, not the sharing room. Neither action deletes the room, clears messages/files, changes its expiry, or navigates away. **Leave room** remains a separate action.
- The room's normal expiry/recovery rules still apply. When the room expires, stop the call and preserve the room's read-only recovery content. Reopening a room does not silently restart a call.
- Selecting a video tile **expands** that participant in an in-page stage, with a clear **Collapse** control. Other video tiles stay accessible. The user can continue using the room beside or below the stage. Browser fullscreen can be offered as an additional control and must exit with Escape.
- Standalone Meet remains available from the home page and keeps its independent meeting code and moderation behavior.

### Implementation order

1. Define a room-scoped call session keyed by room identity. Require a valid room member token for start/join/signaling; reject expired, deleted, or unrelated rooms. Keep call end independent from room delete and leave APIs.
2. Broadcast call state to all room members over the room channel. Handle two members pressing Start at once by creating one call. Decide and document who may end a call for everyone.
3. Mount call state above the room's section content so switching Chat/Files/Code/People/Settings does not unmount WebRTC tracks. Keep standalone Meet state isolated.
4. Add a compact call dock and an expandable in-page stage. Reuse existing video tiles and media controls where practical. Preserve keyboard access, visible focus, text labels, responsive sizing, and reduced-motion behavior.
5. Handle permission denial, missing camera/mic, reconnect, network interruption, participant leave, room expiry, and call end with clear UI states. Stop all local tracks on leave/end/expiry.
6. Address the current six-person WebRTC mesh limit. If rooms can have more than six members, do not claim that all can join video until capacity is increased (for example with an SFU). Show an explicit call-full state and keep room sharing available.

### Automated checks

| ID | Level | Scenario and required result |
| --- | --- | --- |
| VC-01 | Server integration | Start a call with a valid active-room grant; every member receives the same call ID and state. |
| VC-02 | Server integration | Reject non-members, revoked grants, expired rooms, and a token from another room; no signaling leaks across rooms. |
| VC-03 | Server integration | Concurrent Start actions produce one call; join/leave roster is consistent. |
| VC-04 | Server integration | Leaving/ending a call leaves the room record, activities, files, grants, and expiry unchanged. |
| VC-05 | Server integration | Room expiry/deletion ends the call and rejects new media signaling; recovery content follows existing rules. |
| VC-06 | Component/browser | Start/invite/join/leave/end, loading, call-full, permission-denied, and reconnect states render and have accessible names. |
| VC-07 | Browser E2E, two contexts | Both members remain at `/room/:code`; chat and file actions still work while call state is active. |
| VC-08 | Browser E2E | Switching room sections preserves the call; expand/collapse preserves media, focus, and room interaction. |
| VC-09 | Browser E2E | Ending the call keeps the room and its previous message/file visible; refreshing the page restores room access. |
| VC-10 | Browser E2E | A late room joiner sees the existing call; room members who do not join video can still share content. |

Use fake camera/microphone devices for deterministic browser UI and signaling tests. Do not use fake-device success as proof of real audio/video quality.

### Manual real-media matrix

Run with two actual devices first, then three, then the maximum supported call size. For every case, verify both directions of audio and video, mute/unmute, camera off/on, screen share and stop, tile expand/collapse, tab/section changes, file upload during call, and leaving/rejoining. Repeat on:

- Chrome and Edge/Firefox on desktop; Chrome/Android and Safari/iOS if those devices are supported.
- Same Wi-Fi, different networks (for example Wi-Fi and cellular), and TURN relay when direct ICE fails.
- Granted, denied, and changed camera/microphone permissions; unplugged device; backgrounded phone; temporary network loss.
- 320 px phone, ordinary phone, tablet, and desktop widths. Check portrait/landscape, keyboard operation, screen reader labels, captions/status text, focus order, and Escape from fullscreen.

Record actual selected ICE path (host/server-reflexive/relay) from browser WebRTC diagnostics, connection time, whether any track stayed live after leaving, and whether room sharing stayed responsive.

**Phase 1 exit gate:** VC-01–10 pass, the manual two-device matrix passes on supported platforms, no room data is lost, no cross-room media access is possible, and call controls remain usable with a keyboard.

## Phase 2 — room entry and lifecycle

| Area | Cases to test | Required result |
| --- | --- | --- |
| Create | Name, default and min/max duration, optional password, rapid double submit, API failure | One active room; correct expiry and recovery key; retryable error |
| Join | Code, invite URL, QR, password, wrong/expired code, wrong password, repeated join | Correct room and participant identity; no private content before authorization |
| Recent rooms | Open, stale grant, expired/deleted entry, multiple rooms | Useful status and safe recovery/join path |
| Invite | Copy code/link, QR scan on second device, clipboard denied | Correct destination and readable fallback |
| Presence | Join, leave, close tab, reconnect, duplicate tabs | Accurate online count and list without ghost members |
| Expiry | Countdown boundary, active to read-only, recovery deadline | No new writes after expiry; prior content readable in recovery window |
| Recovery | Valid/invalid key, reopen, deadline elapsed | Only creator key reopens; restored room behaves normally |
| Delete | Confirmation, unauthorized attempt, deletion during upload/call | Only authorized creator deletes; clients receive final state; no orphaned call |

Automate API and socket rules with Vitest, and critical create/join/recover/delete paths with browser tests. Use a controllable clock for expiry and rate-window boundaries.

## Phase 3 — room collaboration

| Area | Cases to test | Required result |
| --- | --- | --- |
| Messages | Send, empty/long text, rapid sends, retry after disconnect | Correct order, one stored activity per client ID, draft retained on failure |
| Links | Valid URL, unsafe/malformed text, new-tab behavior | Correct link detection and safe rendering |
| Clipboard | Empty, permission denied, send success/failure | Honest status; no false “shared” result |
| Code | Multiline paste, long lines, mode switch, copy | Content preserved and scrollable without page overflow |
| Activity feed | System events, mixed types, many entries, reconnect | Correct sender/time, readable empty state, no duplicate or lost entries |
| Rate limits | Activity burst and recovery after window | Clear feedback; no silent loss or unintended duplicates |

Test text encoding, script-like content, and very long unbroken strings as rendering/security cases. Verify keyboard focus, live error announcements, and mobile composer behavior.

## Phase 4 — files and storage

| Area | Cases to test | Required result |
| --- | --- | --- |
| Upload | Browse, drag/drop, multiple files, 0 B, image, 500 MiB boundary, over-limit | Accurate validation/progress and no duplicate objects |
| Resume/failure | Connection drop, expired signed URL, retry same file, tab refresh | Safe resume or clear restart path; reserved quota released on failure |
| Capacity | Per-file limit, 2 GiB room quota, concurrent reservations | Atomic quota enforcement and correct displayed usage |
| Download | Creator/guest, read-only recovery, expired/deleted room, missing object | Authorized fresh signed URL and original filename; no public bucket access |
| Cleanup | Expiry, recovery deadline, delete, partial multipart upload | Objects and metadata cleaned according to retention policy |

Use mocked storage for fast server tests plus a small staging S3 smoke suite for real signed URLs and multipart behavior. Keep large-file tests out of every-commit CI; run before release.

## Phase 5 — standalone Meet

Retain and expand its separate test path: create/join by code or link; lobby and device preview; waiting room admission/denial; host and co-host permissions; six-person capacity; mute/camera; screen share; pin/unpin; fullscreen; host removal/end-for-everyone; guest leave; host disconnect; reconnect; activity log; and TURN connectivity. Add server authorization tests for each moderator action and browser tests for state transitions. Keep real media checks in the manual device matrix.

## Phase 6 — cross-cutting quality and operations

- **Accessibility and responsive UI:** every page and dialog at 320/390/768/1365 px, 200% zoom, keyboard-only flows, visible focus, semantic labels, status announcements, contrast, dark/light theme, reduced motion.
- **Security and isolation:** room/member grants, meeting/call tokens, password handling, cross-room socket events, stored XSS attempts, upload/download authorization, and revoked/deleted/expired access.
- **Reliability:** API restart, Redis reconnect, Mongo delay, S3 error, offline/online transitions, duplicate requests, stale browser storage, and refresh during call/upload.
- **Performance:** join latency, first message latency, room feed with many activities, near-quota upload, WebRTC CPU/network use at supported participant count, and memory/track cleanup after repeated calls.
- **Operations:** health/readiness, cleanup schedule, structured errors/logs, build/deploy smoke, and rollback procedure. Do not use production rooms for destructive or high-volume tests.

## Test suite structure and release cadence

| Layer | Run frequency | Contents |
| --- | --- | --- |
| Unit/component | Each change | Validation, formatters, call state reducer, controls, empty/error states |
| Server integration | Each PR in CI | HTTP, Redis/Mongo lifecycle, grants, room-call isolation, socket events, quota |
| Browser E2E with fake media | Each PR in CI after service setup | Critical create/join/share/in-room-call/expand/end/recover journeys |
| Staging smoke | Each deployment | One complete room and call journey, small file upload/download, standalone Meet |
| Real-device media and large-file suite | Before release and after media/storage changes | Two networks, TURN, supported browsers/devices, concurrency and cleanup |

Start by adding the room-call contract and VC-01–05 server tests before the UI. Then implement the inline call, add VC-06–10 browser tests, run real-media checks, and only then proceed through Phases 2–6. Mark each case **Pass**, **Fail**, **Blocked**, or **Not run**; a release cannot pass with a failed critical case or an untested room-call data-preservation case.

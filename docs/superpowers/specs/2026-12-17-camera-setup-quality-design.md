# Camera Setup & Quality Controls — Design Spec

**Branch:** `feat/camera-setup-quality` (from `origin/main`, v2.4.0)

## 1. Intent & Why

Currently, toggling the camera in a voice channel or DM call immediately publishes a hardcoded `720p @ 30fps` H.264 track (`CAMERA_PRESET`) with no way to:
1. Preview the camera or switch devices on desktop before going live (or mid-call without opening User Settings → Video).
2. Utilize a 1080p / 60fps camera at full quality when viewers enlarge or focus a tile (while keeping LiveKit simulcast + `adaptiveStream` so small grid tiles still pull lightweight layers).
3. Prevent `livekit-client` from silently publishing a software-encoded `VP8` backup codec (`backupCodec` defaults to `true` → `vp8` when omitted on `setCameraEnabled`). Hardware measurements on Apple Silicon (M1 Pro / M4 Pro), NVIDIA, and AMD GPUs confirmed that H.264 and H.265 are supported in hardware whereas VP8/VP9 rely on costly software encoding.
4. Read accurate simulcast layer labels in `ConnectionInfoPopover` (currently `inferSimulcastLayer` hardcodes `>=1000 High / >=700 Medium / else Low`, mislabeling a 720p camera's top layer as `Medium` and its 360p layer as `Low`).

## 2. Goals, Non-Goals, Anti-Goals

### Goals
- Mirror Screen Share UX on desktop:
  - Clicking Camera while **off** (`VoiceControlBar`, `VoiceControls`) opens `CameraSetup` modal with live local preview (not published until confirmed), camera selector, max resolution (`480p / 720p / 1080p`), FPS (`15 / 30 / 60`), codec (`Auto / H.264 / H.265`), and live summary of simulcast layers + max bitrate.
  - Clicking Camera while **live** opens `CameraSettingsPopover` anchored to the camera button for hot-swapping camera device, changing resolution/FPS/codec live, or turning the camera off.
- Fast paths unchanged: global keybinds, tray quick-off, DM video call auto-enable, and mobile call screen (`MobileVoiceFullScreen`) continue toggling the camera directly with persisted `cameraConfig` & `cameraDeviceId`.
- Simulcast + Adaptive Stream remain active at all times, scaled to the selected max resolution.
- Zero VP8 / VP9 publishing: H.264 publishes with `backupCodec: false`; H.265 (when hardware + SFU allow it) publishes with `backupCodec: { codec: 'h264', ... }` and `BackupCodecPolicy.SIMULCAST`.
- Accurate simulcast layer reporting in `useTrackStats.ts` relative to the track's source dimensions.

### Non-Goals
- Manual bitrate slider for camera.
- 4K / Native camera resolution tier.
- Server-side admin limits for camera quality.
- Background blur or virtual backgrounds.

### Anti-Goals
- Never light the camera LED passively on mount; `CameraSetup` acquires `getUserMedia` only when opened and stops all preview tracks immediately on close/cancel/Escape/unmount/tab-hide and before handing off to LiveKit.
- Never publish VP8 or VP9 from camera tracks.
- Never display `H.265` when the platform/browser or the current call's SFU does not support it.

## 3. Matrix & Codec Policy

| Max Height | Capture Resolution (`ideal`) | Simulcast Layers | H.264 Max Bitrate (15 / 30 / 60 fps) | H.265 (`×0.75`) |
|---|---|---|---|---|
| `480` | `854×480` | `180p` · `480p` | `600 kbps` / `1 Mbps` / `1.5 Mbps` | `450 kbps` / `750 kbps` / `1.125 Mbps` |
| `720` *(default)* | `1280×720` | `180p` · `360p` · `720p` | `1.2 Mbps` / `2 Mbps` / `3 Mbps` | `900 kbps` / `1.5 Mbps` / `2.25 Mbps` |
| `1080` | `1920×1080` | `180p` · `540p` · `1080p` | `2.5 Mbps` / `4 Mbps` / `5.5 Mbps` | `1.875 Mbps` / `3 Mbps` / `4.125 Mbps` |

- `Auto` resolves to `H.264` (lowest compute + universal compatibility).
- `H.265` is available when `platform === 'mac'`, `RTCRtpSender.getCapabilities('video')` includes `video/h265`, `callAcceptsH265 === true`, and `!h265SeenInSoftware`.
- `inferSimulcastLayer(width, height, sourceHeight)` classifies `>= 0.85` as `'High'`, `>= 0.45` as `'Medium'`, else `'Low'`, falling back to pixel thresholds when `sourceHeight` is absent.

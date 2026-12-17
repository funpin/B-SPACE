import { BackupCodecPolicy, VideoPresets, type Room, type TrackPublishOptions, type VideoCaptureOptions, type VideoPreset } from 'livekit-client';
import {
  useVoiceStore,
  type CameraCodecChoice,
  type CameraConfig,
  type CameraFramerate,
  type CameraResolution,
} from '../stores/voiceStore';
import type { OverdriveOptions } from './screenShare';
import { getEnabledPublishVideoCodecs } from './livekitInternals';
import { detectCodecPlatform, type CodecPlatform } from './screenShareCodec';

export const CAMERA_RESOLUTIONS: readonly CameraResolution[] = [480, 720, 1080];
export const CAMERA_FRAMERATES: readonly CameraFramerate[] = [15, 30, 60];
export const CAMERA_CODEC_CHOICES: readonly CameraCodecChoice[] = ['auto', 'h264', 'h265'];

export const CAMERA_WIDTH_MAP: Record<CameraResolution, number> = {
  480: 854,
  720: 1280,
  1080: 1920,
};

export const CAMERA_BITRATE_KBPS: Record<CameraResolution, Record<CameraFramerate, number>> = {
  480: { 15: 600, 30: 1000, 60: 1500 },
  720: { 15: 1200, 30: 2000, 60: 3000 },
  1080: { 15: 2500, 30: 4000, 60: 5500 },
};

export const CAMERA_SIMULCAST_LAYERS: Record<CameraResolution, VideoPreset[]> = {
  480: [VideoPresets.h180],
  720: [VideoPresets.h180, VideoPresets.h360],
  1080: [VideoPresets.h180, VideoPresets.h540],
};

export const H265_BITRATE_FACTOR = 0.75;

const SIMULCAST_HEIGHTS_MAP: Record<CameraResolution, number[]> = {
  480: [180, 480],
  720: [180, 360, 720],
  1080: [180, 540, 1080],
};

export type CameraPublishedCodec = 'h264' | 'h265';

export interface CameraH265Facts {
  platform: CodecPlatform;
  senderOffersH265: boolean;
  serverAcceptsH265: boolean;
  seenInSoftware: boolean;
}

/**
 * Platforms where hardware H.265 over WebRTC is known to be available and tested.
 */
const MEASURED_H265_PLATFORMS: ReadonlySet<CodecPlatform> = new Set(['mac']);

function currentPlatform(): CodecPlatform {
  if (typeof navigator === 'undefined') return 'other';
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const desktop = typeof window !== 'undefined' ? window.backspace?.platform : undefined;
  return detectCodecPlatform({
    desktopPlatform: desktop ?? null,
    userAgentDataPlatform: nav.userAgentData?.platform ?? null,
    platform: nav.platform ?? null,
    userAgent: nav.userAgent ?? null,
  });
}

function senderOffersH265(): boolean {
  if (typeof RTCRtpSender === 'undefined' || typeof RTCRtpSender.getCapabilities !== 'function') return false;
  const codecs = RTCRtpSender.getCapabilities('video')?.codecs ?? [];
  return codecs.some((codec) => codec.mimeType.toLowerCase() === 'video/h265');
}

/** Whether this client may publish a camera track in H.265 into the current call. */
export function canPublishCameraH265(facts: CameraH265Facts): boolean {
  return MEASURED_H265_PLATFORMS.has(facts.platform)
    && facts.senderOffersH265
    && facts.serverAcceptsH265
    && !facts.seenInSoftware;
}

function h265AvailableFromStore(callAcceptsH265: boolean, h265SeenInSoftware: boolean): boolean {
  if (!callAcceptsH265 || h265SeenInSoftware) return false;
  return canPublishCameraH265({
    platform: currentPlatform(),
    senderOffersH265: senderOffersH265(),
    serverAcceptsH265: callAcceptsH265,
    seenInSoftware: h265SeenInSoftware,
  });
}

/** Record whether the room's SFU advertises video/h265 to publishers. */
export function recordCallCodecs(room: Room): void {
  const accepts = getEnabledPublishVideoCodecs(room).includes('video/h265');
  useVoiceStore.getState().setCallAcceptsH265(accepts);
}

/** Clear room-scoped SFU codec state when leaving or disconnecting. */
export function forgetCallCodecs(): void {
  useVoiceStore.getState().setCallAcceptsH265(false);
}

/** For imperative publish/republish paths. */
export function isCameraH265Available(): boolean {
  const { callAcceptsH265, h265SeenInSoftware } = useVoiceStore.getState();
  return h265AvailableFromStore(callAcceptsH265, h265SeenInSoftware);
}

/** For React quality controls; subscribes to SFU and session H.265 capability state. */
export function useCameraH265Available(): boolean {
  const callAcceptsH265 = useVoiceStore((s) => s.callAcceptsH265);
  const h265SeenInSoftware = useVoiceStore((s) => s.h265SeenInSoftware);
  return h265AvailableFromStore(callAcceptsH265, h265SeenInSoftware);
}

/**
 * Resolve the effective publish codec for the camera.
 * `auto` always chooses H.264 (lowest compute, universal decode); H.265 is used
 * only when explicitly requested and supported by hardware and the room's SFU.
 */
export function resolveCameraCodec(choice: CameraCodecChoice, h265Available: boolean): CameraPublishedCodec {
  return choice === 'h265' && h265Available ? 'h265' : 'h264';
}

export interface CameraBuildResult {
  capture: VideoCaptureOptions;
  publish: TrackPublishOptions & {
    videoCodec: CameraPublishedCodec;
    videoEncoding: { maxBitrate: number; maxFramerate: number };
    simulcast: true;
    videoSimulcastLayers: VideoPreset[];
    backupCodec: false | { codec: 'h264'; encoding: { maxBitrate: number; maxFramerate: number } };
  };
  overdrive: OverdriveOptions;
  effectiveCodec: CameraPublishedCodec;
  simulcastHeights: number[];
}

/**
 * Build LiveKit capture, publish, and overdrive options from `CameraConfig`.
 * Never publishes VP8 or VP9: H.264 disables `backupCodec` completely, while H.265
 * falls back to H.264 simulcast for viewers that cannot decode H.265.
 */
export function buildCameraOptions(config: CameraConfig, h265Available: boolean): CameraBuildResult {
  const width = CAMERA_WIDTH_MAP[config.height];
  const h264MaxBitrate = CAMERA_BITRATE_KBPS[config.height][config.fps] * 1000;
  const effectiveCodec = resolveCameraCodec(config.codec, h265Available);
  const maxBitrate = effectiveCodec === 'h265'
    ? Math.round(h264MaxBitrate * H265_BITRATE_FACTOR)
    : h264MaxBitrate;
  const videoEncoding = { maxBitrate, maxFramerate: config.fps };
  const videoSimulcastLayers = [...CAMERA_SIMULCAST_LAYERS[config.height]];

  const publish: CameraBuildResult['publish'] = effectiveCodec === 'h265'
    ? {
        videoCodec: 'h265',
        videoEncoding,
        simulcast: true,
        videoSimulcastLayers,
        backupCodec: {
          codec: 'h264',
          encoding: { maxBitrate: h264MaxBitrate, maxFramerate: config.fps },
        },
        backupCodecPolicy: BackupCodecPolicy.SIMULCAST,
      }
    : {
        videoCodec: 'h264',
        videoEncoding,
        simulcast: true,
        videoSimulcastLayers,
        backupCodec: false,
      };

  return {
    capture: {
      resolution: { width, height: config.height },
      frameRate: config.fps,
    },
    publish,
    overdrive: {
      maxBitrate,
      maxFramerate: config.fps,
      degradationPreference: 'maintain-framerate',
    },
    effectiveCodec,
    simulcastHeights: [...SIMULCAST_HEIGHTS_MAP[config.height]],
  };
}

const SOFTWARE_H265_RE = /\b(x265|libx265|openh265|software|ffmpeg|libde265)\b/i;

/** Detect software H.265 encoder implementations from WebRTC outbound-rtp stats. */
export function isSoftwareH265Encoder(implementation: string | null): boolean {
  if (!implementation) return false;
  return SOFTWARE_H265_RE.test(implementation);
}

/**
 * Build a deviceId → display-label map:
 * - Empty `label` falls back to a numbered name (`fallbackName`).
 * - Duplicate non-empty labels get `" (1)"`, `" (2)"` suffixes in order.
 */
export function buildCameraDisplayLabels(
  devices: MediaDeviceInfo[],
  fallbackName: (number: number) => string,
): Map<string, string> {
  const counts = new Map<string, number>();
  for (const d of devices) {
    if (d.label) counts.set(d.label, (counts.get(d.label) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  const labels = new Map<string, string>();
  devices.forEach((d, i) => {
    if (!d.label) {
      labels.set(d.deviceId, fallbackName(i + 1));
      return;
    }
    const total = counts.get(d.label) ?? 1;
    if (total <= 1) {
      labels.set(d.deviceId, d.label);
      return;
    }
    const used = (seen.get(d.label) ?? 0) + 1;
    seen.set(d.label, used);
    labels.set(d.deviceId, `${d.label} (${used})`);
  });
  return labels;
}

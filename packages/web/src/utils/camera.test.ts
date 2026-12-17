import { describe, expect, it, vi } from 'vitest';
import { BackupCodecPolicy, VideoPresets } from 'livekit-client';

vi.mock('../audio/AudioManager', () => ({
  AudioManager: { getInstance: () => ({}) },
}));

import {
  buildCameraDisplayLabels,
  buildCameraOptions,
  canPublishCameraH265,
  isSoftwareH265Encoder,
  resolveCameraCodec,
} from './camera';

describe('resolveCameraCodec', () => {
  it('picks h264 for auto and h264 regardless of H.265 availability', () => {
    expect(resolveCameraCodec('auto', false)).toBe('h264');
    expect(resolveCameraCodec('auto', true)).toBe('h264');
    expect(resolveCameraCodec('h264', false)).toBe('h264');
    expect(resolveCameraCodec('h264', true)).toBe('h264');
  });

  it('picks h265 only when explicitly chosen and available', () => {
    expect(resolveCameraCodec('h265', true)).toBe('h265');
    expect(resolveCameraCodec('h265', false)).toBe('h264');
  });
});

describe('canPublishCameraH265', () => {
  const base = {
    platform: 'mac' as const,
    senderOffersH265: true,
    serverAcceptsH265: true,
    seenInSoftware: false,
  };

  it('allows H.265 on macOS when sender and SFU accept it and no software fallback was seen', () => {
    expect(canPublishCameraH265(base)).toBe(true);
  });

  it('rejects H.265 on non-macOS, missing sender/SFU support, or after software detection', () => {
    expect(canPublishCameraH265({ ...base, platform: 'windows' })).toBe(false);
    expect(canPublishCameraH265({ ...base, platform: 'linux' })).toBe(false);
    expect(canPublishCameraH265({ ...base, senderOffersH265: false })).toBe(false);
    expect(canPublishCameraH265({ ...base, serverAcceptsH265: false })).toBe(false);
    expect(canPublishCameraH265({ ...base, seenInSoftware: true })).toBe(false);
  });
});

describe('buildCameraOptions', () => {
  it('builds 480p options with 180p+480p simulcast and disables VP8 backup for H.264', () => {
    const opts = buildCameraOptions({ height: 480, fps: 30, codec: 'auto' }, false);

    expect(opts.capture).toEqual({ resolution: { width: 854, height: 480 }, frameRate: 30 });
    expect(opts.effectiveCodec).toBe('h264');
    expect(opts.simulcastHeights).toEqual([180, 480]);
    expect(opts.publish).toEqual({
      videoCodec: 'h264',
      videoEncoding: { maxBitrate: 1_000_000, maxFramerate: 30 },
      simulcast: true,
      videoSimulcastLayers: [VideoPresets.h180],
      backupCodec: false,
    });
    expect(opts.overdrive).toEqual({
      maxBitrate: 1_000_000,
      maxFramerate: 30,
      degradationPreference: 'maintain-framerate',
    });
  });

  it('builds 720p30 options with 180p/360p/720p simulcast and 2 Mbps cap', () => {
    const opts = buildCameraOptions({ height: 720, fps: 30, codec: 'h264' }, true);

    expect(opts.capture).toEqual({ resolution: { width: 1280, height: 720 }, frameRate: 30 });
    expect(opts.simulcastHeights).toEqual([180, 360, 720]);
    expect(opts.publish.videoSimulcastLayers).toEqual([VideoPresets.h180, VideoPresets.h360]);
    expect(opts.publish.videoEncoding).toEqual({ maxBitrate: 2_000_000, maxFramerate: 30 });
    expect(opts.publish.backupCodec).toBe(false);
  });

  it('builds 1080p60 options with 180p/540p/1080p simulcast and 5.5 Mbps cap', () => {
    const opts = buildCameraOptions({ height: 1080, fps: 60, codec: 'h264' }, false);

    expect(opts.capture).toEqual({ resolution: { width: 1920, height: 1080 }, frameRate: 60 });
    expect(opts.simulcastHeights).toEqual([180, 540, 1080]);
    expect(opts.publish.videoSimulcastLayers).toEqual([VideoPresets.h180, VideoPresets.h540]);
    expect(opts.publish.videoEncoding).toEqual({ maxBitrate: 5_500_000, maxFramerate: 60 });
    expect(opts.publish.backupCodec).toBe(false);
  });

  it('uses 0.75x bitrate and H.264 simulcast backup (never VP8) when H.265 is active', () => {
    const opts = buildCameraOptions({ height: 1080, fps: 30, codec: 'h265' }, true);

    expect(opts.effectiveCodec).toBe('h265');
    expect(opts.publish).toEqual({
      videoCodec: 'h265',
      videoEncoding: { maxBitrate: 3_000_000, maxFramerate: 30 },
      simulcast: true,
      videoSimulcastLayers: [VideoPresets.h180, VideoPresets.h540],
      backupCodec: {
        codec: 'h264',
        encoding: { maxBitrate: 4_000_000, maxFramerate: 30 },
      },
      backupCodecPolicy: BackupCodecPolicy.SIMULCAST,
    });
  });

  it('falls back to H.264 with backupCodec: false when H.265 is chosen but unavailable', () => {
    const opts = buildCameraOptions({ height: 1080, fps: 30, codec: 'h265' }, false);

    expect(opts.effectiveCodec).toBe('h264');
    expect(opts.publish.videoCodec).toBe('h264');
    expect(opts.publish.videoEncoding.maxBitrate).toBe(4_000_000);
    expect(opts.publish.backupCodec).toBe(false);
  });
});

describe('buildCameraDisplayLabels', () => {
  it('numbers duplicate labels and falls back for empty labels', () => {
    const devices = [
      { deviceId: 'cam-1', label: 'FaceTime HD' },
      { deviceId: 'cam-2', label: 'USB Cam' },
      { deviceId: 'cam-3', label: 'USB Cam' },
      { deviceId: 'cam-4', label: '' },
    ] as MediaDeviceInfo[];

    const labels = buildCameraDisplayLabels(devices, (n) => `Camera ${n}`);
    expect(labels.get('cam-1')).toBe('FaceTime HD');
    expect(labels.get('cam-2')).toBe('USB Cam (1)');
    expect(labels.get('cam-3')).toBe('USB Cam (2)');
    expect(labels.get('cam-4')).toBe('Camera 4');
  });
});

describe('isSoftwareH265Encoder', () => {
  it('flags known software H.265 encoders and ignores hardware accelerators or null', () => {
    expect(isSoftwareH265Encoder('libx265')).toBe(true);
    expect(isSoftwareH265Encoder('FFmpeg software')).toBe(true);
    expect(isSoftwareH265Encoder('VideoToolbox')).toBe(false);
    expect(isSoftwareH265Encoder(null)).toBe(false);
  });
});

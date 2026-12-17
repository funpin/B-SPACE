import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BackupCodecPolicy, VideoPresets } from 'livekit-client';

vi.mock('../audio/AudioManager', () => ({
  AudioManager: { getInstance: () => ({}) },
}));
vi.mock('../hooks/useWebSocket', () => ({
  wsSend: vi.fn(),
}));
vi.mock('../stores/instanceStore', async () => {
  const { create } = await import('zustand');
  const store = create<{ instances: unknown[] }>()(() => ({ instances: [] }));
  return { useInstanceStore: store };
});

const mockRoom = {
  localParticipant: {
    setCameraEnabled: vi.fn(async () => {}),
    enabledPublishVideoCodecs: [] as { mime: string }[],
  },
};

vi.mock('../hooks/useLiveKit', () => ({
  getActiveRoom: vi.fn(() => mockRoom),
}));
vi.mock('./voice', () => ({
  broadcastVoiceStatus: vi.fn(),
  broadcastDeafenViaLiveKit: vi.fn(),
}));
vi.mock('./screenShare', () => ({
  stopScreenShare: vi.fn(async () => {}),
}));

import { handleCameraAction, republishCameraWithConfig } from './voiceActions';
import { getActiveRoom } from '../hooks/useLiveKit';
import { broadcastVoiceStatus } from './voice';
import { useVoiceStore } from '../stores/voiceStore';
import { useUIStore } from '../stores/uiStore';
import * as cameraUtils from './camera';

describe('camera voiceActions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getActiveRoom).mockReturnValue(mockRoom as never);
    mockRoom.localParticipant.setCameraEnabled.mockResolvedValue(undefined);
    useVoiceStore.setState({
      isCameraOn: false,
      cameraDeviceId: null,
      cameraConfig: { height: 720, fps: 30, codec: 'auto' },
      callAcceptsH265: false,
      h265SeenInSoftware: false,
    });
    useUIStore.setState({ toasts: [] });
  });

  it('publishes H.264 with backupCodec: false and 1080p60 simulcast layers when configured', async () => {
    useVoiceStore.setState({
      cameraDeviceId: 'cam-usb',
      cameraConfig: { height: 1080, fps: 60, codec: 'h264' },
    });

    await handleCameraAction();

    expect(mockRoom.localParticipant.setCameraEnabled).toHaveBeenCalledWith(
      true,
      {
        resolution: { width: 1920, height: 1080 },
        frameRate: 60,
        deviceId: 'cam-usb',
      },
      {
        videoCodec: 'h264',
        videoEncoding: { maxBitrate: 5_500_000, maxFramerate: 60 },
        simulcast: true,
        videoSimulcastLayers: [VideoPresets.h180, VideoPresets.h540],
        backupCodec: false,
      },
    );
    expect(useVoiceStore.getState().isCameraOn).toBe(true);
    expect(broadcastVoiceStatus).toHaveBeenCalledTimes(1);
  });

  it('publishes H.265 with H.264 simulcast backup (never VP8) when H.265 is available', async () => {
    const spy = vi.spyOn(cameraUtils, 'isCameraH265Available').mockReturnValue(true);
    try {
      useVoiceStore.setState({
        cameraConfig: { height: 1080, fps: 30, codec: 'h265' },
      });

      await handleCameraAction();

      expect(mockRoom.localParticipant.setCameraEnabled).toHaveBeenCalledWith(
        true,
        {
          resolution: { width: 1920, height: 1080 },
          frameRate: 30,
        },
        {
          videoCodec: 'h265',
          videoEncoding: { maxBitrate: 3_000_000, maxFramerate: 30 },
          simulcast: true,
          videoSimulcastLayers: [VideoPresets.h180, VideoPresets.h540],
          backupCodec: {
            codec: 'h264',
            encoding: { maxBitrate: 4_000_000, maxFramerate: 30 },
          },
          backupCodecPolicy: BackupCodecPolicy.SIMULCAST,
        },
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('republishes with new camera config on live change', async () => {
    useVoiceStore.setState({
      isCameraOn: true,
      cameraConfig: { height: 480, fps: 15, codec: 'h264' },
    });

    await republishCameraWithConfig(mockRoom as never, { height: 720, fps: 30, codec: 'auto' });

    expect(mockRoom.localParticipant.setCameraEnabled).toHaveBeenNthCalledWith(1, false);
    expect(mockRoom.localParticipant.setCameraEnabled).toHaveBeenNthCalledWith(
      2,
      true,
      { resolution: { width: 854, height: 480 }, frameRate: 15 },
      expect.objectContaining({
        videoCodec: 'h264',
        videoEncoding: { maxBitrate: 600_000, maxFramerate: 15 },
        videoSimulcastLayers: [VideoPresets.h180],
        backupCodec: false,
      }),
    );
    expect(useVoiceStore.getState().isCameraOn).toBe(true);
  });

  it('rolls back to previous cameraConfig and shows warning toast when republish fails', async () => {
    useVoiceStore.setState({
      isCameraOn: true,
      cameraConfig: { height: 1080, fps: 60, codec: 'h264' },
    });
    mockRoom.localParticipant.setCameraEnabled
      .mockResolvedValueOnce(undefined) // disable
      .mockRejectedValueOnce(new Error('Overconstrained')) // new enable fails
      .mockResolvedValueOnce(undefined); // rollback enable succeeds

    const prev = { height: 720 as const, fps: 30 as const, codec: 'auto' as const };
    await republishCameraWithConfig(mockRoom as never, prev);

    expect(useVoiceStore.getState().cameraConfig).toEqual(prev);
    expect(useVoiceStore.getState().isCameraOn).toBe(true);
    expect(mockRoom.localParticipant.setCameraEnabled).toHaveBeenCalledTimes(3);
    expect(useUIStore.getState().toasts.length).toBeGreaterThan(0);
  });
});

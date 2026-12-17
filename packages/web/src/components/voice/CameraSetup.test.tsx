import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';

vi.mock('../../audio/AudioManager', () => ({}));

const { mockHandleCameraAction } = vi.hoisted(() => ({
  mockHandleCameraAction: vi.fn(),
}));

vi.mock('../../utils/voiceActions', () => ({
  handleCameraAction: mockHandleCameraAction,
}));

vi.mock('../../hooks/usePortalContainer', () => ({
  usePortalContainer: () => null,
}));

import { CameraSetup } from './CameraSetup';
import { useCameraSetupStore, openCameraSetup } from '../../stores/cameraSetupStore';
import { useVoiceStore } from '../../stores/voiceStore';

function createMockStream(stopSpy: ReturnType<typeof vi.fn>) {
  return {
    getTracks: () => [{ stop: stopSpy }],
  } as unknown as MediaStream;
}

describe('CameraSetup', () => {
  let trackStop: ReturnType<typeof vi.fn>;
  let getUserMediaMock: ReturnType<typeof vi.fn>;
  let enumerateDevicesMock: ReturnType<typeof vi.fn>;
  const origMediaDevices = navigator.mediaDevices;

  beforeEach(() => {
    trackStop = vi.fn();
    getUserMediaMock = vi.fn(async () => createMockStream(trackStop));
    enumerateDevicesMock = vi.fn(async () => [
      { deviceId: 'cam-1', kind: 'videoinput', label: 'FaceTime HD', groupId: 'g1', toJSON: () => ({}) },
    ]);

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: getUserMediaMock,
        enumerateDevices: enumerateDevicesMock,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    useVoiceStore.setState({
      currentVoiceChannelId: 'vc-1',
      activeDmCall: null,
      isCameraOn: false,
      cameraDeviceId: null,
      cameraConfig: { height: 720, fps: 30, codec: 'auto' },
      callAcceptsH265: false,
      h265SeenInSoftware: false,
    });
    useCameraSetupStore.setState({ isOpen: false });
    mockHandleCameraAction.mockReset();
    mockHandleCameraAction.mockResolvedValue(undefined);
  });

  afterEach(() => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: origMediaDevices,
    });
  });

  it('acquires preview stream when opened and stops tracks on Cancel and Escape', async () => {
    openCameraSetup();
    const { unmount } = render(<CameraSetup />);

    await waitFor(() => expect(getUserMediaMock).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/only you/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
    expect(trackStop).toHaveBeenCalled();
    expect(useCameraSetupStore.getState().isOpen).toBe(false);

    // Re-open and test Escape
    trackStop.mockClear();
    openCameraSetup();
    await waitFor(() => expect(getUserMediaMock).toHaveBeenCalledTimes(2));

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(trackStop).toHaveBeenCalled();
    expect(useCameraSetupStore.getState().isOpen).toBe(false);
    unmount();
  });

  it('stops preview tracks synchronously BEFORE calling handleCameraAction on confirm', async () => {
    const events: string[] = [];
    trackStop.mockImplementation(() => {
      events.push('stopPreview');
    });
    mockHandleCameraAction.mockImplementation(async () => {
      events.push('handleCameraAction');
    });

    openCameraSetup();
    render(<CameraSetup />);

    await waitFor(() => expect(getUserMediaMock).toHaveBeenCalledTimes(1));

    const confirmBtn = screen.getByRole('button', { name: /turn on/i });
    fireEvent.click(confirmBtn);

    await waitFor(() => expect(mockHandleCameraAction).toHaveBeenCalledTimes(1));
    expect(events[0]).toBe('stopPreview');
    expect(events[1]).toBe('handleCameraAction');
    expect(useCameraSetupStore.getState().isOpen).toBe(false);
  });

  it('shows denied error on NotAllowedError and retries when Retry is clicked', async () => {
    const deniedErr = new Error('Permission denied');
    deniedErr.name = 'NotAllowedError';
    getUserMediaMock
      .mockRejectedValueOnce(deniedErr)
      .mockResolvedValueOnce(createMockStream(trackStop));

    openCameraSetup();
    render(<CameraSetup />);

    const retryBtn = await screen.findByRole('button', { name: /try again/i });
    fireEvent.click(retryBtn);

    await waitFor(() => expect(getUserMediaMock).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/only you/i)).toBeInTheDocument();
  });

  it('updates cameraConfig in voiceStore when quality pills are clicked', async () => {
    openCameraSetup();
    render(<CameraSetup />);
    await waitFor(() => expect(getUserMediaMock).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: '1080p' }));
    fireEvent.click(screen.getByRole('button', { name: '60' }));
    fireEvent.click(screen.getByRole('button', { name: 'H.264' }));

    expect(useVoiceStore.getState().cameraConfig).toEqual({
      height: 1080,
      fps: 60,
      codec: 'h264',
    });
  });
});

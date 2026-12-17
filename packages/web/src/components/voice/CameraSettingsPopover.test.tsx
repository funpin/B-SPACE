import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import React, { createRef } from 'react';

vi.mock('../../audio/AudioManager', () => ({}));

vi.mock('../../hooks/usePortalContainer', () => ({
  usePortalContainer: () => null,
}));

import { CameraSettingsPopover } from './CameraSettingsPopover';
import { useVoiceStore } from '../../stores/voiceStore';

describe('CameraSettingsPopover', () => {
  const origMediaDevices = navigator.mediaDevices;
  const origRTCRtpSender = globalThis.RTCRtpSender;
  const origPlatform = Object.getOwnPropertyDescriptor(navigator, 'platform');

  beforeEach(() => {
    Object.defineProperty(navigator, 'platform', {
      configurable: true,
      value: 'Linux x86_64',
    });
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        enumerateDevices: vi.fn(async () => [
          { deviceId: 'cam-1', kind: 'videoinput', label: 'Built-in Camera', groupId: 'g1', toJSON: () => ({}) },
        ]),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });
    useVoiceStore.setState({
      cameraDeviceId: null,
      cameraConfig: { height: 720, fps: 30, codec: 'auto' },
      callAcceptsH265: false,
      h265SeenInSoftware: false,
    });
  });

  afterEach(() => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: origMediaDevices,
    });
    globalThis.RTCRtpSender = origRTCRtpSender;
    if (origPlatform) {
      Object.defineProperty(navigator, 'platform', origPlatform);
    }
  });

  it('renders quality controls and calls onTurnOff when clicking Turn Off Camera', async () => {
    const onTurnOff = vi.fn();
    const anchorRef = createRef<HTMLButtonElement>();

    render(
      <>
        <button ref={anchorRef} type="button">anchor</button>
        <CameraSettingsPopover
          open
          onClose={vi.fn()}
          anchorRef={anchorRef}
          onTurnOff={onTurnOff}
        />
      </>,
    );

    expect(await screen.findByRole('option', { name: 'Built-in Camera' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '480p' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '720p' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '1080p' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'H.264' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'H.265' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /turn off/i }));
    expect(onTurnOff).toHaveBeenCalledTimes(1);
  });

  it('shows H.265 option when Mac hardware H.265 and call support are available', async () => {
    Object.defineProperty(navigator, 'platform', {
      configurable: true,
      value: 'MacIntel',
    });
    globalThis.RTCRtpSender = {
      getCapabilities: vi.fn(() => ({
        codecs: [{ mimeType: 'video/H265' }, { mimeType: 'video/H264' }],
        headerExtensions: [],
      })),
    } as unknown as typeof RTCRtpSender;
    useVoiceStore.setState({ callAcceptsH265: true, h265SeenInSoftware: false });

    const anchorRef = createRef<HTMLButtonElement>();
    render(
      <>
        <button ref={anchorRef} type="button">anchor</button>
        <CameraSettingsPopover
          open
          onClose={vi.fn()}
          anchorRef={anchorRef}
          onTurnOff={vi.fn()}
        />
      </>,
    );

    expect(await screen.findByRole('option', { name: 'Built-in Camera' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'H.265' })).toBeInTheDocument();
  });
});

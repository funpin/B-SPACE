import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { VoiceControlBar } from './VoiceControlBar';
import { useUIStore } from '../../stores/uiStore';
import { useVoiceStore } from '../../stores/voiceStore';
import { useVoiceStripStore } from './voiceStripStore';
import { useCameraSetupStore } from '../../stores/cameraSetupStore';
import { handleCameraAction } from '../../utils/voiceActions';

vi.mock('../../audio/AudioManager', () => ({
  AudioManager: { getInstance: () => ({}) },
}));

vi.mock('../../utils/voiceActions', () => ({
  handleMuteAction: vi.fn(),
  handleDeafenAction: vi.fn(),
  handleCameraAction: vi.fn(),
  handleScreenShareAction: vi.fn(),
  handleDisconnectAction: vi.fn(),
}));

vi.mock('./ScreenShareSettingsPopover', () => ({
  ScreenShareSettingsPopover: () => null,
}));

vi.mock('./CameraSettingsPopover', () => ({
  CameraSettingsPopover: ({ open }: { open: boolean }) => (
    open ? <div data-testid="camera-settings-popover" /> : null
  ),
}));

beforeEach(() => {
  useUIStore.setState({ voiceFullscreen: true, voiceChatOpen: false });
  useVoiceStore.setState({
    currentVoiceChannelId: null,
    activeDmCall: { dmChannelId: 'dm-1' },
    isMuted: false,
    isDeafened: false,
    isCameraOn: false,
    isScreenSharing: false,
    spaceMutedUserIds: new Set(),
    spaceDeafenedUserIds: new Set(),
  });
  useVoiceStripStore.setState({ hidden: false, available: false });
  useCameraSetupStore.setState({ isOpen: false });
  vi.clearAllMocks();
});

describe('VoiceControlBar fullscreen hit testing', () => {
  it('does not let the transparent hover zone block controls behind it', () => {
    render(<VoiceControlBar />);

    const overlay = screen.getByTestId('voice-control-overlay');
    expect(overlay).toHaveClass('pointer-events-none', 'h-24');
    expect(overlay.firstElementChild).toHaveClass('pointer-events-auto');
  });

  it('keeps the bar up for pointers that cannot hover', () => {
    render(<VoiceControlBar />);

    expect(screen.getByTestId('voice-control-overlay')).toHaveClass(
      '[@media(hover:none)]:opacity-100',
      '[@media(any-pointer:coarse)]:opacity-100',
    );
  });
});

describe('VoiceControlBar fullscreen visibility', () => {
  // The bar used to be revealed by `group-hover/voice`. In fullscreen that
  // group is the whole viewport, so hover was true wherever the pointer sat
  // and the bar never went away. Visibility is now an idle state passed in.
  it('is hidden while the pointer is idle', () => {
    render(<VoiceControlBar revealed={false} />);

    const overlay = screen.getByTestId('voice-control-overlay');
    expect(overlay).toHaveClass('opacity-0');
    expect(overlay.className).not.toContain('group-hover/voice');
  });

  it('is shown while the pointer is active', () => {
    render(<VoiceControlBar revealed />);

    expect(screen.getByTestId('voice-control-overlay')).toHaveClass('opacity-100');
  });

  it('marks itself as chrome so resting on it does not time out', () => {
    render(<VoiceControlBar revealed />);

    expect(screen.getByTestId('voice-control-overlay')).toHaveAttribute('data-voice-chrome');
  });

  it('ignores the idle state while docked', () => {
    useUIStore.setState({ voiceFullscreen: false });
    render(<VoiceControlBar revealed={false} />);

    // Docked, hover is the right model: the panel has sidebars to leave to.
    expect(screen.getByTestId('voice-control-overlay')).toHaveClass('group-hover/voice:opacity-100');
  });
});

describe('VoiceControlBar participants toggle', () => {
  it('is absent while no focused view has a strip', () => {
    render(<VoiceControlBar revealed />);

    expect(screen.queryByRole('button', { name: /members/i })).toBeNull();
  });

  it('sits in the bar beside chat and hides and shows the strip', () => {
    useVoiceStripStore.setState({ available: true });
    render(<VoiceControlBar revealed />);

    const hide = screen.getByRole('button', { name: /hide members/i });
    expect(hide).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /toggle chat/i }).nextElementSibling).toBe(hide);

    fireEvent.click(hide);
    expect(useVoiceStripStore.getState().hidden).toBe(true);
    expect(screen.getByRole('button', { name: /show members/i })).toHaveAttribute('aria-pressed', 'false');
  });

  it('claims the toggle while mounted, so the grid draws no floating one', () => {
    const { unmount } = render(<VoiceControlBar revealed />);
    expect(useVoiceStripStore.getState().hosts).toBe(1);

    unmount();
    expect(useVoiceStripStore.getState().hosts).toBe(0);
  });
});

describe('VoiceControlBar camera button', () => {
  it('opens CameraSetup when camera is off', () => {
    render(<VoiceControlBar revealed />);

    const btn = screen.getByRole('button', { name: /camera/i });
    fireEvent.click(btn);

    expect(useCameraSetupStore.getState().isOpen).toBe(true);
    expect(handleCameraAction).not.toHaveBeenCalled();
  });

  it('toggles CameraSettingsPopover and pins bar visibility when camera is live', () => {
    useVoiceStore.setState({ isCameraOn: true });
    render(<VoiceControlBar revealed={false} />);

    const overlay = screen.getByTestId('voice-control-overlay');
    expect(overlay).toHaveClass('opacity-0');

    const btn = screen.getByRole('button', { name: /camera options/i });
    fireEvent.click(btn);

    expect(screen.getByTestId('camera-settings-popover')).toBeInTheDocument();
    expect(overlay).toHaveClass('opacity-100');
  });
});

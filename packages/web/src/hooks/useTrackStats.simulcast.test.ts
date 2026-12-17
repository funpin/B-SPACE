import { describe, expect, it, vi } from 'vitest';

vi.mock('../audio/AudioManager', () => ({
  AudioManager: { getInstance: () => ({}) },
}));
vi.mock('./useLiveKit', () => ({
  getActiveRoom: () => null,
}));

import { inferSimulcastLayer } from './useTrackStats';

describe('inferSimulcastLayer', () => {
  it('classifies layers relative to 480p source height', () => {
    expect(inferSimulcastLayer(854, 480, 480)).toBe('High');
    expect(inferSimulcastLayer(320, 180, 480)).toBe('Low');
  });

  it('classifies layers relative to 720p source height instead of labeling 720p as Medium', () => {
    expect(inferSimulcastLayer(1280, 720, 720)).toBe('High');
    expect(inferSimulcastLayer(640, 360, 720)).toBe('Medium');
    expect(inferSimulcastLayer(320, 180, 720)).toBe('Low');
  });

  it('classifies layers relative to 1080p source height', () => {
    expect(inferSimulcastLayer(1920, 1080, 1080)).toBe('High');
    expect(inferSimulcastLayer(960, 540, 1080)).toBe('Medium');
    expect(inferSimulcastLayer(320, 180, 1080)).toBe('Low');
  });

  it('falls back to pixel thresholds when sourceHeight is missing', () => {
    expect(inferSimulcastLayer(1920, 1080, null)).toBe('High');
    expect(inferSimulcastLayer(1280, 720, null)).toBe('Medium');
    expect(inferSimulcastLayer(640, 360, null)).toBe('Low');
    expect(inferSimulcastLayer(null, null, null)).toBeNull();
  });
});

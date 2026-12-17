import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useVoiceStore, type CameraCodecChoice } from '../../stores/voiceStore';
import {
  CAMERA_CODEC_CHOICES,
  CAMERA_FRAMERATES,
  CAMERA_RESOLUTIONS,
  buildCameraDisplayLabels,
  buildCameraOptions,
  useCameraH265Available,
} from '../../utils/camera';
import { formatBitrate } from './StreamQualityControls';

const CAMERA_RESOLUTION_OPTIONS = CAMERA_RESOLUTIONS.map((height) => ({
  value: height,
  label: `${height}p`,
}));

const CAMERA_FRAMERATE_OPTIONS = CAMERA_FRAMERATES.map((fps) => ({
  value: fps,
  label: `${fps}`,
}));

const pillBase =
  'h-8 px-2.5 rounded-lg text-compact font-medium transition-[background-color,color,transform] duration-fast ease-out active:scale-[0.95] cursor-pointer select-none text-center';
const pillSelected = 'bg-accent-primary text-on-accent';
const pillUnselected =
  'bg-surface-elevated text-txt-secondary shadow-[inset_0_0_0_1px_var(--glass-border)] hover:text-txt-primary';

interface CameraQualityControlsProps {
  /** Whether to show the camera device picker (hidden in Settings → Video where a custom device selector is rendered). */
  showDevicePicker?: boolean;
}

/**
 * Shared camera device + quality selector (device, max resolution, FPS, codec)
 * used by CameraSetup, CameraSettingsPopover, and Settings → Video.
 */
export function CameraQualityControls({ showDevicePicker = true }: CameraQualityControlsProps) {
  const { t } = useTranslation(['voice']);
  const cameraDeviceId = useVoiceStore((s) => s.cameraDeviceId);
  const setCameraDeviceId = useVoiceStore((s) => s.setCameraDeviceId);
  const cameraConfig = useVoiceStore((s) => s.cameraConfig);
  const setCameraConfig = useVoiceStore((s) => s.setCameraConfig);
  const h265Available = useCameraH265Available();

  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);

  useEffect(() => {
    if (!showDevicePicker || typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
      return;
    }

    let cancelled = false;
    const refresh = async () => {
      try {
        const list = await navigator.mediaDevices.enumerateDevices();
        if (!cancelled) {
          setDevices(list.filter((d) => d.kind === 'videoinput'));
        }
      } catch {
        // Ignore device enumeration errors (e.g. restricted contexts)
      }
    };

    void refresh();
    const md = navigator.mediaDevices;
    md.addEventListener?.('devicechange', refresh);
    return () => {
      cancelled = true;
      md.removeEventListener?.('devicechange', refresh);
    };
  }, [showDevicePicker]);

  const deviceLabels = useMemo(
    () => buildCameraDisplayLabels(devices, (index) => t('voice:cameraSettings.cameraFallback', { index })),
    [devices, t],
  );

  const codecOptions = useMemo(
    () =>
      CAMERA_CODEC_CHOICES.filter(
        (c): c is CameraCodecChoice => c !== 'h265' || h265Available,
      ),
    [h265Available],
  );

  const activeCodecChoice: CameraCodecChoice =
    !h265Available && cameraConfig.codec === 'h265' ? 'auto' : cameraConfig.codec;

  return (
    <div className="flex flex-col gap-3">
      {showDevicePicker && (
        <div>
          <label
            htmlFor="camera-device-select"
            className="block text-xs text-txt-tertiary font-medium mb-1.5"
          >
            {t('voice:cameraSettings.device')}
          </label>
          {devices.length === 0 ? (
            <div className="text-xs text-txt-tertiary py-1.5 px-2.5 rounded-lg bg-surface-elevated shadow-[inset_0_0_0_1px_var(--glass-border)]">
              {t('voice:cameraSettings.noDevices')}
            </div>
          ) : (
            <select
              id="camera-device-select"
              value={cameraDeviceId ?? ''}
              onChange={(e) => setCameraDeviceId(e.target.value || null)}
              className="w-full h-9 px-2.5 rounded-lg bg-surface-elevated text-txt-primary text-compact shadow-[inset_0_0_0_1px_var(--glass-border)] outline-none focus:shadow-[inset_0_0_0_1px_var(--accent-primary)]"
            >
              <option value="">{t('voice:cameraSettings.autoDevice')}</option>
              {devices.map((d) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {deviceLabels.get(d.deviceId) ?? d.deviceId}
                </option>
              ))}
            </select>
          )}
        </div>
      )}

      {/* Max Resolution */}
      <div>
        <div className="text-xs text-txt-tertiary font-medium mb-1.5">
          {t('voice:cameraSettings.resolution')}
        </div>
        <div className="grid grid-cols-3 gap-1.5">
          {CAMERA_RESOLUTION_OPTIONS.map((opt) => {
            const selected = cameraConfig.height === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                onClick={() => setCameraConfig({ height: opt.value })}
                aria-pressed={selected}
                className={`${pillBase} ${selected ? pillSelected : pillUnselected}`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Frame Rate */}
      <div>
        <div className="text-xs text-txt-tertiary font-medium mb-1.5">
          {t('voice:cameraSettings.frameRate')}
        </div>
        <div className="grid grid-cols-3 gap-1.5">
          {CAMERA_FRAMERATE_OPTIONS.map((opt) => {
            const selected = cameraConfig.fps === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                onClick={() => setCameraConfig({ fps: opt.value })}
                aria-pressed={selected}
                className={`${pillBase} ${selected ? pillSelected : pillUnselected}`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Codec */}
      <div>
        <div className="text-xs text-txt-tertiary font-medium mb-1.5">
          {t('voice:cameraSettings.codec')}
        </div>
        <div className="flex gap-1.5">
          {codecOptions.map((choice) => {
            const selected = activeCodecChoice === choice;
            return (
              <button
                key={choice}
                type="button"
                onClick={() => setCameraConfig({ codec: choice })}
                aria-pressed={selected}
                title={choice === 'auto' ? t('voice:cameraSettings.codecHint') : undefined}
                className={`flex-1 ${pillBase} ${selected ? pillSelected : pillUnselected}`}
              >
                {t(`voice:cameraSettings.codecOption.${choice}`)}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/**
 * Compact summary line of effective resolution, FPS, codec, bitrate ceiling,
 * and active simulcast layer ladder.
 */
export function CameraSummary() {
  const { t } = useTranslation(['voice']);
  const cameraConfig = useVoiceStore((s) => s.cameraConfig);
  const h265Available = useCameraH265Available();

  const result = buildCameraOptions(cameraConfig, h265Available);
  const codecLabel = t(`voice:cameraSettings.codecOption.${result.effectiveCodec}`);
  const bitrate = formatBitrate(result.publish.videoEncoding.maxBitrate);
  const layers = result.simulcastHeights.map((h) => `${h}p`).join(' / ');

  return (
    <div className="text-xs text-txt-tertiary leading-snug">
      <div className="text-txt-secondary font-medium">
        {t('voice:cameraSettings.summary', {
          height: cameraConfig.height,
          fps: cameraConfig.fps,
          codec: codecLabel,
          bitrate,
        })}
      </div>
      <div>{t('voice:cameraSettings.layers', { layers })}</div>
    </div>
  );
}

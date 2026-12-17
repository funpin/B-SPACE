import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useCameraSetupStore } from '../../stores/cameraSetupStore';
import { useVoiceStore } from '../../stores/voiceStore';
import { usePortalContainer } from '../../hooks/usePortalContainer';
import { CAMERA_WIDTH_MAP } from '../../utils/camera';
import { handleCameraAction } from '../../utils/voiceActions';
import { CameraQualityControls, CameraSummary } from './CameraQualityControls';
import { Button } from '../ui/Button';
import { Icon } from '../ui/Icon';
import { IconButton } from '../ui/IconButton';

type PreviewErrorKey = 'denied' | 'inUse' | 'notFound' | 'generic';

function classifyPreviewError(err: unknown): PreviewErrorKey {
  const name = err instanceof Error ? err.name : '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') return 'denied';
  if (name === 'NotReadableError' || name === 'TrackStartError') return 'inUse';
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return 'notFound';
  return 'generic';
}

function stopMediaStream(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    track.stop();
  }
}

/**
 * CameraSetup — pre-publish camera preview and quality modal.
 *
 * Acquires only a local getUserMedia preview stream while open; LiveKit publishing
 * begins only when the user confirms "Turn On Camera". All preview tracks are
 * stopped synchronously before publishing (so Windows exclusive camera drivers
 * never collide with the preview) and whenever the modal closes, cancels, or
 * loses page visibility.
 */
export function CameraSetup() {
  const { t } = useTranslation(['voice', 'common']);
  const isOpen = useCameraSetupStore((s) => s.isOpen);
  const close = useCameraSetupStore((s) => s.close);
  const portalContainer = usePortalContainer();

  const isCameraOn = useVoiceStore((s) => s.isCameraOn);
  const currentVoiceChannelId = useVoiceStore((s) => s.currentVoiceChannelId);
  const activeDmCall = useVoiceStore((s) => s.activeDmCall);
  const cameraDeviceId = useVoiceStore((s) => s.cameraDeviceId);
  const cameraConfig = useVoiceStore((s) => s.cameraConfig);

  const inVoice = Boolean(currentVoiceChannelId || activeDmCall);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const previewStreamRef = useRef<MediaStream | null>(null);

  const [hasPreview, setHasPreview] = useState(false);
  const [previewError, setPreviewError] = useState<PreviewErrorKey | null>(null);
  const [starting, setStarting] = useState(false);
  const [retryTick, setRetryTick] = useState(0);

  const stopPreview = useCallback(() => {
    stopMediaStream(previewStreamRef.current);
    previewStreamRef.current = null;
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setHasPreview(false);
  }, []);

  const handleClose = useCallback(() => {
    stopPreview();
    setPreviewError(null);
    close();
  }, [stopPreview, close]);

  // Close automatically if camera turns on externally or the call disconnects.
  useEffect(() => {
    if (isOpen && (isCameraOn || !inVoice)) {
      handleClose();
    }
  }, [isOpen, isCameraOn, inVoice, handleClose]);

  // Acquire and swap the local preview stream while open.
  useEffect(() => {
    if (!isOpen || isCameraOn || !inVoice) {
      stopPreview();
      return;
    }

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setPreviewError('notFound');
      return;
    }

    let cancelled = false;
    setPreviewError(null);

    const requestPreview = async () => {
      stopPreview();

      const preferredConstraints: MediaTrackConstraints = {
        ...(cameraDeviceId ? { deviceId: { exact: cameraDeviceId } } : {}),
        width: { ideal: CAMERA_WIDTH_MAP[cameraConfig.height] },
        height: { ideal: cameraConfig.height },
        frameRate: { ideal: cameraConfig.fps },
      };

      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: preferredConstraints,
          audio: false,
        });
      } catch (err) {
        if (err instanceof Error && err.name === 'OverconstrainedError') {
          stream = await navigator.mediaDevices.getUserMedia({
            video: cameraDeviceId ? { deviceId: { ideal: cameraDeviceId } } : true,
            audio: false,
          });
        } else {
          throw err;
        }
      }

      if (cancelled) {
        stopMediaStream(stream);
        return;
      }

      previewStreamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
      }
      setHasPreview(true);
    };

    void requestPreview().catch((err) => {
      if (cancelled) return;
      stopPreview();
      setPreviewError(classifyPreviewError(err));
    });

    return () => {
      cancelled = true;
      stopPreview();
    };
  }, [isOpen, isCameraOn, inVoice, cameraDeviceId, cameraConfig.height, cameraConfig.fps, retryTick, stopPreview]);

  // Release the camera if the window/tab is hidden or OS screen locks while previewing.
  useEffect(() => {
    if (!isOpen) return;
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        stopPreview();
      } else {
        setRetryTick((n) => n + 1);
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [isOpen, stopPreview]);

  // Close on Escape.
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') handleClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, handleClose]);

  const handleTurnOn = async () => {
    if (starting) return;
    setStarting(true);
    // Stop preview synchronously BEFORE publishing so exclusive drivers (Windows) release first.
    stopPreview();
    try {
      await handleCameraAction();
      close();
    } finally {
      setStarting(false);
    }
  };

  if (!isOpen) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-modal flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="camera-setup-title"
        className="glass-modal bg-surface-overlay rounded-2xl w-full max-w-3xl overflow-hidden shadow-2xl border border-glass-border flex flex-col max-h-[calc(90*var(--app-vh))]"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 px-5 pt-4 pb-3 border-b border-glass-border">
          <div className="min-w-0">
            <h2 id="camera-setup-title" className="text-base font-semibold text-txt-primary">
              {t('voice:cameraSettings.setupTitle')}
            </h2>
            <p className="text-xs text-txt-tertiary mt-0.5">
              {t('voice:cameraSettings.setupSubtitle')}
            </p>
          </div>
          <IconButton
            size="sm"
            icon="x"
            onClick={handleClose}
            label={t('common:actions.close')}
          />
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto grid grid-cols-1 desktop:grid-cols-[1.35fr_1fr] gap-5 items-start">
          {/* Local Preview */}
          <div className="relative aspect-video rounded-xl overflow-hidden bg-surface-base border border-border-hard flex items-center justify-center">
            <video
              ref={videoRef}
              autoPlay
              playsInline
              muted
              className={`w-full h-full object-cover scale-x-[-1] ${hasPreview && !previewError ? 'block' : 'hidden'}`}
            />

            {hasPreview && !previewError && (
              <div className="absolute top-2.5 left-2.5 px-2.5 py-1 rounded-full bg-black/60 backdrop-blur-sm text-xs font-medium text-white">
                {t('voice:cameraSettings.previewOnlyYou')}
              </div>
            )}

            {previewError && (
              <div className="flex flex-col items-center justify-center gap-3 p-6 text-center max-w-xs">
                <div className="w-10 h-10 rounded-full bg-status-danger/15 text-status-danger flex items-center justify-center">
                  <Icon name="triangle-alert" size="lg" />
                </div>
                <p className="text-compact text-txt-secondary">
                  {t(`voice:cameraSettings.previewError.${previewError}`)}
                </p>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setRetryTick((n) => n + 1)}
                >
                  {t('voice:cameraSettings.retry')}
                </Button>
              </div>
            )}
          </div>

          {/* Device & Quality Controls */}
          <CameraQualityControls showDevicePicker />
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 border-t border-glass-border bg-surface-base/40">
          <CameraSummary />
          <div className="flex items-center gap-2 ml-auto">
            <Button variant="secondary" onClick={handleClose}>
              {t('common:actions.cancel')}
            </Button>
            <Button
              variant="primary"
              icon="video"
              loading={starting}
              disabled={starting}
              onClick={() => void handleTurnOn()}
            >
              {starting ? t('voice:cameraSettings.starting') : t('voice:cameraSettings.turnOn')}
            </Button>
          </div>
        </div>
      </div>
    </div>,
    portalContainer ?? document.body,
  );
}

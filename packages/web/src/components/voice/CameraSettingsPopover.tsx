import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useFloatingPosition } from '../../hooks/useFloatingPosition';
import { usePortalContainer } from '../../hooks/usePortalContainer';
import { VOICE_CHROME_ATTR } from '../../hooks/usePointerReveal';
import { Button } from '../ui/Button';
import { CameraQualityControls, CameraSummary } from './CameraQualityControls';

interface CameraSettingsPopoverProps {
  open: boolean;
  onClose: () => void;
  anchorRef: React.RefObject<HTMLElement | null>;
  onTurnOff: () => void;
}

/**
 * Live camera settings popover anchored to the camera toggle button while
 * video is publishing. Allows switching camera device, max resolution, FPS,
 * codec, and turning off the camera.
 */
export function CameraSettingsPopover({
  open,
  onClose,
  anchorRef,
  onTurnOff,
}: CameraSettingsPopoverProps) {
  const { t } = useTranslation(['voice']);
  const popoverRef = useRef<HTMLDivElement>(null);
  const { style } = useFloatingPosition(anchorRef, popoverRef, {
    placement: 'top',
    offset: 12,
    enabled: open,
  });
  const portalContainer = usePortalContainer();

  useEffect(() => {
    if (!open) return;

    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (popoverRef.current?.contains(target) || anchorRef.current?.contains(target)) {
        return;
      }
      onClose();
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };

    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, onClose, anchorRef]);

  if (!open) return null;

  return createPortal(
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={t('voice:cameraSettings.title')}
      style={style}
      {...{ [VOICE_CHROME_ATTR]: '' }}
      className="glass z-popover w-[260px] rounded-xl border border-glass-border p-3 shadow-2xl flex flex-col gap-3"
    >
      <div className="text-xs font-semibold text-txt-primary">
        {t('voice:cameraSettings.title')}
      </div>

      <CameraQualityControls showDevicePicker />

      <CameraSummary />

      <div className="pt-2 border-t border-glass-border">
        <Button
          variant="danger-solid"
          size="sm"
          icon="video-off"
          fullWidth
          onClick={onTurnOff}
        >
          {t('voice:controls.turnOffCamera')}
        </Button>
      </div>
    </div>,
    portalContainer ?? document.body,
  );
}

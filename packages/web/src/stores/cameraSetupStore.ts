import { create } from 'zustand';

/**
 * Open/closed state of the desktop camera setup modal (`CameraSetup`).
 *
 * Mirrors `screenShareSetupStore`: clicking the camera button while idle opens
 * the setup screen with a local preview and quality controls; fast paths
 * (keybinds, tray, mobile, DM video accept) bypass it and toggle directly.
 */
interface CameraSetupState {
  isOpen: boolean;
  open: () => void;
  close: () => void;
}

export const useCameraSetupStore = create<CameraSetupState>((set) => ({
  isOpen: false,
  open: () => set({ isOpen: true }),
  close: () => set({ isOpen: false }),
}));

export function openCameraSetup(): void {
  useCameraSetupStore.getState().open();
}

export function closeCameraSetup(): void {
  useCameraSetupStore.getState().close();
}

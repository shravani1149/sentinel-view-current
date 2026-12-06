import { useCallback, useEffect, useRef, useState } from 'react';

export type CameraFacingMode = 'environment' | 'user';

export interface DeviceCameraState {
  isActive: boolean;
  isStarting: boolean;
  facingMode: CameraFacingMode;
  error: string | null;
  info: string | null;
  hasMultipleCameras: boolean;
  activeLabel: string | null;
}

function formatCameraError(err: unknown): string {
  const name = err instanceof DOMException ? err.name : (err as { name?: string })?.name ?? '';
  const message = err instanceof Error ? err.message : String(err ?? '');

  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return 'Camera permission was denied. Please allow camera access in your browser site settings and try again.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No camera device was found on this device.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Camera is currently in use by another application or could not be started.';
  }
  if (name === 'OverconstrainedError' || name === 'ConstraintNotSatisfiedError') {
    return 'Requested camera lens is not available on this device.';
  }
  if (name === 'SecurityError') {
    return 'Camera access is blocked in an insecure context. Please access this site over HTTPS.';
  }
  return message || 'Unable to access the device camera.';
}

function isAuxiliaryRearLens(label: string): boolean {
  const lower = label.toLowerCase();
  return (
    lower.includes('ultra') ||
    lower.includes('tele') ||
    lower.includes('macro') ||
    lower.includes('depth') ||
    lower.includes('0.5') ||
    lower.includes('tof')
  );
}

function isRearLabel(label: string): boolean {
  const lower = label.toLowerCase();
  return (
    lower.includes('back') ||
    lower.includes('rear') ||
    lower.includes('environment') ||
    lower.includes('facing back')
  );
}

export async function grabFrameFromVideo(
  video: HTMLVideoElement,
  options?: { maxWidth?: number; quality?: number },
): Promise<File | null> {
  if (video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) {
    return null;
  }

  let targetW = video.videoWidth;
  let targetH = video.videoHeight;
  const maxWidth = options?.maxWidth;
  if (maxWidth && targetW > maxWidth) {
    const scale = maxWidth / targetW;
    targetW = maxWidth;
    targetH = Math.max(1, Math.round(targetH * scale));
  }

  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

  const quality = options?.quality ?? 0.92;
  const blob = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob((b) => resolve(b), 'image/jpeg', quality);
  });
  if (!blob) return null;

  return new File([blob], `live-frame-${Date.now()}.jpg`, { type: 'image/jpeg' });
}

export function useDeviceCamera() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const [state, setState] = useState<DeviceCameraState>({
    isActive: false,
    isStarting: false,
    facingMode: 'environment',
    error: null,
    info: null,
    hasMultipleCameras: false,
    activeLabel: null,
  });

  const stopTracks = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          // Ignore track stop errors during cleanup.
        }
      });
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  const attachStream = useCallback(async (stream: MediaStream) => {
    streamRef.current = stream;
    const video = videoRef.current;
    if (video) {
      video.srcObject = stream;
      video.muted = true;
      video.playsInline = true;
      try {
        await video.play();
      } catch {
        // Auto-play may resolve on loadedmetadata on some mobile browsers.
      }
    }
  }, []);

  const requestStreamForMode = useCallback(
    async (mode: CameraFacingMode, exact = false): Promise<MediaStream> => {
      const constraints: MediaStreamConstraints = {
        audio: false,
        video: {
          facingMode: exact ? { exact: mode } : { ideal: mode },
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
      };
      return navigator.mediaDevices.getUserMedia(constraints);
    },
    [],
  );

  const startCamera = useCallback(
    async (requestedMode: CameraFacingMode = 'environment') => {
      if (typeof window !== 'undefined' && !window.isSecureContext) {
        const msg =
          'Camera access on smartphones requires HTTPS. Please open this website using https:// instead of http://.';
        setState((prev) => ({ ...prev, isActive: false, isStarting: false, error: msg }));
        return false;
      }

      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
        const msg =
          'Your browser does not support camera access (getUserMedia). Please use a modern browser like Chrome or Safari.';
        setState((prev) => ({ ...prev, isActive: false, isStarting: false, error: msg }));
        return false;
      }

      setState((prev) => ({ ...prev, isStarting: true, error: null, info: null }));
      // Always stop existing tracks before acquiring a new stream (required on mobile).
      stopTracks();

      let stream: MediaStream | null = null;
      let resolvedMode: CameraFacingMode = requestedMode;

      try {
        try {
          stream = await requestStreamForMode(requestedMode, false);
        } catch (firstErr) {
          const errName = firstErr instanceof DOMException ? firstErr.name : '';
          if (errName === 'OverconstrainedError' || errName === 'ConstraintNotSatisfiedError') {
            stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
          } else {
            throw firstErr;
          }
        }

        const track = stream.getVideoTracks()[0];
        let activeLabel = track?.label || null;
        let hasMultipleCameras = false;

        try {
          const devices = await navigator.mediaDevices.enumerateDevices();
          const videoInputs = devices.filter((d) => d.kind === 'videoinput');
          hasMultipleCameras = videoInputs.length > 1;

          // If multiple rear cameras exist and the browser picked an ultra-wide/tele lens, switch to main rear lens.
          if (
            requestedMode === 'environment' &&
            activeLabel &&
            isAuxiliaryRearLens(activeLabel)
          ) {
            const preferredRear = videoInputs.find(
              (d) => d.deviceId && isRearLabel(d.label) && !isAuxiliaryRearLens(d.label),
            );
            if (preferredRear) {
              stream.getTracks().forEach((t) => t.stop());
              stream = await navigator.mediaDevices.getUserMedia({
                audio: false,
                video: {
                  deviceId: { exact: preferredRear.deviceId },
                  width: { ideal: 1280 },
                  height: { ideal: 720 },
                },
              });
              activeLabel = stream.getVideoTracks()[0]?.label || preferredRear.label || activeLabel;
            }
          }
        } catch {
          // Device enumeration is optional; keep active stream.
        }

        const settingsFacing = stream.getVideoTracks()[0]?.getSettings?.().facingMode;
        if (settingsFacing === 'user' || settingsFacing === 'environment') {
          resolvedMode = settingsFacing;
        }

        await attachStream(stream);
        setState({
          isActive: true,
          isStarting: false,
          facingMode: resolvedMode,
          error: null,
          info: null,
          hasMultipleCameras,
          activeLabel,
        });
        return true;
      } catch (err) {
        if (stream) {
          stream.getTracks().forEach((t) => t.stop());
        }
        stopTracks();
        setState((prev) => ({
          ...prev,
          isActive: false,
          isStarting: false,
          error: formatCameraError(err),
        }));
        return false;
      }
    },
    [attachStream, requestStreamForMode, stopTracks],
  );

  const stopCamera = useCallback(() => {
    stopTracks();
    setState((prev) => ({
      ...prev,
      isActive: false,
      isStarting: false,
      activeLabel: null,
    }));
  }, [stopTracks]);

  const switchCamera = useCallback(async () => {
    const nextMode: CameraFacingMode = state.facingMode === 'environment' ? 'user' : 'environment';
    if (!state.isActive) {
      return startCamera(nextMode);
    }

    if (typeof window !== 'undefined' && !window.isSecureContext) {
      setState((prev) => ({
        ...prev,
        error: 'Camera access requires HTTPS on smartphones.',
      }));
      return false;
    }

    setState((prev) => ({ ...prev, isStarting: true, error: null, info: null }));
    stopTracks();

    try {
      let stream: MediaStream;
      try {
        stream = await requestStreamForMode(nextMode, true);
      } catch (exactErr) {
        const errName = exactErr instanceof DOMException ? exactErr.name : '';
        if (errName === 'OverconstrainedError' || errName === 'ConstraintNotSatisfiedError') {
          // Try switching via enumerated devices if exact facingMode isn't supported (e.g. multi-cam desktop).
          const devices = await navigator.mediaDevices.enumerateDevices();
          const videoInputs = devices.filter((d) => d.kind === 'videoinput');
          if (videoInputs.length <= 1) {
            stream = await requestStreamForMode(nextMode, false);
            await attachStream(stream);
            setState((prev) => ({
              ...prev,
              isActive: true,
              isStarting: false,
              error: null,
              info: 'Only one camera was detected on this device.',
              hasMultipleCameras: false,
              activeLabel: stream.getVideoTracks()[0]?.label || null,
            }));
            return true;
          }
          stream = await requestStreamForMode(nextMode, false);
        } else {
          throw exactErr;
        }
      }

      await attachStream(stream);
      setState((prev) => ({
        ...prev,
        isActive: true,
        isStarting: false,
        facingMode: nextMode,
        error: null,
        info: null,
        activeLabel: stream.getVideoTracks()[0]?.label || null,
      }));
      return true;
    } catch (err) {
      stopTracks();
      setState((prev) => ({
        ...prev,
        isActive: false,
        isStarting: false,
        error: formatCameraError(err),
      }));
      return false;
    }
  }, [attachStream, requestStreamForMode, startCamera, state.facingMode, state.isActive, stopTracks]);

  const captureFrameAsFile = useCallback(
    async (options?: { maxWidth?: number; quality?: number }): Promise<File | null> => {
      const video = videoRef.current;
      if (!video || !state.isActive) return null;
      return grabFrameFromVideo(video, options);
    },
    [state.isActive],
  );

  useEffect(() => {
    const handlePageHide = () => stopTracks();
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('beforeunload', handlePageHide);
    return () => {
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('beforeunload', handlePageHide);
      stopTracks();
    };
  }, [stopTracks]);

  return {
    videoRef,
    ...state,
    startCamera,
    stopCamera,
    switchCamera,
    captureFrameAsFile,
  };
}

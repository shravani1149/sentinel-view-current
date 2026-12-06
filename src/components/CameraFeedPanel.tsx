import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  Camera,
  CameraOff,
  Eye,
  FlipHorizontal,
  Loader2,
  Pause,
  Play,
  Square,
  SwitchCamera,
  Upload,
  Video,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { RiskBadge } from '@/components/RiskBadge';
import { apiUrl } from '@/lib/api';
import type { CrowdData } from '@/hooks/useCrowdData';
import { grabFrameFromVideo, useDeviceCamera } from '@/hooks/useDeviceCamera';

function DetectionOverlay({
  data,
  gridRows,
  gridCols,
  mirrorX,
}: {
  data: CrowdData;
  gridRows: number;
  gridCols: number;
  mirrorX: boolean;
}) {
  return (
    <svg
      viewBox="0 0 1000 1000"
      preserveAspectRatio="none"
      className="absolute inset-0 w-full h-full pointer-events-none"
    >
      {Array.from({ length: Math.max(0, gridCols - 1) }, (_, idx) => {
        const x = ((idx + 1) / gridCols) * 1000;
        return <line key={`c-${idx}`} x1={x} y1={0} x2={x} y2={1000} stroke="rgba(0, 200, 255, 0.35)" strokeWidth="1.5" />;
      })}
      {Array.from({ length: Math.max(0, gridRows - 1) }, (_, idx) => {
        const y = ((idx + 1) / gridRows) * 1000;
        return <line key={`r-${idx}`} x1={0} y1={y} x2={1000} y2={y} stroke="rgba(0, 200, 255, 0.35)" strokeWidth="1.5" />;
      })}
      {(data.headBoxes ?? []).map(([nx1, ny1, nx2, ny2], idx) => {
        const x1 = (mirrorX ? 1 - nx2 : nx1) * 1000;
        const x2 = (mirrorX ? 1 - nx1 : nx2) * 1000;
        const y1 = ny1 * 1000;
        const y2 = ny2 * 1000;
        return (
          <g key={`h-${idx}`}>
            <rect
              x={x1}
              y={y1}
              width={Math.max(4, x2 - x1)}
              height={Math.max(4, y2 - y1)}
              fill="none"
              stroke="#22c55e"
              strokeWidth="3"
            />
            <text x={x1} y={Math.max(18, y1 - 6)} fill="#22c55e" fontSize="18" fontWeight="700">
              Head
            </text>
          </g>
        );
      })}
      {(data.harmfulBoxes ?? []).map((item, idx) => {
        const [nx1, ny1, nx2, ny2] = item.box;
        const x1 = (mirrorX ? 1 - nx2 : nx1) * 1000;
        const x2 = (mirrorX ? 1 - nx1 : nx2) * 1000;
        const y1 = ny1 * 1000;
        const y2 = ny2 * 1000;
        return (
          <g key={`harm-${idx}`}>
            <rect
              x={x1}
              y={y1}
              width={Math.max(6, x2 - x1)}
              height={Math.max(6, y2 - y1)}
              fill="rgba(239, 68, 68, 0.12)"
              stroke="#ef4444"
              strokeWidth="4"
            />
            <text x={x1} y={Math.max(20, y1 - 8)} fill="#ef4444" fontSize="20" fontWeight="700">
              {item.label} {item.conf.toFixed(2)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

interface CameraFeedPanelProps {
  data: CrowdData;
  isProcessing: boolean;
  startProcessing: (
    source?: 'camera' | 'upload',
    options?: { fast?: boolean; keepHistory?: boolean },
  ) => Promise<{ ok: boolean; error?: string }>;
  stopProcessing: () => Promise<void>;
  uploadMedia: (file: File, options?: { keepHistory?: boolean }) => Promise<boolean>;
  analyzeFrame: (file: File) => Promise<boolean>;
  analyzeLocalImage?: (file: File) => Promise<boolean>;
  analyzeLiveVideoElement?: (video: HTMLVideoElement, mediaType: 'camera' | 'video') => Promise<boolean>;
  resetLocalSession?: (mediaType?: 'camera' | 'video' | 'image' | null) => void;
  variant?: 'dashboard' | 'monitoring';
}

export function CameraFeedPanel({
  data,
  isProcessing,
  startProcessing,
  stopProcessing,
  uploadMedia,
  analyzeFrame,
  analyzeLocalImage,
  analyzeLiveVideoElement,
  resetLocalSession,
  variant = 'dashboard',
}: CameraFeedPanelProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const playbackVideoRef = useRef<HTMLVideoElement>(null);
  const liveFeedStartedRef = useRef(false);
  const [uploading, setUploading] = useState(false);
  const [showLivePreview, setShowLivePreview] = useState(false);
  const [liveDetectEnabled, setLiveDetectEnabled] = useState(true);
  const [localVideoUrl, setLocalVideoUrl] = useState<string | null>(null);
  const [localImageUrl, setLocalImageUrl] = useState<string | null>(null);
  const liveInFlightRef = useRef(false);

  const camera = useDeviceCamera();

  const clearLocalVideo = () => {
    setLocalVideoUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
  };

  const clearLocalImage = () => {
    setLocalImageUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
  };

  useEffect(() => {
    return () => {
      setLocalVideoUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });
      setLocalImageUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });
    };
  }, []);

  const showingDeviceCamera = camera.isActive && showLivePreview;
  const showingLocalVideo = !showingDeviceCamera && Boolean(localVideoUrl);
  const showingLocalImage = !showingDeviceCamera && !showingLocalVideo && Boolean(localImageUrl);
  const showingLivePicture = showingDeviceCamera || showingLocalVideo;

  const shouldShowBackendFeed =
    !showingLivePicture &&
    !showingLocalImage &&
    variant !== 'monitoring' &&
    (isProcessing || (data.mediaType === 'image' && (data.frameVersion ?? 0) > 0 && !uploading));

  const feedSrc =
    data.mediaType === 'image'
      ? apiUrl(`/latest_frame.jpg?v=${data.frameVersion ?? 0}`)
      : apiUrl('/video_feed');

  // Ensure video element receives the active stream if mounted/toggled.
  useEffect(() => {
    if (camera.isActive && showLivePreview && camera.videoRef.current && camera.videoRef.current.paused) {
      camera.videoRef.current.play().catch(() => {});
    }
  }, [camera.isActive, camera.videoRef, showLivePreview]);

  // Opening Live Feed starts the live camera immediately without waiting for image captures.
  useEffect(() => {
    if (variant !== 'monitoring' || liveFeedStartedRef.current) return;
    liveFeedStartedRef.current = true;
    clearLocalVideo();
    clearLocalImage();
    resetLocalSession?.('camera');
    setShowLivePreview(true);
    setLiveDetectEnabled(true);
    void camera.startCamera('environment');
  }, [camera.startCamera, variant]);

  // Real-time in-browser detection directly on the live <video> stream (camera or uploaded video).
  // No frame capture to file or backend round-trip required; falls back to analyzeFrame only if local ONNX is unavailable.
  useEffect(() => {
    if (!showingLivePicture || !liveDetectEnabled) {
      return;
    }

    let cancelled = false;
    let rafId: number | undefined;
    let timerId: number | undefined;
    let localEngineFailed = false;

    const scheduleNext = (delayMs: number) => {
      if (cancelled) return;
      if (delayMs <= 0 && typeof window.requestAnimationFrame === 'function') {
        rafId = window.requestAnimationFrame(() => {
          void tick();
        });
      } else {
        timerId = window.setTimeout(() => {
          void tick();
        }, delayMs);
      }
    };

    const tick = async () => {
      if (cancelled) return;
      if (liveInFlightRef.current) {
        scheduleNext(16);
        return;
      }

      const video = showingDeviceCamera ? camera.videoRef.current : playbackVideoRef.current;
      if (!video || video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) {
        scheduleNext(30);
        return;
      }

      liveInFlightRef.current = true;
      let ranLocally = false;
      try {
        if (!localEngineFailed && analyzeLiveVideoElement) {
          try {
            await analyzeLiveVideoElement(video, showingDeviceCamera ? 'camera' : 'video');
            ranLocally = true;
          } catch (err) {
            console.error('Live detection error:', err);
            localEngineFailed = true;
          }
        }

        if (!ranLocally && !cancelled) {
          const file = await grabFrameFromVideo(video, { maxWidth: 320, quality: 0.45 });
          if (file && !cancelled) {
            await analyzeFrame(file);
          }
        }
      } finally {
        liveInFlightRef.current = false;
        if (!cancelled) {
          scheduleNext(ranLocally ? 0 : 20);
        }
      }
    };

    scheduleNext(0);
    return () => {
      cancelled = true;
      if (rafId !== undefined) window.cancelAnimationFrame(rafId);
      if (timerId !== undefined) window.clearTimeout(timerId);
    };
  }, [
    analyzeFrame,
    analyzeLiveVideoElement,
    camera.videoRef,
    liveDetectEnabled,
    showingDeviceCamera,
    showingLivePicture,
  ]);

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setShowLivePreview(false);
    setUploading(true);
    try {
      const isVideo = file.type.startsWith('video/') || /\.(mp4|mov|avi|mkv|webm|m4v)$/i.test(file.name);
      if (isVideo) {
        camera.stopCamera();
        clearLocalImage();
        resetLocalSession?.('video');
        setLiveDetectEnabled(true);
        setLocalVideoUrl((prev) => {
          if (prev) URL.revokeObjectURL(prev);
          return URL.createObjectURL(file);
        });
        toast.success('Video loaded — live detection running immediately.');
        return;
      }

      camera.stopCamera();
      clearLocalVideo();
      resetLocalSession?.('image');
      const imageObjectUrl = URL.createObjectURL(file);
      setLocalImageUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return imageObjectUrl;
      });

      if (analyzeLocalImage) {
        try {
          await analyzeLocalImage(file);
          toast.success('Image analyzed');
          return;
        } catch (err) {
          console.error('Local image analysis error:', err);
        }
      }

      const success = await uploadMedia(file);
      if (!success) {
        toast.error('Image analysis failed. Please check the model files or backend connection.');
        return;
      }

      clearLocalImage();
      toast.success('Image uploaded — analyzing...');
      const started = await startProcessing('upload', { fast: true });
      if (!started.ok) {
        toast.error(started.error || 'Uploaded, but failed to start analysis');
      }
    } finally {
      setUploading(false);
      e.target.value = '';
    }
  };

  const handleStartOrToggleAnalysis = async () => {
    if (showingLocalVideo) {
      setLiveDetectEnabled((v) => !v);
      return;
    }
    if (isProcessing) {
      await stopProcessing();
      return;
    }
    clearLocalImage();
    clearLocalVideo();
    setShowLivePreview(false);
    const res = await startProcessing();
    if (!res.ok) {
      toast.error(res.error || 'Failed to start processing');
    }
  };

  const handleStartDeviceCamera = async () => {
    clearLocalVideo();
    clearLocalImage();
    resetLocalSession?.('camera');
    setShowLivePreview(true);
    setLiveDetectEnabled(true);
    const ok = await camera.startCamera('environment');
    if (ok) {
      toast.success('Live camera started');
    }
  };

  const handleSwitchCamera = async () => {
    setShowLivePreview(true);
    const nextLabel = camera.facingMode === 'environment' ? 'Front' : 'Rear';
    const ok = await camera.switchCamera();
    if (ok) {
      toast.success(`Switched to ${nextLabel} camera`);
    }
  };

  const handleStopDeviceCamera = () => {
    camera.stopCamera();
    setShowLivePreview(false);
  };

  const detectedCount =
    data.mediaType === 'image' ? (data.instantCount ?? data.peopleCount) : data.peopleCount;

  const viewportHeightClass =
    variant === 'monitoring'
      ? 'min-h-[280px] sm:min-h-[400px] lg:min-h-[500px]'
      : 'min-h-[260px] sm:min-h-[340px] lg:min-h-[400px]';

  const gridRows = data.gridRows ?? 6;
  const gridCols = data.gridCols ?? 8;
  const mirrorX = camera.facingMode === 'user';
  const analysisActive = showingLocalVideo ? liveDetectEnabled : isProcessing;

  return (
    <div className="flex flex-col gap-3 h-full">
      {/* Main Camera / Video Preview Frame */}
      <div
        className={`monitor-card relative overflow-hidden rounded-lg flex-1 bg-black flex items-center justify-center ${viewportHeightClass}`}
      >
        {/* Exact-fit wrapper so live SVG bounding boxes align 1:1 with the <video> stream */}
        <div className={`relative inline-flex max-w-full max-h-[70vh] ${showingDeviceCamera ? 'block' : 'hidden'}`}>
          <video
            ref={camera.videoRef}
            autoPlay
            playsInline
            muted
            className={`w-auto h-auto max-w-full max-h-[70vh] block ${mirrorX ? 'scale-x-[-1]' : ''}`}
          />
          {showingDeviceCamera && (
            <DetectionOverlay data={data} gridRows={gridRows} gridCols={gridCols} mirrorX={mirrorX} />
          )}
        </div>

        {showingLocalVideo && (
          <div className="relative inline-flex max-w-full max-h-[70vh]">
            <video
              ref={playbackVideoRef}
              src={localVideoUrl ?? undefined}
              autoPlay
              muted
              loop
              playsInline
              className="w-auto h-auto max-w-full max-h-[70vh] block"
            />
            <DetectionOverlay data={data} gridRows={gridRows} gridCols={gridCols} mirrorX={false} />
          </div>
        )}

        {showingLocalImage && (
          <div className="relative inline-flex max-w-full max-h-[70vh]">
            <img
              src={localImageUrl ?? undefined}
              alt="Analyzed Image"
              className="w-auto h-auto max-w-full max-h-[70vh] block object-contain"
            />
            <DetectionOverlay data={data} gridRows={gridRows} gridCols={gridCols} mirrorX={false} />
          </div>
        )}

        {!showingLivePicture && !showingLocalImage && shouldShowBackendFeed && (
          <img
            src={feedSrc}
            alt="Crowd Analysis Feed"
            className="w-full h-full max-h-[70vh] object-contain"
          />
        )}

        {!showingLivePicture && !showingLocalImage && !shouldShowBackendFeed && (
          <div className="absolute inset-0 bg-gradient-to-br from-background via-surface to-background flex items-center justify-center p-4">
            <div className="text-center max-w-xs">
              <div className="w-14 h-14 sm:w-16 sm:h-16 border-2 border-primary/30 rounded-full flex items-center justify-center mx-auto mb-3 sm:mb-4">
                {camera.isStarting ? (
                  <Loader2 className="w-6 h-6 text-primary animate-spin" />
                ) : (
                  <Video className="w-6 h-6 text-primary/50" />
                )}
              </div>
              <p className="text-muted-foreground text-xs uppercase tracking-widest">
                {camera.isStarting
                  ? 'STARTING LIVE CAMERA...'
                  : variant === 'monitoring'
                    ? 'LIVE FEED READY'
                    : 'CAM_01 • LIVE FEED'}
              </p>
              <p className="text-[11px] text-muted-foreground/60 mt-1.5 leading-relaxed">
                {camera.isStarting
                  ? 'Allow camera access if prompted for instant live detection.'
                  : 'Start your camera for instant live detection, or upload an image/video.'}
              </p>
            </div>
          </div>
        )}

        <div className="video-overlay absolute inset-0 pointer-events-none" />

        {/* Top HUD (non-interactive, compact on mobile) */}
        <div className="absolute top-2.5 left-2.5 right-2.5 sm:top-4 sm:left-4 sm:right-4 flex flex-wrap items-start justify-between gap-2 pointer-events-none">
          <div className="flex flex-wrap gap-2">
            <div className="bg-background/70 backdrop-blur-md px-2.5 py-1 sm:px-3 sm:py-1.5 rounded border border-border/30">
              <span className="text-[9px] sm:text-[10px] text-muted-foreground block leading-none mb-0.5">
                {showingLivePicture ? 'LIVE' : 'CAM_01'}
              </span>
              <span className="text-[11px] sm:text-xs font-mono tracking-tight text-foreground">
                {showingDeviceCamera
                  ? camera.facingMode === 'environment'
                    ? 'REAR (ENV)'
                    : 'FRONT (USER)'
                  : showingLocalVideo
                    ? 'VIDEO'
                    : data.timestamp}
              </span>
            </div>

            <div className="bg-background/70 backdrop-blur-md px-2.5 py-1 sm:px-3 sm:py-1.5 rounded border border-border/30">
              <span className="text-[9px] sm:text-[10px] text-muted-foreground block leading-none mb-0.5">
                {showingLivePicture ? 'LIVE' : 'COUNT STATUS'}
              </span>
              <span className="text-[11px] sm:text-xs font-mono tracking-tight text-foreground">
                {showingLivePicture
                  ? liveDetectEnabled
                    ? 'Live'
                    : 'Paused'
                  : data.counting
                    ? `Still counting (${data.processingSeconds ?? 0}s)`
                    : data.blurDetected
                      ? 'Count complete (Blur enhanced)'
                      : 'Count complete'}
              </span>
            </div>

            {variant === 'monitoring' && (
              <div className="hidden sm:block bg-background/70 backdrop-blur-md px-3 py-1.5 rounded border border-border/30">
                <span className="text-[10px] text-muted-foreground block leading-none mb-0.5">MODEL</span>
                <span className="text-xs text-foreground">YOLOv8n • Instant Live</span>
              </div>
            )}
          </div>
        </div>

        {/* Bottom HUD */}
        <div className="absolute bottom-2.5 left-2.5 right-2.5 sm:bottom-4 sm:left-4 sm:right-4 flex justify-between items-end gap-2 pointer-events-none">
          <div className="bg-background/75 backdrop-blur-md px-3 py-1.5 sm:px-4 sm:py-2.5 rounded border border-border/30">
            <span className="text-[9px] sm:text-[10px] text-muted-foreground block">
              {variant === 'monitoring' ? 'PERSONS DETECTED' : 'DETECTED'}
            </span>
            <span className="text-2xl sm:text-4xl lg:text-5xl data-value text-foreground leading-none">
              {detectedCount}
            </span>
          </div>
          <RiskBadge risk={data.riskLevel} size="lg" />
        </div>
      </div>

      {/* Camera / Permission Error Banner */}
      {camera.error && (
        <div
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-xs text-destructive-foreground flex items-start gap-2"
        >
          <CameraOff className="w-4 h-4 text-destructive shrink-0 mt-0.5" />
          <div className="space-y-0.5">
            <p className="font-semibold text-destructive">Camera Notice</p>
            <p className="text-foreground/90 leading-relaxed">{camera.error}</p>
          </div>
        </div>
      )}

      {camera.info && !camera.error && (
        <div className="rounded-md border border-border/40 bg-secondary/40 px-3 py-2 text-xs text-muted-foreground">
          {camera.info}
        </div>
      )}

      {/* Backend Video Error Banner */}
      {!showingLivePicture && !showingLocalImage && data.videoOpenError && (
        <div className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
          {data.videoOpenError}
        </div>
      )}

      {/* Accessible Mobile & Desktop Controls Bar */}
      <div className="monitor-card p-3 flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">
            Camera &amp; Media Controls
          </span>
          {camera.isActive && (
            <span className="text-[10px] font-mono text-primary flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-primary animate-pulse" />
              {camera.facingMode === 'environment' ? 'Rear Camera Active' : 'Front Camera Active'}
              {showingLivePicture && liveDetectEnabled ? ' • Live' : ''}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Device / Smartphone Camera Controls */}
          {!camera.isActive ? (
            <Button
              type="button"
              size="sm"
              className="min-h-[40px] flex-1 sm:flex-none gap-2 text-xs font-semibold"
              onClick={handleStartDeviceCamera}
              disabled={camera.isStarting}
            >
              {camera.isStarting ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Camera className="w-4 h-4" />
              )}
              {camera.isStarting ? 'Starting Camera...' : 'Start Camera'}
            </Button>
          ) : (
            <>
              {showingDeviceCamera ? (
                <Button
                  type="button"
                  variant={liveDetectEnabled ? 'default' : 'secondary'}
                  size="sm"
                  className="min-h-[40px] flex-1 sm:flex-none gap-2 text-xs font-semibold"
                  onClick={() => setLiveDetectEnabled((v) => !v)}
                >
                  {liveDetectEnabled ? (
                    <>
                      <Activity className="w-4 h-4 animate-pulse" /> Live Detect: ON
                    </>
                  ) : (
                    <>
                      <Pause className="w-4 h-4" /> Live Detect: OFF
                    </>
                  )}
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  className="min-h-[40px] flex-1 sm:flex-none gap-2 text-xs font-semibold"
                  onClick={() => {
                    clearLocalImage();
                    clearLocalVideo();
                    setShowLivePreview(true);
                  }}
                >
                  <Eye className="w-4 h-4" />
                  Live Camera Preview
                </Button>
              )}

              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="min-h-[40px] flex-1 sm:flex-none gap-2 text-xs"
                onClick={handleSwitchCamera}
                disabled={camera.isStarting}
              >
                {camera.hasMultipleCameras ? (
                  <SwitchCamera className="w-4 h-4" />
                ) : (
                  <FlipHorizontal className="w-4 h-4" />
                )}
                Switch Camera ({camera.facingMode === 'environment' ? 'Rear' : 'Front'})
              </Button>

              <Button
                type="button"
                variant="destructive"
                size="sm"
                className="min-h-[40px] gap-2 text-xs"
                onClick={handleStopDeviceCamera}
              >
                <CameraOff className="w-4 h-4" />
                Stop Camera
              </Button>
            </>
          )}

          {/* Upload & Analysis Controls */}
          <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto sm:ml-auto pt-1 sm:pt-0 border-t sm:border-t-0 border-border/20">
            <Input
              type="file"
              accept="video/*,image/*,.mp4,.mov,.avi,.mkv,.webm,.m4v,.jpg,.jpeg,.png,.webp"
              className="hidden"
              ref={fileInputRef}
              onChange={handleUpload}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-[40px] flex-1 sm:flex-none gap-2 text-xs"
              onClick={() => fileInputRef.current?.click()}
              disabled={uploading || isProcessing}
            >
              <Upload className="w-3.5 h-3.5" />
              {uploading ? 'Analyzing...' : 'Upload Media'}
            </Button>

            <Button
              type="button"
              variant={analysisActive ? 'destructive' : 'outline'}
              size="sm"
              className="min-h-[40px] flex-1 sm:flex-none gap-2 text-xs"
              onClick={handleStartOrToggleAnalysis}
              disabled={uploading}
            >
              {analysisActive ? (
                <>
                  <Square className="w-3.5 h-3.5" /> Stop Analysis
                </>
              ) : (
                <>
                  <Play className="w-3.5 h-3.5" /> Start Analysis
                </>
              )}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

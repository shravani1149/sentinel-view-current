import { createContext, createElement, useContext, useState, useEffect, useCallback, useRef, type ReactNode } from 'react';
import { apiUrl } from '@/lib/api';
import {
  detectFromSource,
  resetLiveDetectorState,
  warmupYoloDetector,
  type DetectionResult,
} from '@/lib/yoloDetector';

export type RiskLevel = 'safe' | 'warning' | 'danger';

export interface CrowdData {
  peopleCount: number;
  instantCount?: number;
  uniqueCount?: number;
  harmfulObjectCount?: number;
  harmfulObjectLabels?: string[];
  frameVersion?: number;
  threshold: number;
  riskLevel: RiskLevel;
  counting?: boolean;
  mediaType?: 'video' | 'image' | 'camera' | null;
  processingSeconds?: number;
  countMode?: string;
  gridRows?: number;
  gridCols?: number;
  occupiedCells?: number;
  occupancyRatio?: number;
  estimatedCapacity?: number;
  densityEstimate?: number;
  harmfulDetectionEnabled?: boolean;
  fireDetected?: boolean;
  fireConfidence?: number;
  blurDetected?: boolean;
  blurScore?: number;
  headBoxes?: [number, number, number, number][];
  harmfulBoxes?: { label: string; conf: number; box: [number, number, number, number] }[];
  videoOpenError?: string;
  timestamp: string;
  trendData: { time: string; count: number }[];
  logs: { timestamp: string; event: string; count: number; status: string }[];
  alerts: { timestamp: string; count: number; risk: RiskLevel; triggered: boolean }[];
}

export interface CapacityPayload {
  gridRows: number;
  gridCols: number;
  peoplePerCell: number;
}

function computeRiskLevel(count: number, threshold: number, hasDangerHazard: boolean): RiskLevel {
  if (hasDangerHazard) return 'danger';
  const safeThreshold = Math.max(1, threshold);
  const ratio = count / safeThreshold;
  if (ratio >= 0.8) return 'danger';
  if (ratio >= 0.5) return 'warning';
  return 'safe';
}

async function fetchWithTimeout(input: string, init?: RequestInit, timeoutMs = 4000): Promise<Response> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    window.clearTimeout(timer);
  }
}

function useCrowdDataInternal() {
  const [threshold, setThreshold] = useState(50);
  const [autoAlert, setAutoAlert] = useState(true);
  const [isProcessing, setIsProcessing] = useState(false);
  const [backendConnected, setBackendConnected] = useState(true);
  const localSessionActiveRef = useRef(false);
  const peoplePerCellRef = useRef(2);
  const [data, setData] = useState<CrowdData>(() => ({
    peopleCount: 0,
    instantCount: 0,
    uniqueCount: 0,
    harmfulObjectCount: 0,
    harmfulObjectLabels: [],
    frameVersion: 0,
    threshold: 50,
    riskLevel: 'safe',
    counting: false,
    mediaType: null,
    processingSeconds: 0,
    gridRows: 6,
    gridCols: 8,
    occupiedCells: 0,
    occupancyRatio: 0,
    estimatedCapacity: 96,
    densityEstimate: 0,
    harmfulDetectionEnabled: true,
    fireDetected: false,
    fireConfidence: 0,
    blurDetected: false,
    blurScore: 0,
    headBoxes: [],
    harmfulBoxes: [],
    videoOpenError: '',
    timestamp: new Date().toLocaleTimeString(),
    trendData: [],
    logs: [],
    alerts: [],
  }));

  const dataRef = useRef(data);
  dataRef.current = data;

  useEffect(() => {
    void warmupYoloDetector();
  }, []);

  const fetchStats = useCallback(async () => {
    if (localSessionActiveRef.current) return;
    try {
      const response = await fetchWithTimeout(apiUrl('/stats'), undefined, 4000);
      if (localSessionActiveRef.current) return;
      if (response.ok) {
        const stats = await response.json();
        setBackendConnected(true);
        if (typeof stats.threshold === 'number') {
          setThreshold(stats.threshold);
        }
        setData(prev => ({
          ...prev,
          ...stats,
          threshold: stats.threshold ?? prev.threshold,
          counting: Boolean(stats.counting),
        }));
      }
    } catch {
      setBackendConnected(false);
    }
  }, []);

  const checkHealth = useCallback(async () => {
    try {
      const response = await fetchWithTimeout(apiUrl('/health'), undefined, 4000);
      if (response.ok) {
        const health = await response.json();
        setBackendConnected(true);
        setIsProcessing(Boolean(health.processing));
      }
    } catch {
      setBackendConnected(false);
    }
  }, []);

  useEffect(() => {
    fetchStats();
    checkHealth();
    const statsInterval = window.setInterval(fetchStats, 1000);
    const healthInterval = window.setInterval(checkHealth, 5000);
    return () => {
      window.clearInterval(statsInterval);
      window.clearInterval(healthInterval);
    };
  }, [fetchStats, checkHealth]);

  const applyLocalDetection = useCallback(
    (result: DetectionResult, mediaType: 'camera' | 'video' | 'image') => {
      localSessionActiveRef.current = true;
      setBackendConnected(true);
      const now = new Date().toLocaleTimeString();

      setData(prev => {
        const currentThreshold = prev.threshold || 50;
        const risk = computeRiskLevel(
          result.peopleCount,
          currentThreshold,
          result.harmfulBoxes.length > 0,
        );
        const countChanged = result.peopleCount !== prev.peopleCount;
        const isFirstImage = mediaType === 'image';

        const nextTrend = isFirstImage
          ? [{ time: now, count: result.peopleCount }]
          : [...prev.trendData, { time: now, count: result.peopleCount }].slice(-100);

        const nextLogs = [...prev.logs];
        if (isFirstImage || countChanged || nextLogs.length === 0) {
          const eventLabel =
            mediaType === 'image'
              ? 'Image Count Complete'
              : mediaType === 'video'
                ? 'Live Video Update'
                : 'Live Camera Update';
          nextLogs.unshift({
            timestamp: now,
            event: eventLabel,
            count: result.peopleCount,
            status: risk === 'safe' ? 'OK' : risk.toUpperCase(),
          });
        }
        if (result.harmfulLabels.length > 0 && (isFirstImage || countChanged || prev.harmfulObjectCount === 0)) {
          nextLogs.unshift({
            timestamp: now,
            event: `Harmful Object Alert: ${result.harmfulLabels.join(', ')}`,
            count: result.peopleCount,
            status: 'DANGER',
          });
        }
        if (nextLogs.length > 20) nextLogs.length = 20;

        const nextAlerts = isFirstImage ? [] : [...prev.alerts];
        if (risk !== 'safe') {
          const prevAlert = nextAlerts[0];
          if (!prevAlert || prevAlert.risk !== risk || prevAlert.count !== result.peopleCount) {
            nextAlerts.unshift({
              timestamp: now,
              count: result.peopleCount,
              risk,
              triggered: true,
            });
            if (nextAlerts.length > 20) nextAlerts.length = 20;
          }
        }

        return {
          ...prev,
          frameVersion: (prev.frameVersion ?? 0) + 1,
          peopleCount: result.peopleCount,
          instantCount: result.peopleCount,
          uniqueCount: mediaType === 'image' ? result.peopleCount : Math.max(prev.uniqueCount ?? 0, result.peopleCount),
          harmfulObjectCount: result.harmfulLabels.length,
          harmfulObjectLabels: result.harmfulLabels,
          occupiedCells: result.occupiedCells,
          occupancyRatio: result.occupancyRatio,
          estimatedCapacity: result.estimatedCapacity,
          densityEstimate: result.densityEstimate,
          riskLevel: risk,
          counting: false,
          mediaType,
          processingSeconds: Math.round((result.processingMs / 1000) * 100) / 100,
          timestamp: now,
          headBoxes: result.headBoxes,
          harmfulBoxes: result.harmfulBoxes,
          fireDetected: false,
          fireConfidence: 0,
          blurDetected: false,
          blurScore: 0,
          videoOpenError: '',
          trendData: nextTrend,
          logs: nextLogs,
          alerts: nextAlerts,
        };
      });
    },
    [],
  );

  const resetLocalSession = useCallback((mediaType?: 'camera' | 'video' | 'image' | null) => {
    resetLiveDetectorState();
    localSessionActiveRef.current = true;
    const now = new Date().toLocaleTimeString();
    setData(prev => ({
      ...prev,
      peopleCount: 0,
      instantCount: 0,
      uniqueCount: 0,
      harmfulObjectCount: 0,
      harmfulObjectLabels: [],
      occupiedCells: 0,
      occupancyRatio: 0,
      densityEstimate: 0,
      riskLevel: 'safe',
      counting: false,
      mediaType: mediaType ?? prev.mediaType,
      headBoxes: [],
      harmfulBoxes: [],
      fireDetected: false,
      fireConfidence: 0,
      videoOpenError: '',
      timestamp: now,
      trendData: [],
      alerts: [],
    }));
  }, []);

  const analyzeLiveVideoElement = useCallback(
    async (video: HTMLVideoElement, mediaType: 'camera' | 'video'): Promise<boolean> => {
      if (video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) {
        return false;
      }
      const snapshot = dataRef.current;
      const result = await detectFromSource(video, video.videoWidth, video.videoHeight, {
        mode: mediaType,
        gridRows: snapshot.gridRows ?? 6,
        gridCols: snapshot.gridCols ?? 8,
        peoplePerCell: peoplePerCellRef.current,
        harmfulDetectionEnabled: snapshot.harmfulDetectionEnabled ?? true,
        personConfThreshold: 0.12,
      });
      applyLocalDetection(result, mediaType);
      return true;
    },
    [applyLocalDetection],
  );

  const analyzeLocalImage = useCallback(
    async (file: File): Promise<boolean> => {
      resetLiveDetectorState();
      const objectUrl = URL.createObjectURL(file);
      try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = () => reject(new Error('Failed to decode image'));
          el.src = objectUrl;
        });

        const snapshot = dataRef.current;
        const result = await detectFromSource(img, img.naturalWidth || img.width, img.naturalHeight || img.height, {
          mode: 'image',
          gridRows: snapshot.gridRows ?? 6,
          gridCols: snapshot.gridCols ?? 8,
          peoplePerCell: peoplePerCellRef.current,
          harmfulDetectionEnabled: snapshot.harmfulDetectionEnabled ?? true,
          personConfThreshold: 0.08,
        });
        applyLocalDetection(result, 'image');
        return true;
      } finally {
        URL.revokeObjectURL(objectUrl);
      }
    },
    [applyLocalDetection],
  );

  const startProcessing = useCallback(async (
    source?: 'camera' | 'upload',
    options?: { fast?: boolean; keepHistory?: boolean },
  ) => {
    localSessionActiveRef.current = false;
    try {
      const bodyPayload: Record<string, unknown> = {};
      if (source) bodyPayload.source = source;
      if (options?.fast) bodyPayload.fast = true;
      if (options?.keepHistory) bodyPayload.keepHistory = true;

      const init: RequestInit = Object.keys(bodyPayload).length > 0
        ? {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(bodyPayload),
          }
        : { method: 'POST' };

      const response = await fetch(apiUrl('/start'), init);
      const payload = await response.json().catch(() => ({}));
      if (response.ok) {
        setIsProcessing(Boolean(payload.counting));
        await fetchStats();
        await checkHealth();
        return { ok: true, payload };
      } else {
        console.error('Start processing failed:', payload);
        return { ok: false, error: payload.error || 'Failed to start processing' };
      }
    } catch (error) {
      console.error('Error starting processing:', error);
      return { ok: false, error: 'Unable to reach backend server' };
    }
  }, [checkHealth, fetchStats]);

  const stopProcessing = useCallback(async () => {
    localSessionActiveRef.current = false;
    setIsProcessing(false);
    try {
      const response = await fetchWithTimeout(apiUrl('/stop'), { method: 'POST' }, 4000);
      if (response.ok) {
        await fetchStats();
        await checkHealth();
      }
    } catch (error) {
      console.error('Error stopping processing:', error);
    }
  }, [checkHealth, fetchStats]);

  const uploadMedia = useCallback(async (file: File, options?: { keepHistory?: boolean }) => {
    localSessionActiveRef.current = false;
    const formData = new FormData();
    formData.append('media', file);
    if (options?.keepHistory) {
      formData.append('keepHistory', '1');
    }
    try {
      const response = await fetch(apiUrl('/upload'), {
        method: 'POST',
        body: formData,
      });
      setIsProcessing(false);
      await fetchStats();
      await checkHealth();
      return response.ok;
    } catch (error) {
      console.error('Error uploading media:', error);
      return false;
    }
  }, [checkHealth, fetchStats]);

  const analyzeFrame = useCallback(async (file: File) => {
    const formData = new FormData();
    formData.append('frame', file);

    try {
      const response = await fetch(apiUrl('/frame'), {
        method: 'POST',
        body: formData,
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        console.error('Live frame analysis failed:', payload);
        return false;
      }

      setBackendConnected(true);
      setData(prev => ({
        ...prev,
        ...payload,
        threshold: payload.threshold ?? prev.threshold,
        counting: Boolean(payload.counting),
      }));
      return true;
    } catch (error) {
      setBackendConnected(false);
      console.error('Error analyzing live camera frame:', error);
      return false;
    }
  }, []);

  const clearLogs = useCallback(() => {
    setData(prev => ({ ...prev, logs: [], alerts: [] }));
  }, []);

  const setThresholdOnBackend = useCallback(async (val: number) => {
    setThreshold(val);
    setData(prev => ({
      ...prev,
      threshold: val,
      riskLevel: computeRiskLevel(
        prev.peopleCount,
        val,
        (prev.harmfulObjectCount ?? 0) > 0 || Boolean(prev.fireDetected),
      ),
    }));
    try {
      const response = await fetchWithTimeout(apiUrl('/threshold'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ threshold: val }),
      }, 4000);
      if (response.ok) {
        await fetchStats();
        return true;
      }
      return localSessionActiveRef.current;
    } catch {
      return localSessionActiveRef.current;
    }
  }, [fetchStats]);

  const updateCapacity = useCallback(async (payload: CapacityPayload) => {
    peoplePerCellRef.current = payload.peoplePerCell;
    const estCap = Math.round(payload.gridRows * payload.gridCols * payload.peoplePerCell);
    setData(prev => ({
      ...prev,
      gridRows: payload.gridRows,
      gridCols: payload.gridCols,
      estimatedCapacity: estCap,
    }));
    try {
      const response = await fetchWithTimeout(apiUrl('/capacity'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }, 4000);
      const result = await response.json().catch(() => ({}));
      if (response.ok) {
        await fetchStats();
        return { ok: true, data: result };
      }
      return localSessionActiveRef.current
        ? { ok: true, data: { estimatedCapacity: estCap } }
        : { ok: false, error: result.error || 'Failed to update capacity' };
    } catch {
      return localSessionActiveRef.current
        ? { ok: true, data: { estimatedCapacity: estCap } }
        : { ok: false, error: 'Unable to reach backend server' };
    }
  }, [fetchStats]);

  const setHarmfulMode = useCallback(async (enabled: boolean) => {
    setData(prev => ({
      ...prev,
      harmfulDetectionEnabled: enabled,
      ...(enabled ? {} : { harmfulObjectCount: 0, harmfulObjectLabels: [], harmfulBoxes: [] }),
    }));
    try {
      const response = await fetchWithTimeout(apiUrl('/harmful_mode'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      }, 4000);
      const result = await response.json().catch(() => ({}));
      if (response.ok) {
        await fetchStats();
        return { ok: true, enabled: Boolean(result.enabled) };
      }
      return localSessionActiveRef.current
        ? { ok: true, enabled }
        : { ok: false, error: result.error || 'Failed to update harmful detection mode' };
    } catch {
      return localSessionActiveRef.current
        ? { ok: true, enabled }
        : { ok: false, error: 'Unable to reach backend server' };
    }
  }, [fetchStats]);

  return {
    data,
    threshold,
    setThreshold: setThresholdOnBackend,
    autoAlert,
    setAutoAlert,
    clearLogs,
    isProcessing,
    backendConnected,
    startProcessing,
    stopProcessing,
    uploadMedia,
    analyzeFrame,
    analyzeLocalImage,
    analyzeLiveVideoElement,
    resetLocalSession,
    updateCapacity,
    setHarmfulMode,
  };
}

type CrowdDataContextValue = ReturnType<typeof useCrowdDataInternal>;

const CrowdDataContext = createContext<CrowdDataContextValue | null>(null);

export function CrowdDataProvider({ children }: { children: ReactNode }) {
  const value = useCrowdDataInternal();
  return createElement(CrowdDataContext.Provider, { value }, children);
}

export function useCrowdData() {
  const ctx = useContext(CrowdDataContext);
  if (!ctx) {
    throw new Error('useCrowdData must be used inside CrowdDataProvider');
  }
  return ctx;
}

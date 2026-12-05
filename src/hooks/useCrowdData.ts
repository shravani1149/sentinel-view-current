import { createContext, createElement, useContext, useState, useEffect, useCallback, type ReactNode } from 'react';
import { apiUrl } from '@/lib/api';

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

function useCrowdDataInternal() {
  const [threshold, setThreshold] = useState(50);
  const [autoAlert, setAutoAlert] = useState(true);
  const [isProcessing, setIsProcessing] = useState(false);
  const [backendConnected, setBackendConnected] = useState(true);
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

  const fetchStats = useCallback(async () => {
    try {
      const response = await fetch(apiUrl('/stats'));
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
    } catch (error) {
      setBackendConnected(false);
      console.error('Error fetching stats:', error);
    }
  }, []);

  const checkHealth = useCallback(async () => {
    try {
      const response = await fetch(apiUrl('/health'));
      if (response.ok) {
        const health = await response.json();
        setBackendConnected(true);
        setIsProcessing(Boolean(health.processing));
      }
    } catch (error) {
      setBackendConnected(false);
      console.error('Error checking health:', error);
    }
  }, []);

  useEffect(() => {
    fetchStats();
    checkHealth();
    const interval = setInterval(() => {
      fetchStats();
      checkHealth();
    }, 350);
    return () => clearInterval(interval);
  }, [fetchStats, checkHealth]);

  const startProcessing = useCallback(async (
    source?: 'camera' | 'upload',
    options?: { fast?: boolean; keepHistory?: boolean },
  ) => {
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
    try {
      const response = await fetch(apiUrl('/stop'), { method: 'POST' });
      if (response.ok) {
        setIsProcessing(false);
        await fetchStats();
        await checkHealth();
      }
    } catch (error) {
      console.error('Error stopping processing:', error);
    }
  }, [checkHealth, fetchStats]);

  const uploadMedia = useCallback(async (file: File, options?: { keepHistory?: boolean }) => {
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

  const clearLogs = useCallback(() => {
    setData(prev => ({ ...prev, logs: [], alerts: [] }));
  }, []);

  const setThresholdOnBackend = useCallback(async (val: number) => {
    try {
      const response = await fetch(apiUrl('/threshold'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ threshold: val }),
      });
      if (response.ok) {
        setThreshold(val);
        await fetchStats();
        return true;
      }
      return false;
    } catch (error) {
      console.error('Error updating threshold:', error);
      return false;
    }
  }, [fetchStats]);

  const updateCapacity = useCallback(async (payload: CapacityPayload) => {
    try {
      const response = await fetch(apiUrl('/capacity'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const result = await response.json().catch(() => ({}));
      if (response.ok) {
        await fetchStats();
        return { ok: true, data: result };
      }
      return { ok: false, error: result.error || 'Failed to update capacity' };
    } catch (error) {
      console.error('Error updating capacity:', error);
      return { ok: false, error: 'Unable to reach backend server' };
    }
  }, [fetchStats]);

  const setHarmfulMode = useCallback(async (enabled: boolean) => {
    try {
      const response = await fetch(apiUrl('/harmful_mode'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      const result = await response.json().catch(() => ({}));
      if (response.ok) {
        await fetchStats();
        return { ok: true, enabled: Boolean(result.enabled) };
      }
      return { ok: false, error: result.error || 'Failed to update harmful detection mode' };
    } catch (error) {
      console.error('Error updating harmful mode:', error);
      return { ok: false, error: 'Unable to reach backend server' };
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

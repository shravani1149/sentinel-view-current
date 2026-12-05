import { useEffect, useState } from 'react';
import { ChevronDown, ChevronUp, Sliders, Video, FileVideo } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import type { CapacityPayload, CrowdData } from '@/hooks/useCrowdData';

interface DensityControlsPanelProps {
  data: CrowdData;
  onUpdateCapacity: (payload: CapacityPayload) => Promise<{ ok: boolean; data?: { estimatedCapacity?: number }; error?: string }>;
  onSetThreshold: (val: number) => Promise<boolean>;
  onSetHarmfulMode: (enabled: boolean) => Promise<{ ok: boolean; enabled?: boolean; error?: string }>;
  onStartSource: (source: 'camera' | 'upload') => Promise<{ ok: boolean; error?: string }>;
  onStop: () => Promise<void>;
  defaultExpanded?: boolean;
}

export function DensityControlsPanel({
  data,
  onUpdateCapacity,
  onSetThreshold,
  onSetHarmfulMode,
  onStartSource,
  onStop,
  defaultExpanded = false,
}: DensityControlsPanelProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [gridRows, setGridRows] = useState<string>(String(data.gridRows ?? 6));
  const [gridCols, setGridCols] = useState<string>(String(data.gridCols ?? 8));
  const [ppc, setPpc] = useState<string>('2.00');
  const [thresholdInput, setThresholdInput] = useState<string>(String(data.threshold ?? 50));
  const [savingCap, setSavingCap] = useState(false);
  const [savingThr, setSavingThr] = useState(false);
  const [startingSource, setStartingSource] = useState<'camera' | 'upload' | null>(null);

  useEffect(() => {
    const rows = Number(data.gridRows ?? 6);
    const cols = Number(data.gridCols ?? 8);
    const estCap = Number(data.estimatedCapacity ?? 96);
    setGridRows(String(rows));
    setGridCols(String(cols));
    if (rows * cols > 0) {
      setPpc((estCap / (rows * cols)).toFixed(2));
    }
  }, [data.gridRows, data.gridCols, data.estimatedCapacity]);

  useEffect(() => {
    setThresholdInput(String(data.threshold ?? 50));
  }, [data.threshold]);

  const occupancyPct =
    typeof data.occupancyRatio === 'number' ? `${(data.occupancyRatio * 100).toFixed(1)}%` : '-';

  const handleSaveCapacity = async () => {
    setSavingCap(true);
    const res = await onUpdateCapacity({
      gridRows: Number(gridRows || 6),
      gridCols: Number(gridCols || 8),
      peoplePerCell: Number(ppc || 2),
    });
    setSavingCap(false);
    if (res.ok) {
      toast.success(`Capacity updated (${res.data?.estimatedCapacity ?? ''})`);
    } else {
      toast.error(res.error || 'Failed to update capacity');
    }
  };

  const handleSaveThreshold = async () => {
    const val = parseInt(thresholdInput || '50', 10);
    if (!Number.isFinite(val) || val < 1) {
      toast.error('Enter a threshold >= 1');
      return;
    }
    setSavingThr(true);
    const ok = await onSetThreshold(val);
    setSavingThr(false);
    if (ok) {
      toast.success(`Threshold updated to ${val}`);
    } else {
      toast.error('Failed to update threshold');
    }
  };

  const handleStartSource = async (source: 'camera' | 'upload') => {
    setStartingSource(source);
    await onStop();
    await new Promise((r) => setTimeout(r, 250));
    const res = await onStartSource(source);
    setStartingSource(null);
    if (res.ok) {
      toast.success(source === 'camera' ? 'Server camera started' : 'Uploaded media analysis started');
    } else {
      toast.error(res.error || 'Failed to start');
    }
  };

  return (
    <div className="monitor-card p-4">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="w-full flex items-center justify-between gap-3 text-left"
      >
        <div className="flex items-center gap-2 min-w-0">
          <Sliders className="w-4 h-4 text-primary shrink-0" />
          <div className="min-w-0">
            <span className="label-text block">Grid Size, Threshold &amp; Detection Settings</span>
            <span className="text-[11px] font-mono text-muted-foreground block truncate mt-0.5">
              Grid: {data.gridRows ?? 6}x{data.gridCols ?? 8} • Capacity: {data.estimatedCapacity ?? 96} • Threshold: {data.threshold}
            </span>
          </div>
        </div>
        <span className="inline-flex items-center gap-1.5 rounded border border-border/40 bg-secondary/40 px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-foreground shrink-0">
          {expanded ? 'Hide' : 'Configure'}
          {expanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
        </span>
      </button>

      {expanded && (
        <div className="mt-4 pt-4 border-t border-border/20 grid grid-cols-1 md:grid-cols-3 gap-4">
          {/* Grid Capacity */}
          <div className="space-y-3">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-primary">
              Grid Density Settings
            </div>
            <div className="grid grid-cols-3 gap-2">
              <label className="text-[11px] text-muted-foreground">
                Rows
                <Input
                  type="number"
                  min={2}
                  max={20}
                  value={gridRows}
                  onChange={(e) => setGridRows(e.target.value)}
                  className="mt-1 h-9 text-xs"
                />
              </label>
              <label className="text-[11px] text-muted-foreground">
                Cols
                <Input
                  type="number"
                  min={2}
                  max={20}
                  value={gridCols}
                  onChange={(e) => setGridCols(e.target.value)}
                  className="mt-1 h-9 text-xs"
                />
              </label>
              <label className="text-[11px] text-muted-foreground">
                Per Cell
                <Input
                  type="number"
                  min={0.1}
                  max={10}
                  step={0.1}
                  value={ppc}
                  onChange={(e) => setPpc(e.target.value)}
                  className="mt-1 h-9 text-xs"
                />
              </label>
            </div>
            <Button
              type="button"
              size="sm"
              className="w-full h-9 text-xs"
              onClick={handleSaveCapacity}
              disabled={savingCap}
            >
              {savingCap ? 'Applying...' : 'Apply Capacity'}
            </Button>
          </div>

          {/* Threshold & Harmful Object Detection */}
          <div className="space-y-3">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-warning">
              Risk &amp; Safety Rules
            </div>
            <div className="flex items-end gap-2">
              <label className="flex-1 text-[11px] text-muted-foreground">
                Crowd Risk Threshold
                <Input
                  type="number"
                  min={1}
                  max={100000}
                  value={thresholdInput}
                  onChange={(e) => setThresholdInput(e.target.value)}
                  className="mt-1 h-9 text-xs"
                />
              </label>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="h-9 text-xs shrink-0"
                onClick={handleSaveThreshold}
                disabled={savingThr}
              >
                {savingThr ? 'Saving...' : 'Apply'}
              </Button>
            </div>
            <div className="flex items-center justify-between gap-3 rounded border border-border/20 px-3 py-2">
              <span className="text-xs text-foreground">Harmful Object Detection</span>
              <Switch
                checked={Boolean(data.harmfulDetectionEnabled)}
                onCheckedChange={async (checked) => {
                  const res = await onSetHarmfulMode(checked);
                  if (res.ok) {
                    toast.success(`Harmful detection: ${res.enabled ? 'ON' : 'OFF'}`);
                  } else {
                    toast.error(res.error || 'Failed to toggle harmful detection');
                  }
                }}
              />
            </div>
          </div>

          {/* Server Source Selection */}
          <div className="space-y-3">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              Server Analysis Source
            </div>
            <div className="flex flex-col gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="w-full h-9 text-xs gap-2"
                onClick={() => handleStartSource('camera')}
                disabled={startingSource !== null}
              >
                <Video className="w-3.5 h-3.5" />
                {startingSource === 'camera' ? 'Starting...' : 'Start Server Webcam'}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="w-full h-9 text-xs gap-2"
                onClick={() => handleStartSource('upload')}
                disabled={startingSource !== null}
              >
                <FileVideo className="w-3.5 h-3.5" />
                {startingSource === 'upload' ? 'Starting...' : 'Analyze Uploaded Media'}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

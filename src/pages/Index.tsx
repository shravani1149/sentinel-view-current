import { useCrowdData } from '@/hooks/useCrowdData';
import { CrowdTrendChart } from '@/components/CrowdTrendChart';
import { AlertBanner } from '@/components/AlertBanner';
import { CameraFeedPanel } from '@/components/CameraFeedPanel';
import { DensityControlsPanel } from '@/components/DensityControlsPanel';
import { useState } from 'react';

const Dashboard = () => {
  const {
    data,
    isProcessing,
    startProcessing,
    stopProcessing,
    uploadMedia,
    analyzeFrame,
    analyzeLocalImage,
    analyzeLiveVideoElement,
    resetLocalSession,
    updateCapacity,
    setThreshold,
    setHarmfulMode,
  } = useCrowdData();
  const [alertDismissed, setAlertDismissed] = useState(false);

  const showAlert = data.riskLevel === 'danger' && !alertDismissed;
  const displayedCount = data.mediaType === 'image' ? (data.instantCount ?? data.peopleCount) : data.peopleCount;
  const progressPct = data.threshold > 0 ? Math.min(100, (displayedCount / data.threshold) * 100) : 0;

  return (
    <>
      <AlertBanner show={showAlert} onDismiss={() => setAlertDismissed(true)} />
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 h-full">
        {/* Video / Smartphone Camera Feed */}
        <div className="lg:col-span-2 lg:row-span-2">
          <CameraFeedPanel
            data={data}
            isProcessing={isProcessing}
            startProcessing={startProcessing}
            stopProcessing={stopProcessing}
            uploadMedia={uploadMedia}
            analyzeFrame={analyzeFrame}
            analyzeLocalImage={analyzeLocalImage}
            analyzeLiveVideoElement={analyzeLiveVideoElement}
            resetLocalSession={resetLocalSession}
            variant="dashboard"
          />
        </div>

        {/* Current Occupancy */}
        <div className="monitor-card p-4 sm:p-6 flex flex-col justify-center">
          <span className="label-text mb-2">Current Occupancy</span>
          <div className="flex items-baseline gap-2">
            <span className="text-4xl sm:text-5xl lg:text-6xl data-value text-foreground">
              {displayedCount}
            </span>
            <span className="text-lg sm:text-xl font-medium text-muted-foreground/30">/ {data.threshold}</span>
          </div>
          <p className="text-[11px] text-muted-foreground mt-2">
            Unique seen: {data.uniqueCount ?? data.peopleCount} • Occupied cells: {data.occupiedCells ?? 0}
          </p>
          <p className="text-[11px] text-muted-foreground mt-1">
            Harmful objects: {data.harmfulObjectCount ?? 0}
            {(data.harmfulObjectLabels?.length ?? 0) > 0 ? ` (${data.harmfulObjectLabels?.join(', ')})` : ''}
          </p>
          <div className="w-full bg-muted/30 h-1.5 mt-5 sm:mt-6 rounded-full overflow-hidden">
            <div
              className="h-full rounded-full transition-all duration-500"
              style={{
                width: `${progressPct}%`,
                backgroundColor:
                  data.riskLevel === 'danger'
                    ? 'hsl(0, 100%, 60%)'
                    : data.riskLevel === 'warning'
                    ? 'hsl(45, 100%, 50%)'
                    : 'hsl(150, 100%, 50%)',
              }}
            />
          </div>
          <div className="flex justify-between mt-2">
            <span className="text-[10px] text-muted-foreground">0</span>
            <span className="text-[10px] text-muted-foreground">Threshold: {data.threshold}</span>
          </div>
        </div>

        {/* Trend Chart */}
        <div className="monitor-card p-4">
          <span className="label-text">Crowd Density (60m)</span>
          <div className="mt-4">
            <CrowdTrendChart data={data.trendData} height={160} />
          </div>
        </div>

        {/* Grid Size, Threshold & Detection Settings */}
        <div className="lg:col-span-3">
          <DensityControlsPanel
            data={data}
            onUpdateCapacity={updateCapacity}
            onSetThreshold={setThreshold}
            onSetHarmfulMode={setHarmfulMode}
            onStartSource={startProcessing}
            onStop={stopProcessing}
          />
        </div>

        {/* System Logs */}
        <div className="lg:col-span-3 monitor-card p-3 sm:p-4 overflow-hidden">
          <div className="flex flex-wrap justify-between items-center gap-2 mb-4">
            <span className="label-text">System Event Log</span>
            <span className="text-[10px] font-mono text-primary">LIVE_SYNC_ACTIVE</span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[440px] text-left text-xs font-mono">
              <thead className="text-muted-foreground/40 border-b border-border/20">
                <tr>
                  <th className="pb-2 font-medium">TIMESTAMP</th>
                  <th className="pb-2 font-medium">EVENT</th>
                  <th className="pb-2 font-medium">COUNT</th>
                  <th className="pb-2 font-medium text-right">STATUS</th>
                </tr>
              </thead>
              <tbody className="text-foreground/70">
                {data.logs.map((log, i) => (
                  <tr key={i} className="border-b border-border/10">
                    <td className="py-2 pr-3 whitespace-nowrap">{log.timestamp}</td>
                    <td className="py-2 pr-3 text-foreground">{log.event}</td>
                    <td className="py-2 pr-3">{log.count}</td>
                    <td className="py-2 text-right whitespace-nowrap">
                      <span className={log.status === 'OK' ? 'text-primary' : 'text-warning'}>
                        {log.status}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </>
  );
};

export default Dashboard;

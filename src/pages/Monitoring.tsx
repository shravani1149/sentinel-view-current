import { useCrowdData } from '@/hooks/useCrowdData';
import { RiskBadge } from '@/components/RiskBadge';
import { CameraFeedPanel } from '@/components/CameraFeedPanel';
import { DensityControlsPanel } from '@/components/DensityControlsPanel';

const Monitoring = () => {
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

  const displayedCount =
    data.mediaType === 'image' ? (data.instantCount ?? data.peopleCount) : data.peopleCount;

  return (
    <div className="flex flex-col gap-4 h-full">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="label-text text-base">Live Monitoring</h1>
        <div className="flex items-center gap-3">
          <span className="text-[11px] text-muted-foreground font-mono">{data.timestamp}</span>
          <RiskBadge risk={data.riskLevel} size="sm" />
        </div>
      </div>

      {/* Large video / smartphone camera area */}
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
        variant="monitoring"
      />

      {/* Responsive Density & Risk Controls */}
      <DensityControlsPanel
        data={data}
        onUpdateCapacity={updateCapacity}
        onSetThreshold={setThreshold}
        onSetHarmfulMode={setHarmfulMode}
        onStartSource={startProcessing}
        onStop={stopProcessing}
        defaultExpanded
      />

      {/* Bottom stats */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 sm:gap-4">
        {[
          { label: 'People Count', value: displayedCount },
          { label: 'Unique Seen', value: data.uniqueCount ?? data.peopleCount },
          { label: 'Harmful Objects', value: data.harmfulObjectCount ?? 0 },
          { label: 'Threshold', value: data.threshold },
          {
            label: 'Status',
            value: data.counting ? 'COUNTING' : isProcessing ? 'ACTIVE' : 'IDLE',
          },
        ].map((stat, i) => (
          <div key={i} className="monitor-card p-3 sm:p-4">
            <span className="label-text">{stat.label}</span>
            <p className="text-xl sm:text-2xl data-value text-foreground mt-1">{stat.value}</p>
          </div>
        ))}
      </div>
    </div>
  );
};

export default Monitoring;

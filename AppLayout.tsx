import { useEffect, useRef } from 'react';
import { Outlet } from 'react-router-dom';
import { toast } from 'sonner';
import { AppSidebar } from './AppSidebar';
import { useCrowdData } from '@/hooks/useCrowdData';

export function AppLayout() {
  const { data, autoAlert, backendConnected } = useCrowdData();
  const lastAlarmAtRef = useRef({ fire: 0, harmful: 0, crowd: 0 });

  useEffect(() => {
    if (!autoAlert) return;
    const now = Date.now();
    const labels = Array.isArray(data.harmfulObjectLabels)
      ? data.harmfulObjectLabels.map((l) => String(l).toLowerCase())
      : [];
    const fireDetected = Boolean(data.fireDetected) || labels.includes('fire');
    const harmfulDetected = !fireDetected && Number(data.harmfulObjectCount ?? 0) > 0;
    const crowdDanger = data.riskLevel === 'danger';

    if (fireDetected && now - lastAlarmAtRef.current.fire > 4500) {
      lastAlarmAtRef.current.fire = now;
      toast.error('FIRE ALERT: Possible fire detected. Check area immediately.');
    } else if (harmfulDetected && now - lastAlarmAtRef.current.harmful > 4500) {
      lastAlarmAtRef.current.harmful = now;
      toast.warning(`HARMFUL OBJECT: ${labels.join(', ')}`);
    } else if (crowdDanger && now - lastAlarmAtRef.current.crowd > 6000) {
      lastAlarmAtRef.current.crowd = now;
      toast.error('CROWD ALERT: Density exceeds safety threshold.');
    }
  }, [autoAlert, data.fireDetected, data.harmfulObjectCount, data.harmfulObjectLabels, data.riskLevel]);

  return (
    <div className="flex min-h-screen w-full flex-col md:flex-row bg-background">
      <AppSidebar />
      <main className="flex-1 min-w-0 overflow-y-auto p-3 sm:p-4 md:p-6">
        {!backendConnected && (
          <div className="mb-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
            Connecting to CrowdSense backend API... Ensure the Flask server is running on port 5000.
          </div>
        )}
        <Outlet />
      </main>
    </div>
  );
}

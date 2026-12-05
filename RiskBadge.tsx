import type { RiskLevel } from '@/hooks/useCrowdData';

const config: Record<RiskLevel, { label: string; className: string }> = {
  safe: { label: 'SAFE', className: 'status-safe' },
  warning: { label: 'HIGH CROWD', className: 'status-warning' },
  danger: { label: 'STAMPEDE RISK', className: 'status-danger' },
};

export function RiskBadge({ risk, size = 'md' }: { risk: RiskLevel; size?: 'sm' | 'md' | 'lg' }) {
  const { label, className } = config[risk];
  const sizeClass =
    size === 'lg'
      ? 'px-3 py-1.5 text-xs sm:px-6 sm:py-3 sm:text-xl'
      : size === 'sm'
      ? 'px-2 py-1 text-[10px]'
      : 'px-3 py-1.5 text-xs sm:px-4 sm:py-2 sm:text-sm';

  return (
    <span className={`${className} rounded font-bold uppercase tracking-widest ${sizeClass} inline-block`}>
      {label}
    </span>
  );
}

import { useState } from 'react';
import { NavLink as RouterNavLink, useLocation } from 'react-router-dom';
import { LayoutDashboard, Monitor, BarChart3, AlertTriangle, ScrollText, Settings, Menu } from 'lucide-react';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { Button } from '@/components/ui/button';

const navItems = [
  { title: 'Dashboard', url: '/', icon: LayoutDashboard },
  { title: 'Live Feed', url: '/monitoring', icon: Monitor },
  { title: 'Analytics', url: '/analytics', icon: BarChart3 },
  { title: 'Alert Center', url: '/alerts', icon: AlertTriangle },
  { title: 'System Logs', url: '/logs', icon: ScrollText },
  { title: 'Settings', url: '/settings', icon: Settings },
];

function BrandHeader() {
  return (
    <div className="flex items-center gap-2">
      <div className="w-3 h-3 rounded-full bg-primary animate-pulse shrink-0" />
      <h1 className="text-[11px] font-bold tracking-[0.2em] uppercase text-foreground">
        Crowd Sence
      </h1>
    </div>
  );
}

function NavList({ onNavigate }: { onNavigate?: () => void }) {
  const location = useLocation();
  return (
    <ul className="space-y-1">
      {navItems.map((item) => {
        const isActive = location.pathname === item.url;
        return (
          <li key={item.url}>
            <RouterNavLink
              to={item.url}
              onClick={onNavigate}
              className={`nav-item min-h-[40px] ${isActive ? 'nav-item-active' : ''}`}
            >
              <item.icon className="w-4 h-4 shrink-0" />
              <span>{item.title}</span>
            </RouterNavLink>
          </li>
        );
      })}
    </ul>
  );
}

export function AppSidebar() {
  const [mobileOpen, setMobileOpen] = useState(false);
  const location = useLocation();
  const activeItem = navItems.find((item) => item.url === location.pathname);

  return (
    <>
      {/* Mobile / Tablet Top Header + Drawer */}
      <header className="md:hidden sticky top-0 z-30 flex items-center justify-between border-b border-border/20 bg-sidebar/95 backdrop-blur-md px-4 py-3 w-full">
        <div className="flex items-center gap-3 min-w-0">
          <BrandHeader />
          {activeItem && (
            <span className="text-[11px] text-muted-foreground/80 truncate border-l border-border/30 pl-3">
              {activeItem.title}
            </span>
          )}
        </div>

        <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
          <SheetTrigger asChild>
            <Button
              variant="outline"
              size="icon"
              aria-label="Open navigation menu"
              className="h-9 w-9 border-border/40 bg-background/60 shrink-0"
            >
              <Menu className="w-4 h-4" />
            </Button>
          </SheetTrigger>
          <SheetContent side="left" className="w-64 bg-sidebar border-border/20 p-4 flex flex-col gap-6">
            <SheetHeader className="text-left px-2 pt-1">
              <SheetTitle>
                <BrandHeader />
              </SheetTitle>
            </SheetHeader>
            <NavList onNavigate={() => setMobileOpen(false)} />
            <div className="mt-auto px-2">
              <div className="text-[10px] text-muted-foreground/50 uppercase tracking-widest">
                v1.0.0 • YOLOv8
              </div>
            </div>
          </SheetContent>
        </Sheet>
      </header>

      {/* Desktop Sidebar (preserved layout) */}
      <nav className="hidden md:flex w-56 min-h-screen flex-col gap-8 border-r border-border/20 p-4 bg-sidebar shrink-0">
        <div className="px-2 pt-2">
          <BrandHeader />
        </div>

        <NavList />

        <div className="mt-auto px-2">
          <div className="text-[10px] text-muted-foreground/50 uppercase tracking-widest">
            v1.0.0 • YOLOv8
          </div>
        </div>
      </nav>
    </>
  );
}

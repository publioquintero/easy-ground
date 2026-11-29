import { useEffect, useState } from 'react';
import { ImportPanel } from './features/ImportPanel';
import { LabelScanCard } from './features/LabelScanCard';
import { LeftoversCard } from './features/LeftoversCard';
import { LocateCard } from './features/LocateCard';
import { MapCard } from './features/map/MapCard';
import { StopReviewList } from './features/StopReviewList';
import { useAppSelector } from './store';
import { useHealthQuery } from './store/api';

type Tab = 'route' | 'stops' | 'setup';
const TAB_KEY = 'easy-ground:tab';

function savedTab(): Tab | null {
  try {
    const t = localStorage.getItem(TAB_KEY);
    return t === 'route' || t === 'stops' || t === 'setup' ? t : null;
  } catch {
    return null;
  }
}

export default function App() {
  const { data, isError } = useHealthQuery();
  const servicesUp = data && Object.values(data.services).every((s) => s === 'up');
  const { drafts, issues, geo } = useAppSelector((s) => s.route);
  const hasRoute = drafts.length > 0;
  const [tab, setTab] = useState<Tab>(() => savedTab() ?? 'route');
  // Without a route there is only setup to do.
  const shown: Tab = hasRoute ? tab : 'setup';

  useEffect(() => {
    try {
      localStorage.setItem(TAB_KEY, tab);
    } catch {
      // Storage blocked: the tab just isn't remembered.
    }
  }, [tab]);
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [shown]);

  const pending = drafts.filter((d) => !d.completed).length;
  const flagged = new Set([
    ...issues.flatMap((i) => (i.stopNumber !== undefined && i.kind !== 'duplicate_stop' ? [i.stopNumber] : [])),
    ...Object.entries(geo).flatMap(([n, g]) => (g.status === 'review' || g.status === 'not_found' ? [Number(n)] : [])),
  ]).size;
  const unlocated = drafts.filter((d) => !d.completed && d.addressRaw && !geo[d.stopNumber]).length;

  return (
    <main className={`app${hasRoute ? ' with-tabs' : ''}`}>
      <header className="top">
        <h1>Easy Ground</h1>
        <span
          className={`dot ${servicesUp ? 'good' : 'bad'}`}
          title={isError ? 'API offline' : data ? JSON.stringify(data.services) : 'Connecting…'}
        />
      </header>

      {shown === 'route' && (
        <>
          {/* Nothing on the map yet: locating the stops is the next step. */}
          {Object.keys(geo).length === 0 && <LocateCard />}
          <MapCard />
          <LeftoversCard />
          <LabelScanCard />
        </>
      )}
      {shown === 'stops' && <StopReviewList onShowOnMap={() => setTab('route')} />}
      {shown === 'setup' && (
        <>
          <ImportPanel />
          {!hasRoute && <LeftoversCard onAdded={() => setTab('route')} />}
          <LocateCard />
        </>
      )}

      {hasRoute && (
        <nav className="tabbar" aria-label="Sections">
          <button className={shown === 'route' ? 'on' : ''} aria-current={shown === 'route' ? 'page' : undefined} onClick={() => setTab('route')}>
            <span className="tab-icon" aria-hidden>◎</span>
            Route
          </button>
          <button className={shown === 'stops' ? 'on' : ''} aria-current={shown === 'stops' ? 'page' : undefined} onClick={() => setTab('stops')}>
            <span className="tab-icon" aria-hidden>☰</span>
            Stops <span className="tab-count">{pending}</span>
            {flagged > 0 && <span className="tab-badge" title={`${flagged} to review`}>{flagged}</span>}
          </button>
          <button className={shown === 'setup' ? 'on' : ''} aria-current={shown === 'setup' ? 'page' : undefined} onClick={() => setTab('setup')}>
            <span className="tab-icon" aria-hidden>⚙</span>
            Setup
            {unlocated > 0 && <span className="tab-badge" title={`${unlocated} not located yet`}>{unlocated}</span>}
          </button>
        </nav>
      )}
    </main>
  );
}

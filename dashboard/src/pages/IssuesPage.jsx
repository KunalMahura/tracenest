import { useCallback, useEffect, useState } from 'react';
import { Link, useOutletContext } from 'react-router-dom';
import { RefreshCw, Search, Users, Bug } from 'lucide-react';
import { api } from '../api';
import { timeAgo } from '../lib/time';

const TABS = [
  { key: 'open', label: 'Open' },
  { key: 'resolved', label: 'Resolved' },
  { key: 'ignored', label: 'Ignored' },
  { key: 'all', label: 'All' },
];

const SORTS = [
  { key: 'lastSeen', label: 'Last seen' },
  { key: 'priority', label: 'Priority' },
  { key: 'count', label: 'Events' },
  { key: 'users', label: 'Users' },
  { key: 'firstSeen', label: 'First seen' },
];

export function LevelDot({ level }) {
  const color = level === 'fatal' || level === 'error' ? 'bg-vermilion-500' : level === 'warning' ? 'bg-amber-400' : 'bg-teal-500';
  return <span className={`inline-block w-2 h-2 rounded-full shrink-0 ${color}`} title={level} />;
}

export default function IssuesPage() {
  const { project } = useOutletContext();
  const [status, setStatus] = useState('open');
  const [sort, setSort] = useState('lastSeen');
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [data, setData] = useState({ issues: [], total: 0, pages: 0 });
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');

  const load = useCallback(async () => {
    if (!project) return;
    setLoading(true); setErr('');
    try {
      setData(await api.issues.list(project._id, { status, sort, q: query, page, limit: 25 }));
    } catch (e) { setErr(e.message); }
    finally { setLoading(false); }
  }, [project, status, sort, query, page]);

  useEffect(() => { load(); }, [load]);

  if (!project) return <div className="flex items-center justify-center h-full text-ink-500">Select a project.</div>;

  return (
    <div className="p-6 md:p-8 space-y-5 max-w-7xl mx-auto bg-cream-200">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="font-serif text-[44px] leading-none tracking-tight text-ink">Issues</h1>
          <p className="text-xs text-ink-500 mt-1 font-medium">Errors from your apps, grouped by root cause · {data.total} {status === 'all' ? '' : status}</p>
        </div>
        <div className="flex gap-2 items-center">
          <form onSubmit={(e) => { e.preventDefault(); setPage(1); setQuery(q); }} className="relative">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-400" />
            <input className="input !pl-8 !py-1.5 text-xs w-56" placeholder="Search title or culprit" value={q} onChange={(e) => setQ(e.target.value)} />
          </form>
          <select className="select !py-1.5 text-xs" value={sort} onChange={(e) => { setSort(e.target.value); setPage(1); }}>
            {SORTS.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
          </select>
          <button type="button" onClick={load} title="Refresh" className="p-2 rounded-lg bg-cream-50 border border-ink/20 text-ink-600 hover:text-ink cursor-pointer">
            <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      <div className="flex gap-1 border-b border-ink/15">
        {TABS.map((t) => (
          <button key={t.key} type="button" onClick={() => { setStatus(t.key); setPage(1); }}
            className={`px-3 py-2 text-xs font-semibold border-b-2 -mb-px cursor-pointer ${status === t.key ? 'border-ink text-ink' : 'border-transparent text-ink-500 hover:text-ink'}`}>
            {t.label}
          </button>
        ))}
      </div>

      {err && <p className="text-xs text-vermilion-700 bg-vermilion-50 border border-vermilion-200 px-3 py-2 rounded-lg">{err}</p>}

      <div className="card !p-0 overflow-hidden">
        <div className="hidden md:grid grid-cols-[1fr_90px_90px_110px_120px] gap-3 px-4 py-2 text-[10px] uppercase tracking-wide text-ink-500 font-bold border-b border-ink/10 bg-cream-100">
          <span>Issue</span><span className="text-right">Events</span><span className="text-right">Users</span><span>Last seen</span><span>Release</span>
        </div>
        {data.issues.length === 0 && !loading && (
          <div className="py-14 text-center text-ink-500 text-sm">
            <Bug className="mx-auto mb-2 text-ink-400" size={22} />
            {status === 'open' ? 'No open issues. Nice!' : 'No issues here.'}
            {status === 'open' && <p className="text-xs mt-1">Add the SDK with your project's DSN (Projects → Show error monitoring) to start capturing errors.</p>}
          </div>
        )}
        {data.issues.map((i) => (
          <Link key={i._id} to={`/issues/${i._id}`}
            className="grid md:grid-cols-[1fr_90px_90px_110px_120px] gap-3 px-4 py-3 border-b border-ink/10 last:border-0 hover:bg-cream-100 transition-colors">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <LevelDot level={i.level} />
                {sort === 'priority' && <span className="text-[10px] font-mono px-1 rounded bg-ink text-cream-100" title="Priority score">{Math.round(i.priority || 0)}</span>}
                <span className="text-sm font-semibold text-ink truncate">{i.title}</span>
                {i.regressedAt && i.status === 'open' && <span className="text-[10px] px-1.5 py-0.5 rounded bg-vermilion-50 text-vermilion-700 border border-vermilion-200 font-bold">REGRESSED</span>}
                {i.status !== 'open' && <span className="text-[10px] px-1.5 py-0.5 rounded bg-cream-300 text-ink-700 font-bold uppercase">{i.status}</span>}
              </div>
              <p className="text-[11px] text-ink-500 font-mono truncate mt-0.5">{i.culprit || i.type}</p>
            </div>
            <span className="md:text-right text-xs font-mono text-ink">{i.count}</span>
            <span className="md:text-right text-xs font-mono text-ink inline-flex md:justify-end items-center gap-1"><Users size={11} />{i.usersAffected || 0}</span>
            <span className="text-xs text-ink-600">{timeAgo(i.lastSeen)}</span>
            <span className="text-xs font-mono text-ink-600 truncate">{i.lastRelease || '—'}</span>
          </Link>
        ))}
      </div>

      {data.pages > 1 && (
        <div className="flex justify-end items-center gap-2 text-xs">
          <button type="button" disabled={page <= 1} onClick={() => setPage((p) => p - 1)} className="btn-ghost border border-ink/20 disabled:opacity-40">Previous</button>
          <span className="text-ink-500">Page {page} of {data.pages}</span>
          <button type="button" disabled={page >= data.pages} onClick={() => setPage((p) => p + 1)} className="btn-ghost border border-ink/20 disabled:opacity-40">Next</button>
        </div>
      )}
    </div>
  );
}

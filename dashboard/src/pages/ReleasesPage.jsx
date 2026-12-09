import { useCallback, useEffect, useState } from 'react';
import { Link, useOutletContext } from 'react-router-dom';
import { RefreshCw, AlertTriangle, Rocket, GitCompare } from 'lucide-react';
import { api } from '../api';
import { timeAgo } from '../lib/time';

const pct = (x) => (x == null ? '—' : `${(x * 100).toFixed(2)}%`);
const num = (x, d = 2) => (x == null ? '—' : Number(x).toFixed(d));

/** Green / amber / red by crash-free rate (common industry thresholds: 99.5% / 98%). */
function health(r) {
  if (r.crashFreeRate == null) return 'text-ink-500';
  if (r.crashFreeRate >= 0.995) return 'text-teal-700';
  if (r.crashFreeRate >= 0.98) return 'text-amber-600';
  return 'text-vermilion-700';
}

function Delta({ value, better = 'up', format = pct }) {
  if (value == null) return <span className="text-ink-400">—</span>;
  const good = better === 'up' ? value > 0 : value < 0;
  const color = value === 0 ? 'text-ink-500' : good ? 'text-teal-700' : 'text-vermilion-700';
  return <span className={`font-mono ${color}`}>{value > 0 ? '+' : ''}{format(value)}</span>;
}

export default function ReleasesPage() {
  const { project } = useOutletContext();
  const [releases, setReleases] = useState([]);
  const [env, setEnv] = useState('');
  const [loading, setLoading] = useState(false);
  const [sel, setSel] = useState([]); // up to two versions to compare
  const [cmp, setCmp] = useState(null);
  const [err, setErr] = useState('');

  const load = useCallback(async () => {
    if (!project) return;
    setLoading(true); setErr('');
    try { setReleases((await api.releases.list(project._id, env)).releases); }
    catch (e) { setErr(e.message); }
    finally { setLoading(false); }
  }, [project, env]);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    if (sel.length !== 2 || !project) { setCmp(null); return; }
    // a = older, b = newer (by first seen)
    const [x, y] = sel.map((v) => releases.find((r) => r.release === v));
    const [a, b] = new Date(x.firstSeen) <= new Date(y.firstSeen) ? [x, y] : [y, x];
    api.releases.compare(project._id, a.release, b.release, env).then(setCmp).catch((e) => setErr(e.message));
  }, [sel, project, releases, env]);

  const toggle = (v) => setSel((s) => (s.includes(v) ? s.filter((x) => x !== v) : [...s, v].slice(-2)));

  if (!project) return <div className="flex items-center justify-center h-full text-ink-500">Select a project.</div>;

  return (
    <div className="p-6 md:p-8 space-y-5 max-w-7xl mx-auto bg-cream-200">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="font-serif text-[44px] leading-none tracking-tight text-ink">Releases</h1>
          <p className="text-xs text-ink-500 mt-1 font-medium">Crash-free sessions, errors and new issues per version · tick two releases to compare</p>
        </div>
        <div className="flex gap-2">
          <input className="input !py-1.5 text-xs w-40" placeholder="environment (all)" value={env} onChange={(e) => setEnv(e.target.value)} />
          <button type="button" onClick={load} title="Refresh" className="p-2 rounded-lg bg-cream-50 border border-ink/20 text-ink-600 hover:text-ink cursor-pointer">
            <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {err && <p className="text-xs text-vermilion-700 bg-vermilion-50 border border-vermilion-200 px-3 py-2 rounded-lg">{err}</p>}

      <div className="card !p-0 overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="bg-cream-100 text-[10px] uppercase tracking-wide text-ink-500">
            <tr>
              <th className="px-3 py-2 text-left w-8"></th>
              <th className="px-3 py-2 text-left">Release</th>
              <th className="px-3 py-2 text-right">Crash-free</th>
              <th className="px-3 py-2 text-right">Sessions</th>
              <th className="px-3 py-2 text-right">Errors / session</th>
              <th className="px-3 py-2 text-right">Error events</th>
              <th className="px-3 py-2 text-right">New issues</th>
              <th className="px-3 py-2 text-right">Users</th>
              <th className="px-3 py-2 text-left">Flags</th>
            </tr>
          </thead>
          <tbody>
            {releases.length === 0 && !loading && (
              <tr><td colSpan={9} className="text-center py-12 text-ink-500">
                <Rocket size={22} className="mx-auto mb-2 text-ink-400" />
                No releases yet. Pass <code className="font-mono">release</code> to <code className="font-mono">TraceNest.init()</code> to track release health.
              </td></tr>
            )}
            {releases.map((r) => (
              <tr key={r.release} className={`border-t border-ink/10 ${r.isRegression ? 'bg-vermilion-50/40' : ''}`}>
                <td className="px-3 py-2"><input type="checkbox" checked={sel.includes(r.release)} onChange={() => toggle(r.release)} aria-label={`compare ${r.release}`} /></td>
                <td className="px-3 py-2">
                  <span className="font-mono font-bold text-ink">{r.release}</span>
                  <span className="text-ink-500 ml-2">{timeAgo(r.firstSeen)}</span>
                </td>
                <td className={`px-3 py-2 text-right font-mono font-bold ${health(r)}`}>{pct(r.crashFreeRate)}</td>
                <td className="px-3 py-2 text-right font-mono">{r.started}</td>
                <td className="px-3 py-2 text-right font-mono">{num(r.errorsPerSession)}</td>
                <td className="px-3 py-2 text-right font-mono">{r.errorEvents}</td>
                <td className="px-3 py-2 text-right font-mono">{r.newIssues}</td>
                <td className="px-3 py-2 text-right font-mono">{r.users}</td>
                <td className="px-3 py-2">
                  <div className="flex flex-wrap gap-1">
                    {r.flags.map((f) => (
                      <span key={f.type} title={f.message}
                        className={`text-[10px] px-1.5 py-0.5 rounded font-bold ${f.type === 'new_issues' ? 'bg-cream-300 text-ink-700' : 'bg-vermilion-50 text-vermilion-700 border border-vermilion-200'}`}>
                        {f.type !== 'new_issues' && <AlertTriangle size={9} className="inline mr-0.5" />}{f.message}
                      </span>
                    ))}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {cmp && (
        <div className="card space-y-4">
          <h2 className="text-sm font-bold text-ink inline-flex items-center gap-2"><GitCompare size={15} /> {cmp.a.release} → {cmp.b.release}</h2>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3 text-xs">
            {[
              ['Crash-free', <Delta key="c" value={cmp.delta.crashFreeRate} />],
              ['Errored sessions', <Delta key="e" value={cmp.delta.erroredRate} better="down" />],
              ['Errors / session', <Delta key="s" value={cmp.delta.errorsPerSession} better="down" format={(x) => x.toFixed(2)} />],
              ['Error events', <Delta key="v" value={cmp.delta.errorEvents} better="down" format={String} />],
              ['Users', <Delta key="u" value={cmp.delta.users} format={String} />],
            ].map(([k, v]) => (
              <div key={k} className="bg-cream-100 rounded-lg p-3"><p className="text-[10px] uppercase text-ink-500 font-bold">{k}</p><p className="text-base mt-1">{v}</p></div>
            ))}
          </div>
          <div className="grid md:grid-cols-2 gap-4">
            {[['New in ' + cmp.b.release, cmp.newInB], ['Regressed in ' + cmp.b.release, cmp.regressedInB]].map(([title, list]) => (
              <div key={title}>
                <h3 className="text-[11px] font-bold uppercase text-ink-500 mb-1">{title} ({list.length})</h3>
                {list.length === 0 && <p className="text-xs text-ink-500">None</p>}
                {list.map((i) => (
                  <Link key={i._id} to={`/issues/${i._id}`} className="block text-xs py-1 border-b border-ink/10 hover:bg-cream-100">
                    <span className="font-semibold text-ink">{i.title}</span> <span className="text-ink-500">· {i.count} events</span>
                  </Link>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

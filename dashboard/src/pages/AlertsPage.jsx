import { useEffect, useState, useCallback } from 'react';
import { useOutletContext } from 'react-router-dom';
import { api } from '../api';
import { Plus, Trash2, ToggleLeft, ToggleRight, CheckCircle, AlertTriangle, RefreshCw, Send, Mail, Hash, Webhook } from 'lucide-react';
import { Link } from 'react-router-dom';
import CopyButton from '../components/CopyButton';

const CONDITION_LABELS = {
  new_issue:          'New issue (error never seen before)',
  regression:         'Regression (resolved issue comes back)',
  issue_spike:        'Issue spike (N events in M minutes)',
  new_release_errors: 'Errors after a new release',
  error_rate:    'Error Rate %',
  p95_latency:   'P95 Latency (ms)',
  p99_latency:   'P99 Latency (ms)',
  request_count: 'Request Count',
};

// Rules that don't need a threshold
const NO_THRESHOLD = ['new_issue', 'regression'];

/** Human description of a rule's condition. */
function describeRule(rule) {
  switch (rule.conditionType) {
    case 'new_issue': return 'When a new issue is first seen';
    case 'regression': return 'When a resolved issue happens again';
    case 'issue_spike': return `When one issue gets ≥ ${rule.threshold} events in ${rule.windowMinutes} min`;
    case 'new_release_errors': return `When a new release has ≥ ${rule.threshold || 1} errors in its first ${rule.windowMinutes} min`;
    default: return `${CONDITION_LABELS[rule.conditionType]} > ${rule.threshold} over ${rule.windowMinutes}min window`;
  }
}

function RuleForm({ projectId, onCreated, onCancel }) {
  const [name, setName]         = useState('');
  const [cond, setCond]         = useState('new_issue');
  const [emailOn, setEmailOn]   = useState(true);
  const [emailTo, setEmailTo]   = useState('');
  const [slack, setSlack]       = useState('');
  const [cooldown, setCooldown] = useState(30);
  const [envName, setEnvName]   = useState('');
  const [threshold, setThresh]  = useState('');
  const [window, setWindow]     = useState(5);
  const [webhook, setWebhook]   = useState('');
  const [loading, setLoading]   = useState(false);
  const [err, setErr]           = useState('');

  const submit = async (e) => {
    e.preventDefault();
    setErr('');
    setLoading(true);
    try {
      await api.alerts.createRule({
        projectId,
        name, conditionType: cond,
        threshold: NO_THRESHOLD.includes(cond) || threshold === '' ? undefined : Number(threshold),
        windowMinutes: Number(window),
        webhookUrl: webhook || undefined,
        slackWebhookUrl: slack || undefined,
        emailEnabled: emailOn,
        emailTo: emailTo.split(',').map((x) => x.trim()).filter(Boolean),
        cooldownMinutes: Number(cooldown),
        environment: envName.trim(),
      });
      onCreated();
    } catch (e) {
      setErr(e.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <form onSubmit={submit} className="card border-teal-300 space-y-4 shadow-sm bg-cream-50">
      <div className="flex items-center justify-between border-b border-ink/15 pb-3">
        <h3 className="text-sm font-bold text-ink">Create Alert Rule</h3>
        <span className="text-xs text-ink-500">Issue rules run on every error event; metric rules on every log batch</span>
      </div>

      {err && (
        <p className="text-xs text-vermilion-700 bg-vermilion-50 border border-vermilion-200 px-3 py-2 rounded-lg font-medium">
          {err}
        </p>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <div className="md:col-span-2">
          <label className="block text-xs text-ink-500 mb-1 font-semibold">Rule name</label>
          <input className="input" value={name} onChange={e=>setName(e.target.value)} required placeholder="e.g. Critical API Error Spike" />
        </div>
        <div>
          <label className="block text-xs text-ink-500 mb-1 font-semibold">Condition Metric</label>
          <select className="select" value={cond} onChange={e=>setCond(e.target.value)}>
            {Object.entries(CONDITION_LABELS).map(([v,l])=>(
              <option key={v} value={v}>{l}</option>
            ))}
          </select>
        </div>
        <div>
          <label className="block text-xs text-ink-500 mb-1 font-semibold">Threshold Trigger</label>
          <input className="input" type="number" value={threshold} onChange={e=>setThresh(e.target.value)} required={!NO_THRESHOLD.includes(cond) && cond !== 'new_release_errors'} disabled={NO_THRESHOLD.includes(cond)} placeholder={NO_THRESHOLD.includes(cond) ? 'not needed' : cond === 'error_rate' ? '5 (%)' : cond === 'issue_spike' ? '50 (events)' : cond === 'new_release_errors' ? '1 (errors)' : '1000 (ms)'} />
        </div>
        <div>
          <label className="block text-xs text-ink-500 mb-1 font-semibold">Window (minutes)</label>
          <input className="input" type="number" value={window} onChange={e=>setWindow(e.target.value)} min={1} max={1440} />
        </div>
        <div>
          <label className="block text-xs text-ink-500 mb-1 font-semibold">Cooldown (minutes between repeat alerts)</label>
          <input className="input" type="number" value={cooldown} onChange={e=>setCooldown(e.target.value)} min={0} max={10080} />
        </div>
        <div className="md:col-span-2 flex items-center gap-2">
          <input id="email-on" type="checkbox" checked={emailOn} onChange={e=>setEmailOn(e.target.checked)} />
          <label htmlFor="email-on" className="text-xs text-ink-700 font-semibold">Email the project owner</label>
          <input className="input flex-1" value={emailTo} onChange={e=>setEmailTo(e.target.value)} placeholder="Also email (comma separated): oncall@company.com" />
        </div>
        <div>
          <label className="block text-xs text-ink-500 mb-1 font-semibold">Slack incoming webhook</label>
          <input className="input" value={slack} onChange={e=>setSlack(e.target.value)} placeholder="https://hooks.slack.com/services/…" />
        </div>
        <div>
          <label className="block text-xs text-ink-500 mb-1 font-semibold">Generic webhook (signed, HMAC-SHA256)</label>
          <input className="input" value={webhook} onChange={e=>setWebhook(e.target.value)} placeholder="https://api.yourapp.com/tracenest-hook" />
        </div>
        <div>
          <label className="block text-xs text-ink-500 mb-1 font-semibold">Environment (optional)</label>
          <input className="input" value={envName} onChange={e=>setEnvName(e.target.value)} placeholder="production" />
        </div>
      </div>

      <div className="flex gap-2 justify-end pt-2 border-t border-ink/15">
        <button type="button" onClick={onCancel} className="btn-ghost text-xs">Cancel</button>
        <button type="submit" disabled={loading} className="btn-primary text-xs disabled:opacity-60">
          {loading ? 'Creating…' : 'Save Rule'}
        </button>
      </div>
    </form>
  );
}

export default function AlertsPage() {
  const { project }        = useOutletContext();
  const [rules, setRules]  = useState([]);
  const [alerts, setAlerts]= useState([]);
  const [tab, setTab]      = useState('triggered');
  const [adding, setAdding]= useState(false);
  const [loading, setLoading] = useState(false);
  const [deliveries, setDeliveries] = useState([]);
  const [testMsg, setTestMsg] = useState('');

  const load = useCallback(async () => {
    if (!project) return;
    setLoading(true);
    try {
      const [r, a, d] = await Promise.all([
        api.alerts.listRules(project._id),
        api.alerts.list(project._id),
        api.alerts.deliveries(project._id).catch(() => ({ deliveries: [] })),
      ]);
      setRules(r);
      setAlerts(a.alerts || a);
      setDeliveries(d.deliveries || []);
    } catch(e) { console.error(e); }
    finally { setLoading(false); }
  }, [project]);

  useEffect(() => { load(); }, [load]);

  const toggleRule = async (rule) => {
    try {
      await api.alerts.updateRule(rule._id, { enabled: !rule.enabled });
      load();
    } catch(e) { console.error(e); }
  };

  const deleteRule = async (id) => {
    if (!confirm('Delete this alert rule?')) return;
    try { await api.alerts.deleteRule(id); load(); }
    catch(e) { console.error(e); }
  };

  const testRule = async (rule) => {
    setTestMsg(`Sending test for "${rule.name}"…`);
    try {
      const d = await api.alerts.testRule(rule._id);
      setTestMsg(d.deliveries.length ? d.deliveries.map((x) => `${x.channel}: ${x.status}${x.error ? ` (${x.error})` : ''}`).join(' · ') : 'Rule has no channels');
      load();
    } catch (e) { setTestMsg(e.message); }
  };

  const resolveAlert = async (id) => {
    try { await api.alerts.resolve(id); load(); }
    catch(e) { console.error(e); }
  };

  if (!project) {
    return <div className="flex items-center justify-center h-full text-ink-500">Select a project.</div>;
  }

  const unresolvedCount = alerts.filter(a => !a.resolved).length;

  return (
    <div className="p-6 md:p-8 space-y-6 max-w-7xl mx-auto bg-cream-200">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="font-serif text-[44px] leading-none tracking-tight text-ink">Alerts <span className="italic">&amp;</span> incidents</h1>
          <p className="text-xs text-ink-500 mt-1 font-medium">
            {rules.length} rule{rules.length !== 1 ? 's' : ''} configured · <span className={unresolvedCount > 0 ? "text-vermilion-600 font-bold" : "text-teal-600 font-bold"}>{unresolvedCount} unresolved</span>
          </p>
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={load}
            className="p-2 rounded-lg bg-cream-50 border border-ink/20 text-ink-600 hover:text-ink hover:border-teal-300 shadow-xs transition-colors cursor-pointer"
            title="Refresh alerts"
          >
            <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
          </button>
          <button
            id="new-alert-rule"
            type="button"
            onClick={() => setAdding(v => !v)}
            className="btn-primary flex items-center gap-1.5 text-xs font-semibold cursor-pointer"
          >
            <Plus size={15} /> New Rule
          </button>
        </div>
      </div>

      {adding && (
        <RuleForm
          projectId={project._id}
          onCreated={() => { setAdding(false); load(); }}
          onCancel={() => setAdding(false)}
        />
      )}

      {/* Tabs */}
      <div className="flex gap-0.5 bg-cream-300 border border-ink/15 rounded-lg p-0.5 w-fit shadow-xs">
        {[
          { key: 'triggered', label: `Triggered (${alerts.length})` },
          { key: 'rules',     label: `Rules (${rules.length})`      },
          { key: 'deliveries', label: `Delivery log (${deliveries.length})` },
        ].map(({ key, label }) => (
          <button
            key={key}
            type="button"
            onClick={() => setTab(key)}
            className={`px-4 py-1.5 rounded-md text-xs font-semibold transition-all cursor-pointer ${
              tab === key ? 'bg-ink text-cream-100' : 'text-ink-600 hover:text-ink'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Triggered Alerts */}
      {tab === 'triggered' && (
        <div className="space-y-3">
          {alerts.length === 0 && (
            <div className="card text-center text-ink-500 py-12 bg-cream-50">
              <CheckCircle size={36} className="mx-auto text-teal-500 mb-2" />
              <p className="font-semibold text-sm text-ink">No alerts triggered</p>
              <p className="text-xs text-ink-500 mt-0.5">All services in {project.name} are healthy and operating normally.</p>
            </div>
          )}
          {alerts.map(alert => (
            <div
              key={alert._id}
              className={`card flex items-start gap-4 transition-all ${
                !alert.resolved
                  ? 'border-l-4 border-l-vermilion-500 bg-vermilion-50/30'
                  : 'border-l-4 border-l-teal-400 bg-cream-50 opacity-75'
              }`}
            >
              <div className={`p-2 rounded-lg shrink-0 ${!alert.resolved ? 'bg-vermilion-100 text-vermilion-500' : 'bg-teal-100 text-teal-600'}`}>
                <AlertTriangle size={18} />
              </div>
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-sm font-bold text-ink">{alert.ruleName}</span>
                  {alert.resolved ? (
                    <span className="text-[10px] text-teal-700 bg-teal-300/70 border border-teal-300 px-2 py-0.5 rounded-full font-bold">
                      Resolved
                    </span>
                  ) : (
                    <span className="text-[10px] text-vermilion-700 bg-vermilion-100 border border-vermilion-200 px-2 py-0.5 rounded-full font-bold animate-pulse">
                      {alert.kind ? alert.kind.replace(/_/g, ' ') : 'Active Spike'}
                    </span>
                  )}
                </div>
                <p className="text-xs text-ink-800 mt-1 font-medium">{alert.message}</p>
                {alert.issueId && <Link to={`/issues/${alert.issueId}`} className="text-[11px] text-teal-700 font-semibold hover:underline">Open issue →</Link>}
                <p className="text-[11px] text-ink-500 mt-1 font-mono">Triggered: {new Date(alert.createdAt).toLocaleString()}</p>
              </div>
              {!alert.resolved && (
                <button
                  type="button"
                  onClick={() => resolveAlert(alert._id)}
                  className="shrink-0 text-xs text-vermilion-500 hover:text-cream-50 hover:bg-vermilion-500 border border-vermilion-500 px-3 py-1.5 rounded-lg font-semibold transition-colors cursor-pointer"
                >
                  Resolve
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Delivery log */}
      {tab === 'deliveries' && (
        <div className="card !p-0 overflow-hidden">
          {deliveries.length === 0 && <p className="text-xs text-ink-500 text-center py-10">No notifications sent yet.</p>}
          {deliveries.map((d) => (
            <div key={d._id} className="px-4 py-2 border-b border-ink/10 last:border-0 grid grid-cols-[80px_80px_1fr_70px_150px] gap-3 text-[11px] items-center">
              <span className="font-semibold text-ink">{d.channel}</span>
              <span className={d.status === 'success' ? 'text-teal-700 font-bold' : d.status === 'skipped' ? 'text-ink-500 font-bold' : 'text-vermilion-700 font-bold'}>{d.status}</span>
              <span className="font-mono text-ink-600 truncate" title={d.error || ''}>{d.target}{d.error ? ` — ${d.error}` : ''}</span>
              <span className="text-ink-500">{d.attempts} try{d.attempts === 1 ? '' : 's'}</span>
              <span className="text-ink-500">{new Date(d.createdAt).toLocaleString()}</span>
            </div>
          ))}
        </div>
      )}

      {/* Rules */}
      {tab === 'rules' && (
        <div className="space-y-3">
          {testMsg && <p className="text-xs bg-cream-50 border border-ink/15 rounded-lg px-3 py-2 text-ink-700">{testMsg}</p>}
          {rules.length === 0 && (
            <div className="card text-center text-ink-500 py-12 bg-cream-50">
              <p className="font-semibold text-sm text-ink">No alert rules configured yet</p>
              <p className="text-xs text-ink-500 mt-0.5">Click &ldquo;New Rule&rdquo; above to start monitoring errors and latencies.</p>
            </div>
          )}
          {rules.map(rule => (
            <div key={rule._id} className="card flex items-center gap-4 bg-cream-50">
              <button type="button" onClick={() => toggleRule(rule)} className="shrink-0 cursor-pointer">
                {rule.enabled
                  ? <ToggleRight size={26} className="text-teal-600" />
                  : <ToggleLeft  size={26} className="text-ink-400" />
                }
              </button>
              <div className="flex-1 min-w-0">
                <p className="text-sm font-bold text-ink">{rule.name}</p>
                <p className="text-xs text-ink-500 mt-0.5 font-medium">
                  {describeRule(rule)}{rule.environment ? ` · ${rule.environment} only` : ''}{rule.cooldownMinutes ? ` · cooldown ${rule.cooldownMinutes} min` : ''}
                </p>
                <div className="flex flex-wrap gap-3 mt-1 text-[11px] text-ink-600">
                  {rule.emailEnabled !== false && <span className="inline-flex items-center gap-1"><Mail size={11} /> owner{rule.emailTo?.length ? ` + ${rule.emailTo.join(', ')}` : ''}</span>}
                  {rule.slackWebhookUrl && <span className="inline-flex items-center gap-1"><Hash size={11} /> Slack</span>}
                  {rule.webhookUrl && (
                    <span className="inline-flex items-center gap-1 font-mono truncate max-w-xs"><Webhook size={11} /> {rule.webhookUrl}
                      {rule.webhookSecret && <CopyButton text={rule.webhookSecret} label="Signing secret" className="!px-1.5 !py-0.5 ml-1" />}
                    </span>
                  )}
                </div>
              </div>
              <span className={`text-[11px] px-2.5 py-0.5 rounded-full font-bold border ${
                rule.enabled
                  ? 'text-teal-700 border-teal-300 bg-teal-300/60'
                  : 'text-ink-500 border-ink/15 bg-cream-300'
              }`}>
                {rule.enabled ? 'Active' : 'Paused'}
              </span>
              <button type="button" onClick={() => testRule(rule)} className="text-ink-500 hover:text-teal-700 p-1 cursor-pointer" title="Send a test notification">
                <Send size={15} />
              </button>
              <button
                type="button"
                onClick={() => deleteRule(rule._id)}
                className="text-ink-500 hover:text-vermilion-500 transition-colors p-1 cursor-pointer"
                title="Delete rule"
              >
                <Trash2 size={16} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

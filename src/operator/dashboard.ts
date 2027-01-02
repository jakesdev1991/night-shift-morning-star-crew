/**
 * Live mission-control dashboard.
 *
 * Zero external assets, zero build step, one HTTP server that reads the same
 * durable ledgers as the CLI. Read-only by default; mutating endpoints can be
 * gated with NIGHT_SHIFT_DASHBOARD_TOKEN (Bearer). Binds 0.0.0.0 so it works
 * behind a proxied preview host; no Host-header allowlist rejects requests.
 */
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { operatorStatus } from "./status.ts";
import { runDoctor } from "./doctor.ts";
import { contextForGoal, facts, ingestRunLog, recordFact, searchSymbols } from "./brain.ts";
import { morningReportFromRunLog } from "../reporting/run-report.ts";
import type { KnowledgeFactInput, KnowledgeKind } from "../forge/knowledge.ts";
import type { Workspace } from "./workspace.ts";

export interface DashboardOptions {
  host?: string;
  port?: number;
  token?: string;
}

export interface DashboardServer {
  server: Server;
  readonly url: string;
  close: () => Promise<void>;
}

const MAX_BODY_BYTES = 64 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(`${payload}\n`);
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new Error("request body exceeds 64 KiB");
    chunks.push(buf);
  }
  if (!chunks.length) return {};
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("expected a JSON object");
  return parsed as Record<string, unknown>;
}

const ALLOWED_KINDS: ReadonlySet<string> = new Set(["decision", "failure-lesson", "invariant", "unknown", "observation"]);

export function createDashboard(workspace: Workspace, options: DashboardOptions = {}): DashboardServer {
  const token = options.token ?? workspace.env.NIGHT_SHIFT_DASHBOARD_TOKEN;
  const host = options.host ?? "0.0.0.0";
  const port = options.port ?? Number(workspace.env.NIGHT_SHIFT_DASHBOARD_PORT ?? 4200);

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      const path = url.pathname;
      const method = req.method ?? "GET";

      if (method !== "GET") {
        // Fail closed: without a token, mutations are only allowed on a loopback-only bind.
        if (!token && !LOOPBACK_HOSTS.has(host)) {
          json(res, 403, { error: "mutations disabled: set NIGHT_SHIFT_DASHBOARD_TOKEN or bind --host 127.0.0.1" });
          return;
        }
        if (token && req.headers.authorization !== `Bearer ${token}`) {
          json(res, 401, { error: "NIGHT_SHIFT_DASHBOARD_TOKEN required for mutations" });
          return;
        }
      }

      if (method === "GET" && path === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
        res.end(DASHBOARD_HTML);
        return;
      }
      if (method === "GET" && path === "/api/health") {
        json(res, 200, { ok: true, generatedAt: new Date().toISOString() });
        return;
      }
      if (method === "GET" && path === "/api/status") {
        json(res, 200, await operatorStatus(workspace, { recentEvents: 60 }));
        return;
      }
      if (method === "GET" && path === "/api/doctor") {
        json(res, 200, await runDoctor(workspace));
        return;
      }
      if (method === "GET" && path === "/api/facts") {
        const kindParam = url.searchParams.get("kind");
        const kind = kindParam ? (ALLOWED_KINDS.has(kindParam) ? kindParam as KnowledgeKind : (() => { throw new Error(`invalid kind: ${kindParam}`); })()) : undefined;
        json(res, 200, { facts: facts(workspace, { kind, limit: 100 }) });
        return;
      }
      if (method === "POST" && path === "/api/facts") {
        const body = await readBody(req);
        if (!ALLOWED_KINDS.has(String(body.kind))) throw new Error("kind must be one of decision, failure-lesson, invariant, unknown, observation");
        const fact = recordFact(workspace, {
          kind: body.kind as KnowledgeKind,
          subject: String(body.subject ?? ""),
          statement: String(body.statement ?? ""),
          source: String(body.source ?? "operator"),
          commit: typeof body.commit === "string" ? body.commit : null,
          evidence: typeof body.evidence === "string" ? body.evidence : null,
          confidence: Number(body.confidence ?? 0.8),
          supersedes: typeof body.supersedes === "number" ? body.supersedes : null,
        });
        json(res, 201, { fact });
        return;
      }
      if (method === "GET" && path === "/api/context") {
        const q = url.searchParams.get("q") ?? "";
        json(res, 200, await contextForGoal(workspace, q, 12_000));
        return;
      }
      if (method === "GET" && path === "/api/symbols") {
        const q = url.searchParams.get("q") ?? "";
        json(res, 200, { symbols: await searchSymbols(workspace, q, 25) });
        return;
      }
      if (method === "GET" && path === "/api/report") {
        const status = await operatorStatus(workspace, { includeDoctor: false, recentEvents: 0 });
        const report = await morningReportFromRunLog(workspace.paths.runLog, {
          budgetTokensUsed: status.broker.committedTokens,
          budgetUsdUsed: status.broker.committedUsd,
        });
        res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "no-store" });
        res.end(report);
        return;
      }
      if (method === "POST" && (path === "/api/kill" || path === "/api/unkill")) {
        const body = await readBody(req);
        if (path === "/api/kill") {
          const at = workspace.engageKillSwitch(String(body.reason ?? "dashboard operator"));
          json(res, 200, { engaged: true, killSwitchFile: at });
        } else {
          workspace.disengageKillSwitch();
          json(res, 200, { engaged: false });
        }
        return;
      }
      if (method === "POST" && path === "/api/ingest") {
        json(res, 200, await ingestRunLog(workspace));
        return;
      }
      if (method === "POST" && path === "/api/mission") {
        const body = await readBody(req);
        const director = workspace.director();
        try {
          const mission = director.createMission({
            id: String(body.id ?? ""),
            goal: String(body.goal ?? ""),
            maxCycles: typeof body.maxCycles === "number" ? body.maxCycles : workspace.config().mission.maxCycles,
            baseCommit: typeof body.baseCommit === "string" ? body.baseCommit : null,
          });
          json(res, 201, { mission });
        } finally {
          director.close();
        }
        return;
      }
      const missionMatch = path.match(/^\/api\/mission\/([A-Za-z0-9._-]+)\/(start|interrupt|resume|stop|fail)$/);
      if (method === "POST" && missionMatch) {
        const [, id, action] = missionMatch;
        const director = workspace.director();
        try {
          const mission = director[action as "start" | "interrupt" | "resume" | "stop" | "fail"](id);
          json(res, 200, { mission });
        } finally {
          director.close();
        }
        return;
      }
      json(res, 404, { error: `unknown route ${method} ${path}` });
    } catch (error) {
      json(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  });

  server.listen(port, host);
  const displayHost = host === "0.0.0.0" ? "localhost" : host;
  const boundPort = (): number => {
    const address = server.address();
    return address && typeof address === "object" ? address.port : port;
  };
  return {
    server,
    get url() {
      return `http://${displayHost}:${boundPort()}`;
    },
    close: () => new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve())),
  };
}

const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Night Shift · Mission Control</title>
<style>
  :root {
    --bg: #070b12; --panel: #0e1521; --panel2: #131d2c; --line: #1f2d42;
    --text: #e7eef8; --muted: #8fa3bd; --accent: #6ee7b7; --amber: #fbbf24;
    --red: #fb7185; --blue: #60a5fa; --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.5 system-ui, -apple-system, Segoe UI, sans-serif; }
  header { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 16px 24px; border-bottom: 1px solid var(--line); background: linear-gradient(90deg, #0b1422, #070b12); flex-wrap: wrap; }
  .brand { display: flex; align-items: center; gap: 12px; }
  .star { width: 26px; height: 26px; display: grid; place-items: center; border-radius: 7px; background: #103029; color: var(--accent); font-size: 18px; box-shadow: 0 0 18px #6ee7b733; }
  h1 { font-size: 17px; letter-spacing: .06em; text-transform: uppercase; margin: 0; }
  .sub { color: var(--muted); font-size: 12px; font-family: var(--mono); }
  .actions { display: flex; gap: 8px; flex-wrap: wrap; }
  button, select, input { font: inherit; color: var(--text); background: var(--panel2); border: 1px solid var(--line); border-radius: 6px; padding: 7px 11px; }
  button { cursor: pointer; }
  button:hover { border-color: var(--accent); }
  button.danger { color: var(--red); border-color: #6e2532; }
  button.primary { background: #103029; border-color: #245c4b; color: var(--accent); }
  main { max-width: 1440px; margin: 0 auto; padding: 20px 24px 60px; display: grid; grid-template-columns: repeat(12, 1fr); gap: 16px; }
  .card { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 16px; min-width: 0; }
  .col-4 { grid-column: span 4; } .col-6 { grid-column: span 6; } .col-8 { grid-column: span 8; } .col-12 { grid-column: span 12; }
  @media (max-width: 980px) { .col-4, .col-6, .col-8 { grid-column: span 12; } }
  .card h2 { font-size: 12px; letter-spacing: .12em; text-transform: uppercase; color: var(--muted); margin: 0 0 12px; display: flex; justify-content: space-between; align-items: center; }
  .big { font-size: 28px; font-weight: 650; font-family: var(--mono); }
  .kpi { display: flex; flex-direction: column; gap: 2px; }
  .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .grid3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
  .metric { background: var(--panel2); border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; }
  .metric .label { color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: .08em; }
  .metric .value { font-family: var(--mono); font-size: 17px; margin-top: 3px; }
  .bar { height: 7px; background: #1b2738; border-radius: 99px; overflow: hidden; margin-top: 8px; }
  .bar > span { display: block; height: 100%; background: linear-gradient(90deg, #34d399, #6ee7b7); }
  .bar.warn > span { background: linear-gradient(90deg, #f59e0b, #fbbf24); }
  .badge { display: inline-block; font: 11px var(--mono); padding: 2px 7px; border-radius: 99px; border: 1px solid var(--line); background: var(--panel2); }
  .badge.pass { color: var(--accent); border-color: #245c4b; }
  .badge.warn { color: var(--amber); border-color: #6b5220; }
  .badge.fail { color: var(--red); border-color: #6e2532; }
  .badge.info { color: var(--blue); border-color: #244871; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th { text-align: left; color: var(--muted); font-weight: 500; text-transform: uppercase; letter-spacing: .06em; font-size: 10px; padding: 6px 8px; border-bottom: 1px solid var(--line); }
  td { padding: 7px 8px; border-bottom: 1px solid #162234; vertical-align: top; }
  .mono { font-family: var(--mono); }
  .muted { color: var(--muted); }
  .timeline { display: flex; flex-direction: column; gap: 6px; max-height: 360px; overflow: auto; }
  .event { display: flex; gap: 10px; align-items: baseline; background: var(--panel2); border: 1px solid var(--line); border-radius: 6px; padding: 7px 10px; font-size: 12px; }
  .event .seq { color: var(--muted); font-family: var(--mono); min-width: 40px; }
  .event .type { color: var(--blue); font-family: var(--mono); min-width: 190px; word-break: break-all; }
  .event.fail .type { color: var(--red); }
  .scroll { max-height: 320px; overflow: auto; }
  .formrow { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
  .formrow input, .formrow select { flex: 1 1 140px; min-width: 0; }
  .note { font-size: 11px; color: var(--muted); margin-top: 8px; }
  .toast { position: fixed; right: 20px; bottom: 20px; background: var(--panel2); border: 1px solid var(--accent); color: var(--text); padding: 10px 14px; border-radius: 8px; display: none; max-width: 420px; z-index: 10; }
  pre { margin: 0; white-space: pre-wrap; word-break: break-word; font-family: var(--mono); font-size: 12px; }
</style>
</head>
<body>
<header>
  <div class="brand">
    <div class="star">✦</div>
    <div>
      <h1>Night Shift · Mission Control</h1>
      <div class="sub" id="subtitle">loading workspace…</div>
    </div>
  </div>
  <div class="actions">
    <button onclick="refresh()">Refresh</button>
    <button id="killBtn" class="danger" onclick="toggleKill()">Engage kill switch</button>
    <button onclick="ingest()">Learn from run log</button>
    <a href="/api/report" target="_blank"><button>Morning report ↗</button></a>
  </div>
</header>
<main>
  <section class="card col-4">
    <h2>Safety &amp; Budget <span id="killBadge"></span></h2>
    <div class="grid2" id="budget"></div>
    <div class="note" id="safetyNote"></div>
  </section>
  <section class="card col-4">
    <h2>Codebase Brain <span id="indexBadge"></span></h2>
    <div class="grid3" id="brainStats"></div>
    <div class="formrow">
      <input id="contextQuery" placeholder="Goal or symbol to retrieve verified context…">
      <button class="primary" onclick="queryContext()">Retrieve</button>
    </div>
    <div class="scroll" id="contextResult" style="margin-top:10px"></div>
  </section>
  <section class="card col-4">
    <h2>Preflight <span id="doctorBadge"></span></h2>
    <div class="scroll" id="doctorChecks"></div>
  </section>

  <section class="card col-8">
    <h2>Mission Director <span id="missionCount"></span></h2>
    <div class="formrow" style="margin-top:0">
      <input id="missionId" placeholder="mission-id" style="flex:0 1 160px">
      <input id="missionGoal" placeholder="What should the crew achieve?">
      <button class="primary" onclick="createMission()">Create mission</button>
    </div>
    <div id="missions" style="margin-top:12px"></div>
  </section>
  <section class="card col-4">
    <h2>Project Knowledge <span id="factCount"></span></h2>
    <div class="formrow" style="margin-top:0">
      <select id="factKind"><option>decision</option><option>failure-lesson</option><option>invariant</option><option>observation</option><option>unknown</option></select>
      <input id="factSubject" placeholder="subject">
      <input id="factStatement" placeholder="statement">
    </div>
    <div class="formrow">
      <input id="factSource" placeholder="source (default: operator)" style="flex:1 1 200px">
      <button class="primary" onclick="addFact()">Record fact</button>
    </div>
    <div class="scroll" id="facts" style="margin-top:10px"></div>
  </section>

  <section class="card col-12">
    <h2>Evidence Chain <span id="logBadge"></span></h2>
    <div id="timeline" class="timeline"></div>
  </section>
</main>
<div class="toast" id="toast"></div>
<script>
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const badge = (text, cls='info') => '<span class="badge '+cls+'">'+esc(text)+'</span>';
function notify(msg, fail=false) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.style.display = 'block'; t.style.borderColor = fail ? 'var(--red)' : 'var(--accent)';
  setTimeout(() => t.style.display = 'none', 5000);
}
async function api(path, options={}) {
  const r = await fetch(path, options);
  const ct = r.headers.get('content-type') || '';
  const body = ct.includes('json') ? await r.json() : await r.text();
  if (!r.ok) throw new Error(body?.error || body || r.statusText);
  return body;
}
function metric(label, value, pct) {
  return '<div class="metric"><div class="label">'+esc(label)+'</div><div class="value">'+esc(value)+'</div>'+
    (pct === undefined ? '' : '<div class="bar '+(pct>85?'warn':'')+'"><span style="width:'+Math.min(100,pct)+'%"></span></div>')+'</div>';
}
function render(s) {
  document.getElementById('subtitle').textContent = s.project.name + ' · ' + (s.project.branch||'detached') + ' · ' + (s.project.head||'no head').slice(0,12) + ' · ' + s.generatedAt.slice(11,19) + 'Z';
  const b = s.broker;
  document.getElementById('killBadge').innerHTML = badge(s.safety.killSwitchEngaged ? 'KILL ENGAGED' : 'ARMED', s.safety.killSwitchEngaged ? 'fail' : 'pass');
  document.getElementById('budget').innerHTML =
    metric('Tokens', b.committedTokens.toLocaleString() + ' / ' + s.limits.maxTokens.toLocaleString(), (b.committedTokens / s.limits.maxTokens) * 100) +
    metric('USD accounted', '$' + b.committedUsd.toFixed(4) + ' / $' + s.limits.maxUsd, (b.committedUsd / s.limits.maxUsd) * 100) +
    metric('Open reservations', b.openReservations, 0) +
    metric('Sandbox', s.safety.sandbox, 0);
  document.getElementById('safetyNote').textContent = 'Kill switch: ' + (s.safety.killSwitchEngaged ? 'ENGAGED' : 'clear') +
    ' · Router: ' + (s.safety.routerReady ? 'ready' : s.safety.routerIssues.length + ' issue(s)') +
    ' · Broker state: ' + (b.stateFile || 'memory');
  document.getElementById('killBtn').textContent = s.safety.killSwitchEngaged ? 'Disengage kill switch' : 'Engage kill switch';

  const idx = s.brain.index;
  document.getElementById('indexBadge').innerHTML = idx ? badge('gen '+idx.generation, 'pass') : badge('not indexed', 'warn');
  document.getElementById('brainStats').innerHTML =
    metric('Files', idx ? idx.files : '—') + metric('Symbols', idx ? idx.symbols : '—') + metric('Facts', s.brain.stats.current);
  document.getElementById('factCount').textContent = s.brain.stats.current + ' current';
  document.getElementById('facts').innerHTML = s.brain.facts.length
    ? s.brain.facts.map(f => '<div class="event"><div>'+badge(f.kind, f.kind==='failure-lesson'?'warn':'info')+'</div><div><b>'+esc(f.subject)+'</b><div class="muted">'+esc(f.statement)+'</div><div class="muted mono">'+esc(f.source)+' · conf '+f.confidence+'</div></div></div>').join('')
    : '<div class="muted">No facts recorded yet. Learn from the run log or add a fact above.</div>';

  document.getElementById('doctorBadge').innerHTML = badge(s.doctor.ok ? 'offline ready' : 'blocked', s.doctor.ok ? 'pass' : 'fail') +
    ' ' + badge(s.doctor.readyForLive ? 'live ready' : 'live pending', s.doctor.readyForLive ? 'pass' : 'warn');
  document.getElementById('logBadge').innerHTML = badge(s.runLog.valid ? 'CHAIN VALID' : 'CHAIN INVALID', s.runLog.valid ? 'pass' : 'fail') +
    ' ' + s.runLog.events + ' events';
  document.getElementById('doctorChecks').innerHTML = (window.__doctorChecks || []).map(c =>
    '<div class="event '+(c.status==='fail'?'fail':'')+'"><div>'+badge(c.status.toUpperCase(), c.status)+'</div><div><b>'+esc(c.title)+'</b><div class="muted">'+esc(c.detail)+'</div>'+(c.fix?'<div class="muted">fix: '+esc(c.fix)+'</div>':'')+'</div></div>').join('');

  document.getElementById('missionCount').textContent = s.missions.length + ' mission(s)';
  document.getElementById('missions').innerHTML = s.missions.length ? s.missions.map(m => {
    const r = m.record;
    let actions = '';
    if (['planned','interrupted'].includes(r.state)) actions += '<button onclick="missionAction(\\''+esc(r.id)+'\\',\\'start\\')">Start</button> ';
    if (r.state === 'running') actions += '<button onclick="missionAction(\\''+esc(r.id)+'\\',\\'interrupt\\')">Interrupt</button> ';
    if (['planned','running','interrupted'].includes(r.state)) actions += '<button onclick="missionAction(\\''+esc(r.id)+'\\',\\'stop\\')">Stop</button>';
    return '<div style="border:1px solid var(--line);border-radius:8px;padding:10px;margin-bottom:8px;background:var(--panel2)">'+
      '<div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap"><b>'+esc(r.id)+'</b> '+badge(r.state, r.state==='running'?'pass':r.state==='failed'?'fail':'info')+' <span class="muted mono">'+r.cyclesRun+'/'+r.maxCycles+' cycles</span></div>'+
      '<div class="muted">'+esc(r.goal)+'</div><div class="muted mono">strategy: '+esc(r.strategy)+'</div>'+
      '<div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap">'+actions+'</div>'+
      (m.decisions.length ? '<div class="muted" style="margin-top:8px">Latest decision: '+esc(m.decisions.at(-1).kind)+' — '+esc(m.decisions.at(-1).explanation)+'</div>' : '')+
      '</div>';
  }).join('') : '<div class="muted">No missions yet. Create one above; the ledger is durable across restarts.</div>';

  document.getElementById('timeline').innerHTML = s.recentEvents.length ? s.recentEvents.map(e =>
    '<div class="event '+(/fail|error|blocked|abort/i.test(e.type)?'fail':'')+'"><div class="seq">#'+e.seq+'</div><div class="type">'+esc(e.type)+'</div><div class="muted">'+esc(e.at.slice(11,19))+'Z · '+esc(JSON.stringify(e.data).slice(0,180))+'</div></div>'
  ).join('') : '<div class="muted">No events recorded yet.</div>';
}
async function refresh() {
  try {
    const [s, doc] = await Promise.all([api('/api/status'), api('/api/doctor')]);
    window.__doctorChecks = doc.checks;
    render(s);
  } catch (e) { notify('Refresh failed: ' + e.message, true); }
}
async function toggleKill() {
  const engaged = document.getElementById('killBtn').textContent.includes('Disengage');
  try { await api('/api/'+(engaged?'unkill':'kill'), {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({reason:'dashboard operator'})}); notify(engaged?'Kill switch disengaged':'Kill switch engaged'); refresh(); }
  catch (e) { notify(e.message, true); }
}
async function createMission() {
  try {
    await api('/api/mission', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({id:document.getElementById('missionId').value.trim(), goal:document.getElementById('missionGoal').value.trim()})});
    document.getElementById('missionId').value=''; document.getElementById('missionGoal').value='';
    notify('Mission created'); refresh();
  } catch (e) { notify(e.message, true); }
}
async function missionAction(id, action) {
  try { await api('/api/mission/'+encodeURIComponent(id)+'/'+action, {method:'POST'}); notify('Mission '+action); refresh(); }
  catch (e) { notify(e.message, true); }
}
async function addFact() {
  try {
    await api('/api/facts', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({
      kind: document.getElementById('factKind').value,
      subject: document.getElementById('factSubject').value.trim(),
      statement: document.getElementById('factStatement').value.trim(),
      source: document.getElementById('factSource').value.trim() || 'operator',
      confidence: 0.8,
    })});
    ['factSubject','factStatement','factSource'].forEach(id => document.getElementById(id).value='');
    notify('Fact recorded'); refresh();
  } catch (e) { notify(e.message, true); }
}
async function ingest() {
  try { const r = await api('/api/ingest', {method:'POST'}); notify('Learned '+r.recorded.length+' lesson(s) from '+r.events+' events'+(r.valid?'':' · chain invalid')); refresh(); }
  catch (e) { notify(e.message, true); }
}
async function queryContext() {
  const q = document.getElementById('contextQuery').value.trim();
  if (!q) return;
  try {
    const p = await api('/api/context?q='+encodeURIComponent(q));
    document.getElementById('contextResult').innerHTML = '<div class="muted mono">gen '+(p.generation??'—')+' · '+(p.commit||'—').slice(0,12)+' · '+p.slices.length+' slices · '+p.unknowns.length+' unknowns</div><pre>'+esc(p.text.slice(0,3500))+'</pre>';
  } catch (e) { document.getElementById('contextResult').innerHTML = '<div class="muted" style="color:var(--red)">'+esc(e.message)+'</div>'; }
}
refresh();
setInterval(refresh, 8000);
</script>
</body>
</html>`;

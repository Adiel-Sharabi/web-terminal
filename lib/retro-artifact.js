'use strict';
// #629 - the weekly retrospective as one short visual page: the owner's private artifact.
//
// lib/usage-retro.js owns the week's figures and saves them (logs/retro/<Monday>.json); this file only
// turns a saved week, the weekly series behind its charts and an optional notes file into one
// self-contained HTML page. It computes no figure of its own: the series come from
// lib/usage-report.js's buildReport and lib/usage-retro.js's weekValues, the same as the report.
//
// The notes file (logs/retro/notes-<Monday>.json, never in the repo) holds what a person or a review
// wrote about that week: the problems in plain words, the verdicts, the stuck items grouped by what
// blocks them. Without it the page says what the saved week says. Every string reaches the page
// as JSON inside a script element, with `<` escaped, and is drawn with textContent: nothing in the
// data is ever markup.
//
// HOT-RELOAD ONLY: loaded by scripts/retro-artifact.js, never by pty-worker.js.

const { buildReport } = require('./usage-report');
const { unitsOf, cacheWriteUnitsOf } = require('./usage-weights');
const { weekValues, weekEndAt, summaryText, accountNames } = require('./usage-retro');

const MODEL_GROUPS = Object.freeze([['opus', 'Opus'], ['sonnet', 'Sonnet'], ['haiku', 'Haiku'], ['other', 'Other']]);
const R1 = (x) => Math.round(x * 10) / 10;

/** The model family a ledger model id belongs to. */
function familyOf(model) {
  const m = String(model || '').toLowerCase();
  return m.startsWith('opus') ? 'opus' : m.startsWith('sonnet') ? 'sonnet' : m.startsWith('haiku') ? 'haiku' : 'other';
}

/** One entry per week (oldest first) for the charts: units by model family, by kind of token, and the few
 *  figures the page plots, all from the ledger [records] as the report reads them. */
function weeklySeries(records, weeks, { now, workSource = null } = {}) {
  return weeks.map((week) => {
    const r = buildReport(records, { now: weekEndAt(week, now), days: 7, workSource });
    const byModel = Object.fromEntries(MODEL_GROUPS.map(([k]) => [k, 0]));
    for (const m of r.byModel) byModel[familyOf(m.model)] += m.unitsM;
    const t = r.totals.tokM;
    const v = weekValues(records, week, { now, gh: {}, workSource }).values;
    return {
      week,
      units: r.totals.unitsM,
      byModel: Object.fromEntries(Object.entries(byModel).map(([k, x]) => [k, R1(x)])),
      // lib/usage-weights.js's weights, one kind of token at a time: the three add up to the week's units
      byKind: { cacheRead: R1(unitsOf({ cr: t.cr })), cacheWrite: R1(cacheWriteUnitsOf(t)), output: R1(unitsOf({ in: t.in, out: t.out })) },
      itemsDone: v.items_done, unitsPerItem: v.units_per_item, prompts: v.prompts, waitYouH: v.wait_you_h,
    };
  });
}

/** What the page draws, from a saved retrospective [retro], its [series] and optional [notes]. */
function artifactModel({ retro, series, notes = null, builtAt = Date.now() }) {
  const card = Object.fromEntries(retro.card.map((c) => [c.id, c]));
  const n = notes || {};
  const firstSentence = (s) => (typeof s === 'string' && s ? s.split(/(?<=\.)\s/)[0] : null);
  const stale = retro.preview && retro.preview.staleItems;
  const stuckGroups = n.stuck && Array.isArray(n.stuck.groups) ? n.stuck.groups : stale && stale.oldest ? groupByTracker(stale.oldest) : [];
  return {
    week: retro.week, to: retro.to, builtAt: new Date(builtAt).toISOString(),
    headline: n.headline || firstSentence(retro.judgement) || `The week of ${retro.week}`,
    // the judgement's first sentence is the headline: the summary is the rest, never the same words twice
    summary: n.summary || (n.headline ? retro.judgement : restAfterFirst(retro.judgement)) || null,
    kpis: ['units', 'items_done', 'units_per_item', 'prompts', 'wait_you_h',
      'items_ready', 'items_merged', 'items_waiting', 'units_per_ready', 'management_share', 'stuck_unseen'] /* #1021 */ .filter((id) => card[id]).map((id) => {
      const c = card[id];
      // how many cases it rests on (not for a count, which is its own), and how many earlier weeks compare
      return { id, label: c.label, unit: c.unit, value: c.value, mean: c.mean, expected: c.basis === 'rate' ? c.expected ?? null : null, trend: c.trend, better: c.better, n: c.kind && c.kind !== 'count' ? c.n ?? null : null, weeks: c.weeks ?? null, redefined: c.redefined || null };
    }),
    // #675 - "where the week went", as the saved week's own sentences (lib/usage-retro.js writes them); null for an older week
    went: summaryText(retro.summary),
    // #1021 - each account's points of its week, named by what stands before the @
    accounts: ((list, names) => list.map((a, i) => ({ name: names[i], gained: a.gained, used: a.used })))(retro.accounts || [], accountNames((retro.accounts || []).map((a) => a.account))),
    // #638 - the changes made to move the figures, as lib/usage-changes.js reported them
    changes: retro.changes || { live: [], planned: [], due: [] },
    series,
    problems: Array.isArray(n.problems) ? n.problems : (retro.proposals || []).map((p) => {
      const loss = (retro.losses || []).find((l) => l.id === p.id) || {};
      return { title: loss.label || p.id, plain: `${loss.amount ?? '?'} ${loss.unit || ''} this week.`, fix: p.change, verdict: null, issue: null };
    }),
    review: Array.isArray(n.review) ? n.review : [],
    reviewBy: n.reviewBy || null,
    stuck: {
      groups: stuckGroups,
      total: n.stuck && Number.isFinite(n.stuck.total) ? n.stuck.total : stale ? stale.total : null,
      closedInTracker: n.stuck && Number.isFinite(n.stuck.closedInTracker) ? n.stuck.closedInTracker : stale ? stale.closedInTracker || 0 : 0,
      testData: n.stuck && Number.isFinite(n.stuck.testData) ? n.stuck.testData : 0,
    },
    notRecorded: Array.isArray(n.notRecorded) ? n.notRecorded : retro.card.filter((c) => c.value === null).map((c) => ({
      metric: c.label, why: retro.sources && retro.sources.opsFrom && !retro.sources.opsFrom.length && c.source === 'ops' ? 'Its recorder started after this week ended.' : 'No data for this week.', when: null,
    })),
  };
}

/** [s] after its first sentence; null when nothing follows. */
function restAfterFirst(s) {
  if (typeof s !== 'string') return null;
  const parts = s.split(/(?<=\.)\s/);
  return parts.length > 1 ? parts.slice(1).join(' ') : null;
}

/** Stuck items grouped by the state their tracker gives, when no notes group them by what blocks them. */
function groupByTracker(items) {
  const by = new Map();
  for (const it of items) {
    const g = it.trackerState ? `Tracker says: ${it.trackerState}` : `Dashboard says: ${it.state || 'unknown'}`;
    if (!by.has(g)) by.set(g, []);
    by.get(g).push({ ref: it.item, title: it.title || null, days: it.days, blocker: null });
  }
  return [...by].map(([name, list]) => ({ name, items: list }));
}

/** A JSON value safe inside a <script> element. */
const LS = new RegExp(String.fromCodePoint(0x2028), 'g');
const PS = new RegExp(String.fromCodePoint(0x2029), 'g');
const scriptJson = (v) => JSON.stringify(v).replace(/</g, '\\u003c').replace(LS, '\\u2028').replace(PS, '\\u2029');

/** The whole page. Fixed text lives in the HTML; every value from [model] is drawn with textContent. */
function renderArtifact(model) {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Weekly retrospective</title>
<meta name="claude:search" content="A weekly engineering retrospective for an AI-assisted development fleet: what the week cost, where the cost went, which problems are real and how to fix each, and which work items are stuck. Charts of weekly cost by model and by kind of token, problem cards with verdicts, and a list of stuck work. A weekly report or scorecard.">
<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Schibsted+Grotesk:wght@400;600;800&display=swap" rel="stylesheet">
<style>
/* VOICE: a calm weekly report, finding first, plain words.
   IDEA: a pharmacy label - the week cut into a few clear boxes, each with one instruction.
   PICTURE: two stacked-bar charts of five weeks: cost by model and by kind of token.
   COLOUR and TYPE: white, emerald blocks, pale pink for problems, black; Schibsted Grotesk.
   LAYOUT: title and figures, the charts, problems, changes made, stuck work, what is not recorded. */
:root{color-scheme:light dark;--bg:light-dark(#fff,#04140d);--ink:light-dark(#0b0b0b,#eef5f0);--dim:light-dark(#55605a,#9fb3a8);--em:#00a86b;--em2:light-dark(#e3f6ee,#0b2a1d);--pink:light-dark(#ffd6e0,#3a1822);--line:light-dark(#d9e2dd,#1f3a2d);--opus:#00a86b;--sonnet:#7c5cff;--haiku:#f0a202;--other:#9aa5a0;--cr:#00a86b;--cw:#ff6b8b;--out:#3d7bd9}
:root[data-theme=light]{color-scheme:light}:root[data-theme=dark]{color-scheme:dark}
*{box-sizing:border-box;min-width:0}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 "Schibsted Grotesk",system-ui,sans-serif;overflow-x:clip}
.band{padding:clamp(24px,4vw,56px) max(5vw,16px);max-width:1240px;margin:0 auto}
h1{font-size:clamp(28px,4.4vw,46px);line-height:1.08;font-weight:800;margin:6px 0 12px;text-wrap:balance}
h2{font-size:26px;line-height:1.15;margin:0 0 14px;font-weight:800}
.dim{color:var(--dim)}.small{font-size:14px}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-top:18px}
.kpi{background:var(--em2);padding:14px 16px;border-radius:6px}.kpi b{display:block;font-size:30px;line-height:1.1;font-weight:800;white-space:nowrap}
.kpi .d{font-size:14px}.good{color:var(--em)}.bad{color:#e0406a}
.charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,420px),1fr));gap:24px}
.fig{position:relative;min-height:280px}.fig>svg{position:absolute;inset:0;width:100%;height:100%}
.legend{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:14px;margin:6px 0}.legend i{display:inline-block;width:11px;height:11px;border-radius:2px;margin-right:5px;vertical-align:-1px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr));gap:14px}
.card{border:1px solid var(--line);border-radius:8px;padding:16px 18px;background:var(--bg)}
.card.problem{background:var(--pink);border-color:transparent}
.card h3{margin:0 0 6px;font-size:19px;line-height:1.25}.card p{margin:6px 0}
.tag{display:inline-block;font-size:13px;font-weight:600;padding:2px 8px;border-radius:99px;background:var(--bg);margin-right:6px}
.v-stands{color:var(--em)}.v-does-not{color:#e0406a}.v-partly{color:#b97700}.v-unknown{color:var(--dim)}
table{width:100%;border-collapse:collapse;font-size:15px}th,td{text-align:left;padding:7px 8px;border-bottom:1px solid var(--line);vertical-align:top}th{font-weight:600}td.n,th.n{text-align:right;white-space:nowrap}
details{margin:10px 0;border-top:1px solid var(--line);padding-top:8px}summary{cursor:pointer;font-weight:600;font-size:17px;padding:6px 0;min-height:44px;display:flex;align-items:center}
a{color:inherit}
.tip{position:absolute;pointer-events:none;background:var(--ink);color:var(--bg);font-size:13px;padding:6px 8px;border-radius:4px;white-space:nowrap;display:none;z-index:2}
@media(max-width:600px){table{font-size:13px}.stack thead{display:none}.stack tr{display:grid;padding-block:10px}.stack td{display:flow-root;border:0;padding:3px 0;padding-inline-start:7em;text-align:start}.stack td::before{content:attr(data-l);float:inline-start;width:6.5em;margin-inline-start:-7em;color:var(--dim)}.stack td:empty{display:none}}
@media(prefers-reduced-motion:no-preference){.bar{transition:opacity .2s}}
</style></head><body>
<section class="band" id="top"><div class="dim small" id="when"></div><h1 id="headline"></h1><p id="summary"></p><div class="kpis" id="kpis"></div></section>
<section class="band" id="went"><h2 id="wentTitle"></h2><p id="wentLead"></p><ul id="wentGroups"></ul><div id="wentFacts"></div><h3 id="wentLossTitle"></h3><ol id="wentLosses"></ol></section>
<section class="band" id="where"><h2>Where the week's units went</h2>
<p class="dim small">Units are weighted tokens: they weigh a token by its kind, not by the model's price, so an Opus token and a Sonnet token count the same here.</p>
<div class="charts"><div><div class="legend" id="lg-model"></div><div class="fig" id="ch-model"><svg></svg><div class="tip"></div></div></div>
<div><div class="legend" id="lg-kind"></div><div class="fig" id="ch-kind"><svg></svg><div class="tip"></div></div></div></div></section>
<section class="band" id="problems"><h2>The problems, and how to fix each</h2><div class="cards" id="cards"></div></section>
<section class="band" id="changes"><h2>Changes and their effect</h2><p id="changesDue"></p><div class="cards" id="changeCards"></div><p class="dim small" id="changesPlanned"></p></section>
<section class="band" id="accounts"><h2>Claude accounts</h2><table class="stack"><thead><tr><th>Account</th><th class="n">Points of its week spent</th><th class="n">Used at the week's end (%)</th></tr></thead><tbody id="accountRows"></tbody></table></section>
<section class="band" id="review"><h2>Do the report's conclusions stand?</h2><p class="dim small" id="reviewBy"></p>
<table class="stack"><thead><tr><th>Conclusion</th><th>Verdict</th><th>Why</th></tr></thead><tbody id="reviewRows"></tbody></table></section>
<section class="band" id="stuck"><h2>Stuck work, by what it waits on</h2><p id="stuckNote"></p><div id="stuckGroups"></div></section>
<section class="band" id="missing"><h2>Not recorded yet</h2><table class="stack"><thead><tr><th>Figure</th><th>Why</th><th>From</th></tr></thead><tbody id="missingRows"></tbody></table></section>
<script type="application/json" id="data">${scriptJson(model)}</script>
<script>{
const D=JSON.parse(document.getElementById('data').textContent);
const el=(t,c,txt)=>{const e=document.createElement(t);if(c)e.className=c;if(txt!==undefined&&txt!==null)e.textContent=String(txt);return e;};
const fmt=(v,u)=>v===null||v===undefined?'not recorded':(u==='M'?v+'M':u==='h'?v+' h':u==='min'?v+' min':u==='%'?v+'%':String(v));
const day=(w)=>new Date(w+'T12:00:00Z').toLocaleDateString(undefined,{month:'short',day:'numeric'});
document.getElementById('when').textContent='Week of '+day(D.week)+' to '+day(D.to)+' \\u00b7 built '+new Date(D.builtAt).toLocaleString();
document.getElementById('headline').textContent=D.headline;
document.getElementById('summary').textContent=D.summary||'';
const K=document.getElementById('kpis');
for(const k of D.kpis){const c=el('div','kpi');c.append(el('div','small',k.label));c.append(el('b','',fmt(k.value,k.unit)));
 if(k.n!==null&&k.n!==undefined&&k.value!==null)c.append(el('div','small dim','n='+k.n));
 const d=el('div','d');const over=k.weeks===1?'1 earlier week':(k.weeks||4)+' earlier weeks';
 if(k.redefined){d.textContent='definition changed '+k.redefined+', not compared';d.className='d dim';}
 else if(k.trend==='few'){d.textContent='too few cases to compare';d.className='d dim';}
 else if(k.mean!==null&&k.value!==null){const adj=k.expected!==null&&k.expected!==undefined;const ref=adj?k.expected:k.mean;const pct=ref?Math.round(100*(k.value-ref)/ref):0;d.textContent=(pct>0?'+':'')+pct+'% vs '+over+(adj?' at this week\u2019s level of work':'');d.className='d '+(k.trend==='better'?'good':k.trend==='worse'?'bad':'dim');}else{d.textContent='no earlier week to compare';d.className='d dim';}
 c.append(d);K.append(c);}
const WW=D.went;
if(!WW)document.getElementById('went').style.display='none';
else{document.getElementById('wentTitle').textContent=WW.title;document.getElementById('wentLead').textContent=WW.lead;
 for(const g of WW.groups)document.getElementById('wentGroups').append(el('li','',g));
 for(const f of WW.facts)document.getElementById('wentFacts').append(el('p','',f));
 if(WW.losses.length){document.getElementById('wentLossTitle').textContent=WW.lossesTitle;for(const l of WW.losses)document.getElementById('wentLosses').append(el('li','',l));}}
const MODELS=[['opus','Opus','--opus'],['sonnet','Sonnet','--sonnet'],['haiku','Haiku','--haiku'],['other','Other','--other']];
const KINDS=[['cacheRead','Re-reading context (cache read)','--cr'],['cacheWrite','Writing context (cache write)','--cw'],['output','Output and fresh input','--out']];
function legend(id,keys){const L=document.getElementById(id);for(const[,n,v]of keys){const s=el('span');const i=el('i');i.style.background='var('+v+')';s.append(i,document.createTextNode(n));L.append(s);}}
legend('lg-model',MODELS);legend('lg-kind',KINDS);
function stacked(id,get,keys){const box=document.getElementById(id),s=box.querySelector('svg'),tip=box.querySelector('.tip');
 const draw=()=>{const W=s.clientWidth,H=s.clientHeight;if(!W||!H)return;const pad={l:44,r:8,t:10,b:28};const iw=W-pad.l-pad.r,ih=H-pad.t-pad.b;
  const tot=D.series.map(w=>keys.reduce((n,[k])=>n+(get(w)[k]||0),0));const max=Math.max(1,...tot)*1.08;const bw=iw/D.series.length;const ns='http://www.w3.org/2000/svg';
  s.textContent='';const mk=(t,a)=>{const e=document.createElementNS(ns,t);for(const k in a)e.setAttribute(k,a[k]);return e;};
  for(let g=0;g<=4;g++){const v=max*g/4,y=pad.t+ih-ih*g/4;s.append(mk('line',{x1:pad.l,x2:W-pad.r,y1:y,y2:y,stroke:'currentColor','stroke-opacity':.12}));if(W>360||g%2===0){const t=mk('text',{x:pad.l-6,y:y+4,'text-anchor':'end','font-size':12,fill:'currentColor','fill-opacity':.6});t.textContent=Math.round(v)+'M';s.append(t);}}
  D.series.forEach((w,i)=>{let y=pad.t+ih;const x=pad.l+i*bw+bw*0.18,ww=bw*0.64;
   for(const[k,n,c]of keys){const v=get(w)[k]||0;const h=ih*v/max;y-=h;const r=mk('rect',{x,y,width:ww,height:Math.max(0,h),fill:'var('+c+')',class:'bar'});
    r.addEventListener('pointerenter',()=>{tip.textContent=day(w.week)+': '+n+' '+v+'M of '+Math.round(tot[i])+'M';tip.style.display='block';const L=Math.min(Math.max(0,x+ww/2-70),W-150);tip.style.left=L+'px';tip.style.top=Math.max(0,y-34)+'px';});
    r.addEventListener('pointerleave',()=>{tip.style.display='none';});s.append(r);}
   const t=mk('text',{x:x+ww/2,y:H-8,'text-anchor':'middle','font-size':12,fill:'currentColor','fill-opacity':.7});t.textContent=day(w.week);s.append(t);});};
 const ro=new ResizeObserver(draw);ro.observe(s);draw();}
stacked('ch-model',w=>w.byModel,MODELS);stacked('ch-kind',w=>w.byKind,KINDS);
const VERD={'stands':'Stands','does-not':'Does not stand','partly':'Partly','unknown':'Cannot be known yet'};
const C=document.getElementById('cards');
for(const p of D.problems){const c=el('div','card problem');c.append(el('h3','',p.title));
 if(p.verdict){c.append(el('span','tag v-'+p.verdict,VERD[p.verdict]||p.verdict));}
 if(p.issue){const a=el('span','tag',p.issue);c.append(a);}
 if(p.plain)c.append(el('p','',p.plain));if(p.evidence)c.append(el('p','dim small',p.evidence));
 if(p.fix){const f=el('p');f.append(el('strong','','Fix: '),document.createTextNode(p.fix));c.append(f);}C.append(c);}
if(!D.problems.length)C.append(el('p','dim','No problems were named for this week.'));
const CH=D.changes,names=(l)=>l.map(x=>x.ref+' '+x.title).join('; ');
if(!CH.live.length&&!CH.planned.length&&!CH.due.length)document.getElementById('changes').style.display='none';
document.getElementById('changesDue').textContent=CH.due.length?'Due for review: '+names(CH.due)+'.':'';
document.getElementById('changesPlanned').textContent=CH.planned.length?'Planned, not live yet: '+names(CH.planned)+'.':'';
for(const c of CH.live){const box=el('div','card');box.append(el('h3','',c.ref+' '+c.title));
 box.append(el('p','dim small','Live '+c.liveOn+(c.revertedOn?', reverted '+c.revertedOn:'')+(c.verdict?'. Verdict: '+c.verdict:c.reviewOn?'. Review on '+c.reviewOn:'')+(c.kind==='definition'?'. What these figures mean changed: weeks before and after are not comparable.':'')));
 for(const f of c.figures){const p=el('p');p.append(el('strong','',f.label+': '),document.createTextNode(f.base===null?'no value before':fmt(f.base,f.unit)+' before'));
  if(f.state==='not-computed')p.append(el('span','dim',' \u00b7 not computed by the report'));
  else if(!f.weeks.length)p.append(el('span','dim',f.state==='too-early'?' \u00b7 too early':' \u00b7 no whole week since'));
  for(const w of f.weeks){p.append(el('br'),el('span','',day(w.week)+': '+fmt(w.value,f.unit)+(w.n===null?'':' ('+w.n+' '+w.of+')')+(w.expected===null||w.expected===undefined?'':' (expected '+fmt(w.expected,f.unit)+' at this week\u2019s level of work)')+' '),el('span',w.trend==='better'?'good':w.trend==='worse'?'bad':'dim',w.trend||(w.note?w.note+', not compared':'')));}
  if(f.measured!==null)p.append(el('br'),el('span','','measured at the review: '+fmt(f.measured,f.unit)));
  box.append(p);}
 document.getElementById('changeCards').append(box);}
const AC=D.accounts||[];if(!AC.length)document.getElementById('accounts').style.display='none';
for(const a of AC){const tr=el('tr');tr.append(el('td','',a.name),el('td','n',a.gained===null?'not recorded':a.gained),el('td','n',a.used===null?'not recorded':a.used));document.getElementById('accountRows').append(tr);}
const RV=document.getElementById('reviewRows');document.getElementById('reviewBy').textContent=D.reviewBy||'';
if(!D.review.length)document.getElementById('review').style.display='none';
for(const r of D.review){const tr=el('tr');tr.append(el('td','',r.claim),el('td','v-'+r.verdict,VERD[r.verdict]||r.verdict),el('td','',r.why));RV.append(tr);}
const S=D.stuck;const sn=document.getElementById('stuckNote');
sn.textContent=(S.total!==null?S.total+' work items have been open over a week and were touched in the last two.':'')+(S.closedInTracker?' '+S.closedInTracker+' more are already closed or delivered in their tracker; their sessions never reported it.':'')+(S.testData?' '+S.testData+' are test data.':'');
const SG=document.getElementById('stuckGroups');
S.groups.forEach((g,gi)=>{const d=el('details');if(gi<2)d.open=true;d.append(el('summary','',g.name+' ('+g.items.length+')'));
 const t=el('table','stack');t.innerHTML='<thead><tr><th>Item</th><th>Title</th><th class="n">Days</th><th>Waits on</th></tr></thead>';const b=el('tbody');
 for(const it of g.items){const tr=el('tr');tr.append(el('td','',it.ref),el('td','',it.title||'(no title found)'),el('td','n',it.days),el('td','dim',it.blocker||''));b.append(tr);}
 t.append(b);d.append(t);SG.append(d);});
const M=document.getElementById('missingRows');
for(const m of D.notRecorded){const tr=el('tr');tr.append(el('td','',m.metric),el('td','',m.why),el('td','dim',m.when||''));M.append(tr);}
if(!D.notRecorded.length)document.getElementById('missing').style.display='none';
for(const c of document.querySelectorAll('.stack td')){const h=c.closest('table').rows[0].cells[c.cellIndex];if(h)c.dataset.l=h.textContent;}
}</script></body></html>
`;
}

module.exports = { MODEL_GROUPS, familyOf, weeklySeries, artifactModel, groupByTracker, renderArtifact, scriptJson };

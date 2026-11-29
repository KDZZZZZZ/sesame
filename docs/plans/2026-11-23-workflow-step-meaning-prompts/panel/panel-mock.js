// Injected into the live app page: renders the proposed plan panel from real board data, using the app's own tokens.
// window.__mockPanel(plan, { anchor: DOMRect-like, open: { group: bool, rows: string[] } })
(() => {
const I = {
  done: '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
  running: '<path d="M21 12a9 9 0 1 1-6.219-8.56"/>',
  ready: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="3" fill="currentColor" stroke="none"/>',
  waiting: '<path d="M10.1 2.182a10 10 0 0 1 3.8 0"/><path d="M13.9 21.818a10 10 0 0 1-3.8 0"/><path d="M17.609 3.721a10 10 0 0 1 2.69 2.7"/><path d="M2.182 13.9a10 10 0 0 1 0-3.8"/><path d="M20.279 17.609a10 10 0 0 1-2.7 2.69"/><path d="M21.818 10.1a10 10 0 0 1 0 3.8"/><path d="M3.721 6.391a10 10 0 0 1 2.7-2.69"/><path d="M6.391 20.279a10 10 0 0 1-2.69-2.7"/>',
  failed: '<circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/>',
  skipped: '<circle cx="12" cy="12" r="10"/><path d="M8 12h8"/>',
  not_needed: '<circle cx="12" cy="12" r="10"/><path d="M8 12h8"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  open: '<path d="M7 7h10v10"/><path d="M7 17 17 7"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
};
const svg = (name, cls = '') => `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${I[name]}</svg>`;
const L = { ready: '可开始', running: '进行中', waiting: '等待', done: '完成', failed: '失败，可重试', skipped: '已放弃', not_needed: '不需要' };
const R = { queued: '排队中', running: '进行中', completed: '完成', interrupted: '已中断', cancelled: '已取消' };
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const reasonText = r => {
  if (!r) return '';
  if (r.kind === 'wait') return [r.steps?.length && `等待「${r.steps.join('、')}」完成`, r.presets?.length && `需要先安排：${r.presets.join('、')}`].filter(Boolean).join('；');
  if (r.kind === 'external') return '需要外部输入';
  if (r.kind === 'outcome') return r.steps?.length ? `「${r.steps.join('、')}」的结果不满足这一步的要求` : '已有结果不满足这一步的要求';
  if (r.kind === 'skipped') return `「${(r.steps ?? []).join('、')}」已放弃，这一步无法进行`;
  return `正在通过「${r.workflow ?? '回退计划'}」补齐`;
};
const css = `
.wp-mock{position:fixed;z-index:90;display:flex;flex-direction:column;width:min(400px,calc(100vw - 24px));max-height:min(62dvh,480px);
  border:1px solid var(--border-strong);border-radius:var(--radius-card);background:var(--overlay);color:var(--foreground);box-shadow:var(--overlay-shadow);font:13px/1.5 var(--sans);overflow:hidden}
.wp-head{flex:none;display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;column-gap:8px;row-gap:2px;padding:12px 8px 12px 16px}
.wp-head h3{margin:0;font:600 14px/1.45 var(--sans);overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.wp-sub{grid-column:1/-1;margin:0;color:var(--muted);font-size:12px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.wp-close{display:grid;place-items:center;width:28px;height:28px;border:0;border-radius:8px;background:transparent;color:var(--muted);cursor:pointer}
.wp-close:hover{color:var(--foreground);background:color-mix(in srgb,var(--foreground) 6%,transparent)}
.wp-close svg{width:16px;height:16px}
.wp-track{grid-column:1/-1;display:flex;gap:3px;margin:8px 8px 0 0}
.wp-track i{flex:1;height:4px;border-radius:2px;background:color-mix(in srgb,var(--foreground) 10%,transparent)}
.wp-track i[data-s=done]{background:var(--success)}
.wp-track i[data-s=running]{background:var(--brand-primary)}
.wp-track i[data-s=ready]{background:color-mix(in srgb,var(--brand-primary) 35%,transparent)}
.wp-track i[data-s=failed]{background:var(--danger)}
.wp-track i[data-s=skipped],.wp-track i[data-s=not_needed]{background:repeating-linear-gradient(135deg,color-mix(in srgb,var(--foreground) 14%,transparent) 0 2px,transparent 2px 4px)}
.wp-list{min-height:0;margin:0;padding:4px 6px 8px;overflow-y:auto;overscroll-behavior:contain;list-style:none;border-top:1px solid var(--separator)}
.wp-row{border-radius:8px}
.wp-row + .wp-row{margin-top:1px}
.wp-row[data-current]{background:color-mix(in srgb,var(--brand-primary) 6%,transparent)}
.wp-hd{display:grid;grid-template-columns:16px minmax(0,1fr) auto 14px;align-items:center;gap:10px;width:100%;min-height:34px;padding:6px 8px 6px 10px;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;text-align:start;cursor:pointer}
.wp-hd:hover{background:color-mix(in srgb,var(--foreground) 5%,transparent)}
.wp-ic{width:16px;height:16px}
.wp-ic.done{color:var(--success)} .wp-ic.running{color:var(--brand-primary);animation:wp-spin 1s linear infinite}
.wp-ic.ready{color:var(--brand-primary)} .wp-ic.waiting{color:var(--subtle)} .wp-ic.failed{color:var(--danger)}
.wp-ic.skipped,.wp-ic.not_needed{color:var(--subtle)}
@keyframes wp-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.wp-ic.running{animation:none}}
.wp-title{min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.wp-row[data-s=done] .wp-title,.wp-row[data-s=not_needed] .wp-title{color:var(--muted)}
.wp-row[data-s=skipped] .wp-title{color:var(--muted);text-decoration:line-through;text-decoration-color:var(--border-strong)}
.wp-row[data-s=running] .wp-title,.wp-row[data-s=ready] .wp-title,.wp-row[data-s=failed] .wp-title{font-weight:600}
.wp-state{display:inline-flex;align-items:center;gap:6px;color:var(--muted);font-size:12px;white-space:nowrap}
.wp-row[data-s=running] .wp-state{color:var(--brand-primary)} .wp-row[data-s=ready] .wp-state{color:var(--brand-primary)} .wp-row[data-s=failed] .wp-state{color:var(--danger)}
.wp-round{padding:0 6px;border:1px solid var(--border);border-radius:999px;color:var(--muted);font-size:11px;line-height:16px}
.wp-chev{width:14px;height:14px;color:var(--subtle);transition:transform 200ms var(--ease)}
.wp-row[data-open] .wp-chev{transform:rotate(180deg)}
.wp-body{display:grid;gap:6px;padding:0 10px 10px 36px;font-size:12.5px}
.wp-desc{margin:0;color:color-mix(in srgb,var(--foreground) 78%,transparent)}
.wp-note{margin:0;padding-left:8px;border-left:2px solid var(--border-strong);color:var(--foreground)}
.wp-reason{margin:0;color:var(--muted)}
.wp-chips{display:flex;flex-wrap:wrap;gap:4px}
.wp-chips span{padding:0 8px;border:1px solid var(--border);border-radius:999px;color:var(--muted);font-size:11.5px;line-height:20px}
.wp-run{display:grid;grid-template-columns:8px minmax(0,1fr) auto 12px;align-items:center;gap:8px;padding:5px 8px;border:1px solid var(--border);border-radius:8px;background:var(--overlay);color:var(--foreground);font:inherit;text-align:start;cursor:pointer}
.wp-run:hover{border-color:var(--border-strong)}
.wp-run i{width:6px;height:6px;border-radius:50%;background:var(--subtle)} .wp-run i[data-s=running]{background:var(--brand-primary)} .wp-run i[data-s=completed]{background:var(--success)}
.wp-run span:nth-child(2){overflow:hidden;white-space:nowrap;text-overflow:ellipsis} .wp-run span:nth-child(3){color:var(--muted);font-size:12px}
.wp-run svg{width:12px;height:12px;color:var(--subtle)}
.wp-foot{display:flex;gap:8px;align-items:flex-start;margin:6px 4px 0;padding:8px 6px 2px;border-top:1px dashed var(--border);color:var(--muted);font-size:12px}
.wp-foot svg{flex:none;width:14px;height:14px;margin-top:2px}
.wp-hd:focus-visible,.wp-run:focus-visible,.wp-close:focus-visible{outline:2px solid var(--focus);outline-offset:-2px}
.wp-bar{position:fixed;z-index:91;display:inline-flex;align-items:center;gap:8px;height:28px;padding:0 10px 0 8px;border:1px solid transparent;border-radius:999px;
  background:color-mix(in srgb,var(--foreground) 6%,var(--background));color:var(--foreground);font:12px/1.45 var(--sans);max-width:460px}
.wp-bar[data-open]{border-color:var(--border-strong);background:var(--overlay)}
.wp-bar .wp-ring{flex:none;width:16px;height:16px;transform:rotate(-90deg)}
.wp-bar .wp-ring circle{fill:none;stroke-width:2.5}
.wp-bar .wp-ring .bg{stroke:color-mix(in srgb,var(--foreground) 14%,transparent)} .wp-bar .wp-ring .fg{stroke:var(--success);stroke-linecap:round}
.wp-bar b{font-weight:600;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;min-width:0}
.wp-bar .wp-pos{color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.wp-bar .wp-pos em{font-style:normal;color:var(--brand-primary)}
.wp-bar .wp-count{color:var(--muted);font-variant-numeric:tabular-nums}
.wp-bar .wp-chev{width:14px;height:14px}
`;
function groups(steps) { // consecutive done to-dos fold into one row
  const out = []; let run = [];
  const flush = () => { if (run.length >= 2) out.push({ group: run }); else run.forEach(s => out.push({ step: s })); run = []; };
  for (const s of steps) { if (s.state === 'done') run.push(s); else { flush(); out.push({ step: s }); } }
  flush(); return out;
}
function row(s, open) {
  const body = [
    s.description && `<p class="wp-desc">${esc(s.description)}</p>`,
    s.note && `<p class="wp-note">${esc(s.note)}</p>`,
    s.reason && `<p class="wp-reason">${esc(reasonText(s.reason))}</p>`,
    s.presets?.length && `<div class="wp-chips">${s.presets.map(p => `<span>${esc(p)}</span>`).join('')}</div>`,
    ...(s.runs ?? []).map((r, i) => `<button class="wp-run" type="button"><i data-s="${r.status}"></i><span>${esc(r.title || '子任务 ' + (i + 1))}</span><span>${R[r.status] ?? '状态未知'}</span>${svg('open')}</button>`),
  ].filter(Boolean).join('');
  const current = s.state === 'running' || s.state === 'failed';
  return `<li class="wp-row" data-s="${s.state}" ${open ? 'data-open' : ''} ${current ? 'data-current' : ''}>
    <button class="wp-hd" type="button" aria-expanded="${!!open}">${svg(s.state, 'wp-ic ' + s.state)}<span class="wp-title">${esc(s.title)}</span>
      <span class="wp-state">${s.iteration > 0 ? `<span class="wp-round">第 ${s.iteration + 1} 轮</span>` : ''}${L[s.state]}</span>${svg('chevron', 'wp-chev')}</button>
    ${open ? `<div class="wp-body">${body}</div>` : ''}</li>`;
}
function position(plan) {
  const running = plan.steps.filter(s => s.state === 'running'), ready = plan.steps.filter(s => s.state === 'ready');
  if (plan.status === 'completed') return '已完成';
  if (plan.status === 'blocked') return '目标暂不可达';
  if (plan.status === 'needs_input') return '等待输入';
  if (running.length === 1) return `<em>进行中</em> ${esc(running[0].title)}`;
  if (running.length) return `<em>${running.length} 项进行中</em>`;
  if (ready.length === 1) return `可开始 ${esc(ready[0].title)}`;
  if (ready.length) return `${ready.length} 项可开始`;
  return plan.needsPlanning ? '待安排' : '等待中';
}
window.__mockPanel = (plan, { anchor, open = {}, panel = true }) => {
  document.querySelectorAll('.wp-mock,.wp-bar,#wp-style').forEach(n => n.remove());
  const style = document.createElement('style'); style.id = 'wp-style'; style.textContent = css; document.head.append(style);
  const { done, total } = plan.progress, c = 2 * Math.PI * 6.5;
  const bar = document.createElement('div'); bar.className = 'wp-bar'; if (panel) bar.dataset.open = '';
  bar.innerHTML = `<svg class="wp-ring" viewBox="0 0 16 16"><circle class="bg" cx="8" cy="8" r="6.5"/><circle class="fg" cx="8" cy="8" r="6.5" stroke-dasharray="${c * done / Math.max(total, 1)} ${c}"/></svg>
    <b>${esc(plan.title)}</b><span class="wp-pos">${position(plan)}</span><span class="wp-count">${done}/${total}</span>${svg('chevron', 'wp-chev')}`;
  bar.style.left = anchor.x + 'px'; bar.style.top = anchor.y + 'px';
  document.body.append(bar);
  if (!panel) return;
  const sub = [plan.workflow && `参考：${esc(plan.workflow.title)}`, plan.parent && `为「${esc(plan.parent.title)}」的「${esc(plan.parent.step)}」补齐`, `已完成 ${done}/${total}`].filter(Boolean).join(' · ');
  const items = groups(plan.steps).map(g => {
    if (!g.group) return row(g.step, open.rows?.includes(g.step.title) || ['running', 'failed'].includes(g.step.state));
    const last = [...g.group].sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))[0];
    const head = `<li class="wp-row" data-s="done" ${open.group ? 'data-open' : ''}><button class="wp-hd" type="button" aria-expanded="${!!open.group}">${svg('done', 'wp-ic done')}<span class="wp-title">已完成 ${g.group.length} 项<span style="color:var(--subtle)"> · 最近：${esc(last.title)}</span></span><span class="wp-state"></span>${svg('chevron', 'wp-chev')}</button></li>`;
    return open.group ? head + g.group.map(s => row(s, false)).join('') : head;
  }).join('');
  const foot = plan.unarranged?.length ? `<div class="wp-foot"><span>预设流程还有 ${plan.unarranged.length} 步未安排：${plan.unarranged.map(esc).join('、')}</span></div>` : '';
  const el = document.createElement('div'); el.className = 'wp-mock'; el.setAttribute('role', 'dialog');
  el.innerHTML = `<header class="wp-head"><h3>${esc(plan.title)}</h3><button class="wp-close" type="button" aria-label="收起流程">${svg('x')}</button>
    <p class="wp-sub">${sub}</p><div class="wp-track">${plan.steps.map(s => `<i data-s="${s.state}"></i>`).join('')}</div></header>
    <ol class="wp-list">${items}${foot ? `<li>${foot}</li>` : ''}</ol>`;
  document.body.append(el);
  const w = el.getBoundingClientRect().width;
  el.style.left = Math.max(12, Math.min(anchor.x, innerWidth - w - 12)) + 'px';
  el.style.top = (anchor.y - 6 - el.getBoundingClientRect().height) + 'px';
};
})();

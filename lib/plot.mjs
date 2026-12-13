/**
 * 函数图像：把 plot 规格（表达式）采样成像素折线，再交给 GDI+ 画成 PNG。
 * 纯离线：不联网、不依赖第三方库；只支持安全表达式（x、数字、+ - * / ^、常见函数）。
 */
import { spawn } from 'node:child_process';
import { writeFileSync, existsSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const HERE = dirname(fileURLToPath(import.meta.url));

export const PLOT_BG = '#0E1117';
const PALETTE = ['#4F8CFF', '#F59E0B', '#22C55E', '#EC4899', '#A78BFA', '#22D3EE'];

export function safeEvalExpr(expr) {
  const s = String(expr || '').replace(/\^/g, '**').replace(/π/g, 'PI');
  if (!/^[0-9xX+\-*/().,\s*a-zA-Z_]+$/.test(s)) throw new Error('表达式里有不允许的字符');
  const names = s.match(/[a-zA-Z_]+/g) || [];
  const allow = new Set(['x', 'X', 'sin', 'cos', 'tan', 'atan', 'asin', 'acos', 'exp', 'log', 'sqrt', 'abs', 'pow', 'PI']);
  for (const n of names) if (!allow.has(n)) throw new Error('表达式里用了不支持的名称：' + n);
  // eslint-disable-next-line no-new-func
  const fn = new Function('x', 'X',
    'const {sin,cos,tan,atan,asin,acos,exp,log,sqrt,abs,pow,PI}=Math; return (' + s + ');');
  return (x) => fn(x, x);
}

export function niceTicks(min, max, want = 6) {
  const span = max - min;
  if (!(span > 0)) return [min];
  const raw = span / Math.max(2, want);
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag;
  const start = Math.ceil(min / step) * step;
  const out = [];
  for (let v = start; v <= max + step * 1e-9; v += step) out.push(Number(v.toFixed(10)));
  return out;
}

function fmtNum(v) {
  const a = Math.abs(v);
  if (a !== 0 && (a < 0.001 || a >= 10000)) return v.toExponential(1);
  return String(Number(v.toFixed(4)));
}

/** 把 plot 规格转成 plot.ps1 的绘制规格 */
export function buildPlotSpec(plot, title) {
  const p = plot || {};
  const W = 1000, H = 620;
  const M = { left: 84, right: 34, top: 64, bottom: 64 };
  const xmin = Number.isFinite(p.xmin) ? p.xmin : -5;
  const xmax = Number.isFinite(p.xmax) ? p.xmax : 5;
  const series = Array.isArray(p.series) ? p.series.slice(0, 6) : [];
  if (!series.length) throw new Error('plot.series 至少给一条曲线（expr）');
  let ys = [];
  const toPt = (p) => [Number(p && p[0]), Number(p && p[1])];
  const prepared = series.map((s, i) => {
    if (Array.isArray(s.points)) {
      const pts = s.points.map(toPt).filter((q) => Number.isFinite(q[0]) && Number.isFinite(q[1]));
      pts.forEach((q) => ys.push(q[1]));
      return { s, i, pts, fn: null };
    }
    if (Array.isArray(s.scatter)) {
      const pts = s.scatter.map(toPt).filter((q) => Number.isFinite(q[0]) && Number.isFinite(q[1]));
      pts.forEach((q) => ys.push(q[1]));
      return { s, i, pts: [], fn: null, dots: pts };
    }
    const fn = safeEvalExpr(s.expr);
    const N = 480;
    const pts = [];
    for (let k = 0; k <= N; k++) {
      const x = xmin + ((xmax - xmin) * k) / N;
      let y;
      try { y = fn(x); } catch { y = NaN; }
      if (typeof y === 'number' && Number.isFinite(y)) { pts.push([x, y]); ys.push(y); }
      else pts.push([x, NaN]);
    }
    return { s, i, pts, fn };
  });
  const ymin = Number.isFinite(p.ymin) ? p.ymin : Math.min(...ys);
  const ymax = Number.isFinite(p.ymax) ? p.ymax : Math.max(...ys);
  const pad = (ymax - ymin) * 0.08 || 1;
  const y0 = ymin - pad, y1 = ymax + pad;
  const X0 = M.left, X1 = W - M.right, Y0 = H - M.bottom, Y1 = M.top;
  const sx = (x) => X0 + ((x - xmin) / (xmax - xmin)) * (X1 - X0);
  const sy = (y) => Y0 - ((y - y0) / (y1 - y0)) * (Y0 - Y1);
  const outSeries = [];
  const markers = [];
  prepared.forEach(({ s, i, pts, fn, dots }) => {
    const color = s.color || PALETTE[i % PALETTE.length];
    const width = Number(s.width) > 0 ? Math.min(6, Number(s.width)) : 2.4;
    const cleaned = [];
    for (const [x, y] of pts) {
      if (!Number.isFinite(y)) { cleaned.push(null); continue; }
      const py = sy(y);
      cleaned.push(py < Y1 - 40 || py > Y0 + 40 ? null : [Number(sx(x).toFixed(2)), Number(py.toFixed(2))]);
    }
    const segs = [];
    let cur = [];
    for (const q of cleaned) {
      if (q === null) { if (cur.length > 1) segs.push(cur); cur = []; }
      else cur.push(q);
    }
    if (cur.length > 1) segs.push(cur);
    if (segs.length) outSeries.push({ segs, color, width, dashed: !!s.dashed, label: s.label || '' });
    for (const d of (dots || [])) {
      markers.push({ x: Number(sx(d[0]).toFixed(2)), y: Number(sy(d[1]).toFixed(2)), color, radius: 5, label: '' });
    }
    const mk = [];
    for (const m of (Array.isArray(s.markers) ? s.markers.slice(0, 8) : [])) {
      const x = Number(m.x);
      if (!Number.isFinite(x)) continue;
      let y = Number(m.y);
      if (!Number.isFinite(y) && fn) { try { y = fn(x); } catch { y = NaN; } }
      if (!Number.isFinite(y)) continue;
      mk.push({ x: Number(sx(x).toFixed(2)), y: Number(sy(y).toFixed(2)), color: m.color || color, radius: m.radius || 5, label: m.label || '' });
    }
    markers.push(...mk);
  });
  const xt = niceTicks(xmin, xmax, 6).map((v) => ({ px: Number(sx(v).toFixed(2)), label: fmtNum(v) }));
  const yt = niceTicks(y0, y1, 6).map((v) => ({ py: Number(sy(v).toFixed(2)), label: fmtNum(v) }));
  return {
    width: W, height: H, bg: PLOT_BG, axes: M,
    x: { ticks: xt }, y: { ticks: yt },
    series: outSeries.flatMap((os) => os.segs.map((seg) => ({
      points: seg, color: os.color, width: os.width, dashed: os.dashed, label: os.label,
    }))),
    markers,
    title: title || p.title || '',
    xlabel: p.xlabel || '',
    ylabel: p.ylabel || '',
    footer: p.footer || '',
  };
}

export function renderPlotPng(spec, outFile) {
  return new Promise((resolve) => {
    const tmp = join(tmpdir(), 'bupt-math-plot-' + process.pid + '-' + Date.now() + '.json');
    writeFileSync(tmp, JSON.stringify(spec), 'utf8');
    const script = join(HERE, 'plot.ps1');
    const child = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', script, '-SpecFile', tmp, '-Out', outFile,
    ], { windowsHide: true, stdio: 'ignore' });
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } resolve({ ok: false, error: '绘图超时' }); }, 20000);
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: String((e && e.message) || e) }); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
      resolve({ ok: code === 0 && existsSync(outFile), error: code === 0 ? '' : '绘图进程退出码 ' + code });
    });
  });
}

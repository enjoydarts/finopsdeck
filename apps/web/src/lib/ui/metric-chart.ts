import {
  BarController, BarElement, Chart, LinearScale, LineController, LineElement, PointElement, Tooltip,
} from 'chart.js';
import type { Locale } from '$lib/i18n';

Chart.register(BarController, BarElement, LinearScale, LineController, LineElement, PointElement, Tooltip);

export interface MetricChartOptions {
  locale: Locale;
  timeZone: string;
  label: string;
  mode: 'line' | 'bar' | 'point';
  grain: 'hourly' | 'daily' | 'monthly' | 'instant' | 'unknown';
  samples: readonly { at: string; calendarDate: boolean; value: string }[];
  formatValue: (value: string) => string;
  formatAxisValue?: (value: number) => string;
}

type Reading = { x: number; y: number | null; value?: string; calendarDate?: boolean };

const hour = 3_600_000;

// A local calendar day may contain 25 hours when daylight saving time ends.
const maxInterval = { hourly: hour, daily: 25 * hour, monthly: 31 * 24 * hour + hour };

function monthIndex(at: number) {
  const date = new Date(at);
  return date.getUTCFullYear() * 12 + date.getUTCMonth();
}

export function renderMetricChart(canvas: HTMLCanvasElement, options: MetricChartOptions) {
  if (!canvas.getContext('2d')) return;
  const { locale, timeZone, samples, mode, grain, label, formatValue, formatAxisValue } = options;
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' });
  const datetime = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone });
  const tickOptions: Intl.DateTimeFormatOptions = grain === 'monthly' ? { month: 'short', year: 'numeric' }
    : { month: 'short', day: 'numeric' };
  const calendarTick = new Intl.DateTimeFormat(locale, { ...tickOptions, timeZone: 'UTC' });
  const instantTick = new Intl.DateTimeFormat(locale, {
    ...tickOptions, timeZone, ...(grain === 'hourly' || grain === 'instant' || grain === 'unknown'
      ? { hour: 'numeric', minute: '2-digit' } as const : {}),
  });
  const maxGap = grain === 'hourly' || grain === 'daily' || grain === 'monthly' ? maxInterval[grain] : Infinity;
  const data: Reading[] = [];
  const ticks = new Map<number, string>();
  for (const sample of samples) {
    const x = Date.parse(sample.at);
    const y = Number(sample.value);
    if (!sample.value.trim() || !Number.isFinite(x) || !Number.isFinite(y)) continue;
    const last = data.at(-1);
    if (mode === 'line' && last && (x - last.x > maxGap ||
      (grain === 'monthly' && sample.calendarDate && monthIndex(x) - monthIndex(last.x) > 1))) {
      data.push({ x: (last.x + x) / 2, y: null });
    }
    data.push({ x, y, value: sample.value, calendarDate: sample.calendarDate });
    ticks.set(x, (sample.calendarDate ? calendarTick : instantTick).format(x));
  }
  if (!data.length) return;

  function paint() {
    const style = getComputedStyle(canvas);
    const text = getComputedStyle(canvas.parentElement!).color;
    return new Chart<'bar' | 'line', Reading[]>(canvas, {
      type: mode === 'bar' ? 'bar' : 'line',
      data: { datasets: [{
        label, data, borderColor: style.color, backgroundColor: style.color, borderWidth: 2,
        showLine: mode === 'line', pointRadius: 3, pointHitRadius: 8, maxBarThickness: 32,
      }] },
      plugins: mode === 'bar' ? [{
        id: 'zero-reading',
        afterDatasetsDraw(chart) {
          // A zero-height bar still needs a visible mark at the baseline.
          const { ctx } = chart;
          ctx.save();
          ctx.strokeStyle = style.color;
          ctx.lineWidth = 2;
          ctx.beginPath();
          chart.getDatasetMeta(0).data.forEach((bar, index) => {
            if (data[index]?.y !== 0 || !(bar instanceof BarElement)) return;
            const halfWidth = Math.max(1, bar.getProps(['width'], true).width / 2);
            ctx.moveTo(bar.x - halfWidth, bar.y);
            ctx.lineTo(bar.x + halfWidth, bar.y);
          });
          ctx.stroke();
          ctx.restore();
        },
      }] : [],
      options: {
        responsive: true, maintainAspectRatio: false, animation: false, parsing: false, locale,
        interaction: { mode: 'nearest', intersect: false, axis: 'x' },
        scales: {
          x: {
            type: 'linear', bounds: 'data', offset: mode === 'bar', grid: { display: false }, border: { color: style.borderTopColor },
            afterBuildTicks(axis) { axis.ticks = [...ticks.keys()].map((value) => ({ value })); },
            ticks: { color: text, maxRotation: 0, autoSkip: true, maxTicksLimit: 5,
              callback: (value) => ticks.get(Number(value)) },
          },
          y: { type: 'linear', beginAtZero: true, grid: { color: style.borderTopColor }, border: { display: false },
            ticks: { color: text, maxTicksLimit: 4,
              ...(formatAxisValue && { callback: (value: number | string) => formatAxisValue(Number(value)) }) } },
        },
        plugins: { tooltip: { displayColors: false, callbacks: {
          title(items) {
            const reading = items[0]?.raw as Reading | undefined;
            return reading ? (reading.calendarDate ? date : datetime).format(reading.x) : '';
          },
          label(item) { return formatValue((item.raw as Reading).value!); },
        } } },
      },
    });
  }

  canvas.dataset.chartRendered = 'pending';
  let chart = paint();
  canvas.dataset.chartRendered = 'true';
  function repaint() { chart.destroy(); chart = paint(); }

  const systemTheme = matchMedia('(prefers-color-scheme: dark)');
  systemTheme.addEventListener('change', repaint);
  const observer = new MutationObserver(repaint);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  return () => {
    systemTheme.removeEventListener('change', repaint);
    observer.disconnect();
    chart.destroy();
    delete canvas.dataset.chartRendered;
  };
}

'use strict';

const charts = {};

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function renderChart(id, config) {
  if (charts[id]) {
    charts[id].destroy();
  }
  const ctx = document.getElementById(id);
  if (!ctx) return;
  charts[id] = new Chart(ctx, config);
}

function setText(id, val) {
  const el = document.getElementById(id);
  if (el) el.textContent = val;
}

async function loadStats() {
  const btn = document.getElementById('refreshBtn');
  const errBox = document.getElementById('errBox');
  errBox.classList.remove('on');
  btn.disabled = true;

  try {
    const resp = await fetch('/api/dashboard-stats', { cache: 'no-store' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();

    const pri = cssVar('--pri') || '#1f6feb';
    const ok = cssVar('--ok') || '#12805c';
    const warn = cssVar('--warn') || '#b25e09';
    const bad = cssVar('--bad') || '#c0362c';
    const mute = cssVar('--mute') || '#667085';
    const ink = cssVar('--ink') || '#17202a';
    const line = cssVar('--line') || '#e3e8ef';

    Chart.defaults.color = mute;
    Chart.defaults.borderColor = line;
    Chart.defaults.font.family = '"Segoe UI", Tahoma, system-ui, sans-serif';

    setText('kpiTotal', data.totalJobs.toLocaleString('en-US'));
    setText('kpiActive', data.activeJobs.toLocaleString('en-US'));
    setText('kpiToday', data.todayPulled.toLocaleString('en-US'));
    setText('kpiApplied', data.appliedJobs.toLocaleString('en-US'));
    setText('kpiSaved', data.savedJobs.toLocaleString('en-US'));
    setText('kpiHidden', data.hiddenJobs.toLocaleString('en-US'));

    const lastPullTxt = data.lastPull
      ? `آخر سحب: ${new Date(data.lastPull).toLocaleString('ar-EG')} • إجمالي السحبات: ${data.totalPulls}`
      : 'لم يتم السحب بعد';
    setText('lastUpdated', `${lastPullTxt} • آخر تحديث للوحة: ${new Date().toLocaleTimeString('ar-EG')}`);

    // 1. Daily pulls
    const days = Object.keys(data.pullsByDay || {});
    renderChart('dailyChart', {
      type: 'bar',
      data: {
        labels: days,
        datasets: [{
          label: 'وظائف جديدة',
          data: days.map((d) => data.pullsByDay[d]),
          backgroundColor: pri,
          borderRadius: 6,
        }],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: { y: { beginAtZero: true, ticks: { precision: 0 } } },
      },
    });

    // 2. Job status doughnut
    const untouched = Math.max(0, data.totalJobs - data.appliedJobs - data.savedJobs - data.hiddenJobs);
    renderChart('statusChart', {
      type: 'doughnut',
      data: {
        labels: ['جديد / متاح', 'تم التقديم', 'محفوظ', 'مخفي'],
        datasets: [{
          data: [untouched, data.appliedJobs, data.savedJobs, data.hiddenJobs],
          backgroundColor: [pri, ok, warn, bad],
          borderWidth: 0,
        }],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        cutout: '62%',
        plugins: { legend: { position: 'bottom', labels: { color: ink } } },
      },
    });

    // 3. Work mode doughnut
    const wm = data.jobsByWorkMode || {};
    renderChart('workModeChart', {
      type: 'doughnut',
      data: {
        labels: ['عن بُعد (Remote)', 'هجين (Hybrid)', 'من المقر (Onsite)', 'غير محدد'],
        datasets: [{
          data: [wm.remote || 0, wm.hybrid || 0, wm.onsite || 0, wm.unknown || 0],
          backgroundColor: [ok, warn, pri, mute],
          borderWidth: 0,
        }],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        cutout: '62%',
        plugins: { legend: { position: 'bottom', labels: { color: ink } } },
      },
    });

    // 4. Countries horizontal bar
    const countries = Object.keys(data.jobsByCountry || {});
    renderChart('countriesChart', {
      type: 'bar',
      data: {
        labels: countries,
        datasets: [{
          label: 'عدد الوظائف',
          data: countries.map((c) => data.jobsByCountry[c]),
          backgroundColor: pri,
          borderRadius: 5,
        }],
      },
      options: {
        indexAxis: 'y',
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: { x: { beginAtZero: true, ticks: { precision: 0 } } },
      },
    });

    // 5. Sources horizontal bar
    const sources = Object.keys(data.jobsBySource || {});
    renderChart('sourcesChart', {
      type: 'bar',
      data: {
        labels: sources,
        datasets: [{
          label: 'عدد الوظائف',
          data: sources.map((s) => data.jobsBySource[s]),
          backgroundColor: ok,
          borderRadius: 5,
        }],
      },
      options: {
        indexAxis: 'y',
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: { x: { beginAtZero: true, ticks: { precision: 0 } } },
      },
    });

    // 6. Quota usage (%) stacked horizontal bar
    const qEntries = Object.entries(data.quota || {});
    renderChart('quotaChart', {
      type: 'bar',
      data: {
        labels: qEntries.map(([name]) => name),
        datasets: [
          {
            label: 'مستخدم (%)',
            data: qEntries.map(([, q]) => q.limit ? Math.round((q.used / q.limit) * 100) : 0),
            backgroundColor: bad,
          },
          {
            label: 'متبقي (%)',
            data: qEntries.map(([, q]) => q.limit ? Math.round((q.remaining / q.limit) * 100) : 0),
            backgroundColor: ok,
          },
        ],
      },
      options: {
        indexAxis: 'y',
        responsive: true,
        maintainAspectRatio: false,
        scales: {
          x: { stacked: true, min: 0, max: 100, ticks: { callback: (v) => v + '%' } },
          y: { stacked: true },
        },
        plugins: {
          tooltip: {
            callbacks: {
              label: (ctx) => {
                const [, q] = qEntries[ctx.dataIndex];
                const raw = ctx.datasetIndex === 0 ? q.used : q.remaining;
                return `${ctx.dataset.label}: ${ctx.parsed.x}% (${raw.toLocaleString('en-US')} / ${q.limit.toLocaleString('en-US')})`;
              },
            },
          },
        },
      },
    });
  } catch (e) {
    errBox.textContent = 'تعذر تحميل إحصائيات لوحة المتابعة: ' + e.message;
    errBox.classList.add('on');
  } finally {
    btn.disabled = false;
  }
}

document.getElementById('refreshBtn').addEventListener('click', loadStats);
loadStats();

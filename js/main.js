/* ============================================================
   main.js —— 租房数据分析看板交互脚本
   用途：
     1. 加载 backend/analyze.py 生成的数据：
        - window.ANALYSIS（data/data.js，预计算聚合，用于初始渲染）
        - window.RECORDS （data/records.js，4.6 万条明细，用于动态查询筛选）
     2. 填充顶部 6 个总览指标卡片；
     3. 初始化并渲染 13 个 ECharts 图表（白色简洁主题）；
     4. 房源查询：按 城区/户型/朝向/居室/租金区间/面积区间/距地铁/负担分组
        多条件筛选，筛选后所有指标卡片、图表、统计与明细表格实时联动刷新；
     5. 明细表格分页展示匹配房源；
     6. 窗口缩放时自动重绘图表。
   依赖：echarts.min.js（本地）、data/data.js、data/records.js
   ============================================================ */
(function () {
  'use strict';

  var RECORDS = window.RECORDS || [];
  var FULL = window.ANALYSIS || null;

  // ---------- 通用浅色主题配置 ----------
  var COLORS = ['#5470c6', '#91cc75', '#fac858', '#ee6666', '#73c0de',
                '#3ba272', '#fc8452', '#9a60b4', '#ea7ccc', '#2563eb'];
  var axisCommon = {
    axisLine: { lineStyle: { color: '#d1d5db' } },
    axisLabel: { color: '#4b5563', fontSize: 11 },
    splitLine: { lineStyle: { color: '#f0f1f4' } }
  };
  var textStyle = { color: '#1f2937' };
  var tooltipStyle = {
    backgroundColor: '#ffffff',
    borderColor: '#e5e7eb',
    borderWidth: 1,
    textStyle: { color: '#1f2937' }
  };

  var chartMap = {};
  function getChart(id) {
    if (!chartMap[id]) {
      var el = document.getElementById(id);
      if (!el) return null;
      chartMap[id] = echarts.init(el);
    }
    return chartMap[id];
  }

  // ---------- 分箱规则（与 analyze.py 保持一致） ----------
  function bin_rent(x) {
    if (x < 1000) return '≤1000';
    if (x < 2000) return '1000-2000';
    if (x < 3000) return '2000-3000';
    if (x < 4000) return '3000-4000';
    if (x < 5000) return '4000-5000';
    if (x < 6000) return '5000-6000';
    if (x < 8000) return '6000-8000';
    if (x < 10000) return '8000-10000';
    return '>10000';
  }
  var RENT_ORDER = ['≤1000', '1000-2000', '2000-3000', '3000-4000', '4000-5000',
    '5000-6000', '6000-8000', '8000-10000', '>10000'];

  function bin_area(x) {
    if (x < 30) return '≤30';
    if (x < 50) return '30-50';
    if (x < 70) return '50-70';
    if (x < 90) return '70-90';
    if (x < 120) return '90-120';
    if (x < 150) return '120-150';
    return '>150';
  }
  var AREA_ORDER = ['≤30', '30-50', '50-70', '70-90', '90-120', '120-150', '>150'];

  function bin_subway(x) {
    if (x == null || isNaN(x)) return '未知';
    if (x <= 500) return '≤500米';
    if (x <= 1000) return '500-1000米';
    if (x <= 1500) return '1000-1500米';
    if (x <= 2000) return '1500-2000米';
    if (x <= 3000) return '2000-3000米';
    return '>3000米';
  }
  var SUBWAY_ORDER = ['≤500米', '500-1000米', '1000-1500米', '1500-2000米',
    '2000-3000米', '>3000米', '未知'];
  var GROUP_ORDER = ['可负担(Group I)', 'Group II', 'Group III', 'Group IV', 'Group V', '其他'];

  function mean(a) { var s = 0; for (var i = 0; i < a.length; i++) s += a[i]; return a.length ? s / a.length : 0; }
  function groupBy(arr, keyFn) {
    var m = {};
    for (var i = 0; i < arr.length; i++) {
      var k = keyFn(arr[i]);
      if (k == null || k === '') continue;
      (m[k] = m[k] || []).push(arr[i]);
    }
    return m;
  }

  // 确定性抽样（种子随机，保证散点图可复现）
  function mulberry32(a) {
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      var t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }
  function sampleScatter(records, count) {
    var arr = records.slice();
    var rng = mulberry32(42);
    var n = Math.min(count, arr.length);
    for (var i = 0; i < n; i++) {
      var j = i + Math.floor(rng() * (arr.length - i));
      var t = arr[i]; arr[i] = arr[j]; arr[j] = t;
    }
    return arr.slice(0, n).map(function (r) {
      return { area: +r.area.toFixed(1), rent: r.rent, district: r.district };
    });
  }

  // ---------- 在 JS 端由明细记录重算聚合（用于筛选后联动） ----------
  function emptyAnalysis() {
    return {
      overview: { total: 0, avg_rent: 0, median_rent: 0, avg_area: 0, avg_unit_price: 0, districts: 0, communities: 0 },
      rent_distribution: RENT_ORDER.map(function (k) { return { range: k, count: 0 }; }),
      district: [], layout: [], orientation: [], area_distribution: AREA_ORDER.map(function (k) { return { range: k, count: 0 }; }),
      area_rent_scatter: [], subway: [], top_business: [], top_communities: [],
      unit_price_rank: [], rooms: [], rent_group: []
    };
  }

  function computeAnalysis(records) {
    var n = records.length;
    if (n === 0) return emptyAnalysis();
    var res = {};

    // 总览
    var sumRent = 0, sumArea = 0, sumUnit = 0, minRent = Infinity, maxRent = 0;
    var distSet = {}, commSet = {}, rents = [];
    for (var i = 0; i < n; i++) {
      var r = records[i];
      sumRent += r.rent; sumArea += r.area; sumUnit += r.unit;
      if (r.rent < minRent) minRent = r.rent;
      if (r.rent > maxRent) maxRent = r.rent;
      distSet[r.district] = 1; commSet[r.community] = 1;
      rents.push(r.rent);
    }
    rents.sort(function (a, b) { return a - b; });
    var median = n % 2 ? rents[(n - 1) / 2] : (rents[n / 2 - 1] + rents[n / 2]) / 2;
    res.overview = {
      total: n, avg_rent: Math.round(sumRent / n), median_rent: Math.round(median),
      avg_area: +(sumArea / n).toFixed(1), avg_unit_price: +(sumUnit / n).toFixed(2),
      districts: Object.keys(distSet).length, communities: Object.keys(commSet).length
    };

    // 租金分布
    var rc = {};
    records.forEach(function (r) { var b = bin_rent(r.rent); rc[b] = (rc[b] || 0) + 1; });
    res.rent_distribution = RENT_ORDER.map(function (k) { return { range: k, count: rc[k] || 0 }; });

    // 区域
    var gd = groupBy(records, function (r) { return r.district; });
    res.district = Object.keys(gd).map(function (k) {
      var list = gd[k];
      return {
        name: k, count: list.length,
        avg_rent: Math.round(mean(list.map(function (x) { return x.rent; }))),
        avg_unit_price: +mean(list.map(function (x) { return x.unit; })).toFixed(2),
        avg_area: +mean(list.map(function (x) { return x.area; })).toFixed(1)
      };
    }).sort(function (a, b) { return b.count - a.count; });

    // 户型 TOP10
    var gl = groupBy(records, function (r) { return r.layout; });
    res.layout = Object.keys(gl).map(function (k) {
      return { name: k, count: gl[k].length, avg_rent: Math.round(mean(gl[k].map(function (x) { return x.rent; }))) };
    }).sort(function (a, b) { return b.count - a.count; }).slice(0, 10);

    // 朝向
    var go = groupBy(records, function (r) { return r.orientation; });
    var orientOrder = ['东', '南', '西', '北', '其他'].filter(function (x) { return go[x]; });
    res.orientation = orientOrder.map(function (k) {
      return { name: k, count: go[k].length, avg_rent: Math.round(mean(go[k].map(function (x) { return x.rent; }))) };
    });

    // 面积分布
    var ac = {};
    records.forEach(function (r) { var b = bin_area(r.area); ac[b] = (ac[b] || 0) + 1; });
    res.area_distribution = AREA_ORDER.map(function (k) { return { range: k, count: ac[k] || 0 }; });

    // 散点（抽样 1500）
    res.area_rent_scatter = sampleScatter(records, 1500);

    // 地铁距离
    var gs = groupBy(records, function (r) { return bin_subway(r.subway); });
    res.subway = SUBWAY_ORDER.filter(function (x) { return gs[x]; }).map(function (k) {
      return { name: k, count: gs[k].length, avg_rent: Math.round(mean(gs[k].map(function (x) { return x.rent; }))) };
    });

    // 热门商圈 TOP15
    var gb = groupBy(records, function (r) { return r.biz; });
    res.top_business = Object.keys(gb).map(function (k) {
      return { name: k, count: gb[k].length, avg_rent: Math.round(mean(gb[k].map(function (x) { return x.rent; }))) };
    }).sort(function (a, b) { return b.count - a.count; }).slice(0, 15);

    // 小区 TOP15
    var gc = groupBy(records, function (r) { return r.community; });
    res.top_communities = Object.keys(gc).map(function (k) {
      return { name: k, count: gc[k].length, avg_rent: Math.round(mean(gc[k].map(function (x) { return x.rent; }))) };
    }).sort(function (a, b) { return b.count - a.count; }).slice(0, 15);

    // 城区单价排行
    res.unit_price_rank = Object.keys(gd).map(function (k) {
      return { name: k, unit_price: +mean(gd[k].map(function (x) { return x.unit; })).toFixed(2) };
    }).sort(function (a, b) { return b.unit_price - a.unit_price; });

    // 居室
    var gr = groupBy(records.filter(function (r) { return r.rooms >= 1 && r.rooms <= 6; }), function (r) { return r.rooms; });
    res.rooms = Object.keys(gr).map(Number).sort(function (a, b) { return a - b; }).map(function (k) {
      return { name: k + '室', count: gr[k].length, avg_rent: Math.round(mean(gr[k].map(function (x) { return x.rent; }))) };
    });

    // 租金负担分组
    var gg = groupBy(records, function (r) { return r.group; });
    res.rent_group = GROUP_ORDER.filter(function (x) { return gg[x]; }).map(function (k) {
      return { name: k, count: gg[k].length, avg_rent: Math.round(mean(gg[k].map(function (x) { return x.rent; }))) };
    });

    return res;
  }

  // ---------- 格式化 ----------
  function fmt(v) {
    if (v === undefined || v === null || isNaN(v)) return '—';
    if (typeof v === 'number') return v.toLocaleString('zh-CN');
    return v;
  }

  // ---------- 1. 总览指标卡片 ----------
  function fillOverview(d) {
    var o = d.overview || {};
    document.getElementById('kpi-total').textContent = fmt(o.total);
    document.getElementById('kpi-avg-rent').textContent = fmt(o.avg_rent);
    document.getElementById('kpi-avg-area').textContent = fmt(o.avg_area);
    document.getElementById('kpi-unit-price').textContent = fmt(o.avg_unit_price);
    document.getElementById('kpi-districts').textContent = fmt(o.districts);
    document.getElementById('kpi-communities').textContent = fmt(o.communities);
    var badge = document.getElementById('dataBadge');
    badge.textContent = '已加载 ' + fmt(o.total) + ' 条真实数据';
  }

  // ---------- 图表渲染（浅色主题） ----------
  function renderAll(d) {
    renderRentDist(d); renderRentByLayout(d);
    renderDistrictCount(d); renderDistrictPrice(d); renderUnitRank(d);
    renderLayoutPie(d); renderOrientation(d); renderRooms(d); renderSubway(d);
    renderScatter(d); renderAreaDist(d); renderRentGroup(d);
    renderBusiness(d); renderCommunities(d);
  }

  function opt(title) {
    return { textStyle: { color: '#1f2937', fontSize: 13 }, left: 'center' };
  }

  function renderRentDist(d) {
    var c = getChart('chart-rent-dist'); if (!c) return;
    var data = d.rent_distribution || [];
    c.setOption({
      title: opt('租金区间房源分布'),
      tooltip: Object.assign({ trigger: 'axis' }, tooltipStyle),
      grid: { left: 50, right: 20, top: 50, bottom: 40 },
      xAxis: Object.assign({ type: 'category', data: data.map(function (x) { return x.range; }), axisLabel: { rotate: 30 } }, axisCommon),
      yAxis: Object.assign({ type: 'value', name: '房源数(套)' }, axisCommon),
      series: [{
        type: 'bar', data: data.map(function (x) { return x.count; }),
        itemStyle: { color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [{ offset: 0, color: '#3b82f6' }, { offset: 1, color: '#93c5fd' }]) },
        label: { show: true, position: 'top', color: '#6b7280', fontSize: 10 }
      }]
    }, true);
  }

  function renderRentByLayout(d) {
    var c = getChart('chart-rent-layout'); if (!c) return;
    var data = (d.layout || []).slice().sort(function (a, b) { return b.avg_rent - a.avg_rent; });
    c.setOption({
      title: opt('各户型平均租金'),
      tooltip: Object.assign({ trigger: 'axis' }, tooltipStyle),
      grid: { left: 80, right: 30, top: 50, bottom: 30 },
      xAxis: Object.assign({ type: 'value', name: '元/月' }, axisCommon),
      yAxis: Object.assign({ type: 'category', data: data.map(function (x) { return x.name; }).reverse() }, axisCommon),
      series: [{
        type: 'bar', data: data.map(function (x) { return x.avg_rent; }).reverse(),
        itemStyle: { color: '#10b981' },
        label: { show: true, position: 'right', color: '#6b7280', fontSize: 10 }
      }]
    }, true);
  }

  function renderDistrictCount(d) {
    var c = getChart('chart-district-count'); if (!c) return;
    var data = d.district || [];
    c.setOption({
      title: opt('各城区房源数量'),
      tooltip: Object.assign({ trigger: 'axis' }, tooltipStyle),
      grid: { left: 50, right: 20, top: 50, bottom: 50 },
      xAxis: Object.assign({ type: 'category', data: data.map(function (x) { return x.name; }), axisLabel: { rotate: 35 } }, axisCommon),
      yAxis: Object.assign({ type: 'value', name: '套' }, axisCommon),
      series: [{ type: 'bar', data: data.map(function (x) { return x.count; }), itemStyle: { color: '#5470c6' }, label: { show: true, position: 'top', color: '#6b7280', fontSize: 10 } }]
    }, true);
  }

  function renderDistrictPrice(d) {
    var c = getChart('chart-district-price'); if (!c) return;
    var data = (d.district || []).slice().sort(function (a, b) { return b.avg_rent - a.avg_rent; });
    c.setOption({
      title: opt('各城区平均租金'),
      tooltip: Object.assign({ trigger: 'axis' }, tooltipStyle),
      grid: { left: 50, right: 20, top: 50, bottom: 50 },
      xAxis: Object.assign({ type: 'category', data: data.map(function (x) { return x.name; }), axisLabel: { rotate: 35 } }, axisCommon),
      yAxis: Object.assign({ type: 'value', name: '元/月' }, axisCommon),
      series: [{ type: 'bar', data: data.map(function (x) { return x.avg_rent; }), itemStyle: { color: '#ef4444' }, label: { show: true, position: 'top', color: '#6b7280', fontSize: 10 } }]
    }, true);
  }

  function renderUnitRank(d) {
    var c = getChart('chart-unit-rank'); if (!c) return;
    var data = (d.unit_price_rank || []).slice().reverse();
    c.setOption({
      title: opt('各城区租金单价排行（元/㎡/月）'),
      tooltip: Object.assign({ trigger: 'axis' }, tooltipStyle),
      grid: { left: 70, right: 50, top: 50, bottom: 30 },
      xAxis: Object.assign({ type: 'value' }, axisCommon),
      yAxis: Object.assign({ type: 'category', data: data.map(function (x) { return x.name; }) }, axisCommon),
      series: [{
        type: 'bar', data: data.map(function (x) { return x.unit_price; }),
        itemStyle: { color: new echarts.graphic.LinearGradient(0, 0, 1, 0, [{ offset: 0, color: '#73c0de' }, { offset: 1, color: '#2563eb' }]) },
        label: { show: true, position: 'right', color: '#6b7280', fontSize: 10 }
      }]
    }, true);
  }

  function renderLayoutPie(d) {
    var c = getChart('chart-layout-pie'); if (!c) return;
    var data = d.layout || [];
    c.setOption({
      title: opt('户型房源占比'),
      tooltip: Object.assign({ trigger: 'item', formatter: '{b}: {c}套 ({d}%)' }, tooltipStyle),
      legend: { type: 'scroll', orient: 'vertical', right: 10, top: 'middle', textStyle: { color: '#4b5563', fontSize: 11 } },
      series: [{
        type: 'pie', radius: ['38%', '65%'], center: ['38%', '55%'],
        data: data.map(function (x, i) { return { name: x.name, value: x.count, itemStyle: { color: COLORS[i % COLORS.length] } }; }),
        label: { color: '#374151', fontSize: 10 }
      }]
    }, true);
  }

  function renderOrientation(d) {
    var c = getChart('chart-orientation'); if (!c) return;
    var data = d.orientation || [];
    c.setOption({
      title: opt('朝向房源数与平均租金'),
      tooltip: Object.assign({ trigger: 'axis' }, tooltipStyle),
      legend: { data: ['房源数', '平均租金'], top: 28, textStyle: { color: '#4b5563' } },
      grid: { left: 55, right: 55, top: 65, bottom: 40 },
      xAxis: Object.assign({ type: 'category', data: data.map(function (x) { return x.name; }) }, axisCommon),
      yAxis: [
        Object.assign({ type: 'value', name: '套', position: 'left' }, axisCommon),
        Object.assign({ type: 'value', name: '元/月', position: 'right' }, axisCommon)
      ],
      series: [
        { name: '房源数', type: 'bar', data: data.map(function (x) { return x.count; }), itemStyle: { color: '#10b981' } },
        { name: '平均租金', type: 'line', yAxisIndex: 1, data: data.map(function (x) { return x.avg_rent; }), itemStyle: { color: '#f59e0b' }, smooth: true }
      ]
    }, true);
  }

  function renderRooms(d) {
    var c = getChart('chart-rooms'); if (!c) return;
    var data = d.rooms || [];
    c.setOption({
      title: opt('居室数量分布与租金'),
      tooltip: Object.assign({ trigger: 'axis' }, tooltipStyle),
      legend: { data: ['房源数', '平均租金'], top: 28, textStyle: { color: '#4b5563' } },
      grid: { left: 55, right: 55, top: 65, bottom: 40 },
      xAxis: Object.assign({ type: 'category', data: data.map(function (x) { return x.name; }) }, axisCommon),
      yAxis: [
        Object.assign({ type: 'value', name: '套', position: 'left' }, axisCommon),
        Object.assign({ type: 'value', name: '元/月', position: 'right' }, axisCommon)
      ],
      series: [
        { name: '房源数', type: 'bar', data: data.map(function (x) { return x.count; }), itemStyle: { color: '#5470c6' } },
        { name: '平均租金', type: 'line', yAxisIndex: 1, data: data.map(function (x) { return x.avg_rent; }), itemStyle: { color: '#ef4444' }, smooth: true }
      ]
    }, true);
  }

  function renderSubway(d) {
    var c = getChart('chart-subway'); if (!c) return;
    var data = d.subway || [];
    c.setOption({
      title: opt('地铁距离房源与租金'),
      tooltip: Object.assign({ trigger: 'axis' }, tooltipStyle),
      legend: { data: ['房源数', '平均租金'], top: 28, textStyle: { color: '#4b5563' } },
      grid: { left: 55, right: 55, top: 65, bottom: 50 },
      xAxis: Object.assign({ type: 'category', data: data.map(function (x) { return x.name; }), axisLabel: { rotate: 25 } }, axisCommon),
      yAxis: [
        Object.assign({ type: 'value', name: '套', position: 'left' }, axisCommon),
        Object.assign({ type: 'value', name: '元/月', position: 'right' }, axisCommon)
      ],
      series: [
        { name: '房源数', type: 'bar', data: data.map(function (x) { return x.count; }), itemStyle: { color: '#06b6d4' } },
        { name: '平均租金', type: 'line', yAxisIndex: 1, data: data.map(function (x) { return x.avg_rent; }), itemStyle: { color: '#f59e0b' }, smooth: true }
      ]
    }, true);
  }

  function renderScatter(d) {
    var c = getChart('chart-scatter'); if (!c) return;
    var raw = d.area_rent_scatter || [];
    var districts = [], groups = {};
    raw.forEach(function (p) {
      if (!groups[p.district]) { groups[p.district] = []; districts.push(p.district); }
      groups[p.district].push([p.area, p.rent]);
    });
    var series = districts.map(function (name, i) {
      return { name: name, type: 'scatter', data: groups[name], symbolSize: 6, itemStyle: { color: COLORS[i % COLORS.length], opacity: 0.7 } };
    });
    c.setOption({
      title: opt('面积 - 租金散点分布（按城区着色）'),
      tooltip: Object.assign({ trigger: 'item', formatter: function (p) { return p.seriesName + '<br/>面积: ' + p.value[0] + '㎡<br/>租金: ' + p.value[1] + '元/月'; } }, tooltipStyle),
      legend: { type: 'scroll', top: 28, textStyle: { color: '#4b5563', fontSize: 10 } },
      grid: { left: 60, right: 30, top: 70, bottom: 50 },
      xAxis: Object.assign({ type: 'value', name: '面积(㎡)', scale: true }, axisCommon),
      yAxis: Object.assign({ type: 'value', name: '租金(元/月)', scale: true }, axisCommon),
      series: series
    }, true);
  }

  function renderAreaDist(d) {
    var c = getChart('chart-area-dist'); if (!c) return;
    var data = d.area_distribution || [];
    c.setOption({
      title: opt('房源面积分布'),
      tooltip: Object.assign({ trigger: 'axis' }, tooltipStyle),
      grid: { left: 50, right: 20, top: 50, bottom: 40 },
      xAxis: Object.assign({ type: 'category', data: data.map(function (x) { return x.range; }) }, axisCommon),
      yAxis: Object.assign({ type: 'value', name: '套' }, axisCommon),
      series: [{ type: 'bar', data: data.map(function (x) { return x.count; }), itemStyle: { color: '#8b5cf6' }, label: { show: true, position: 'top', color: '#6b7280', fontSize: 10 } }]
    }, true);
  }

  function renderBusiness(d) {
    var c = getChart('chart-business'); if (!c) return;
    var data = (d.top_business || []).slice(0, 15).reverse();
    c.setOption({
      title: opt('热门商圈 TOP15（按房源数）'),
      tooltip: Object.assign({ trigger: 'axis', formatter: function (params) { var p = params[0]; return p.name + '<br/>房源: ' + p.value + '套'; } }, tooltipStyle),
      grid: { left: 75, right: 30, top: 50, bottom: 30 },
      xAxis: Object.assign({ type: 'value' }, axisCommon),
      yAxis: Object.assign({ type: 'category', data: data.map(function (x) { return x.name; }), axisLabel: { color: '#4b5563', fontSize: 10 } }, axisCommon),
      series: [{ type: 'bar', data: data.map(function (x) { return x.count; }), itemStyle: { color: '#f59e0b' }, label: { show: true, position: 'right', color: '#6b7280', fontSize: 10 } }]
    }, true);
  }

  function renderRentGroup(d) {
    var c = getChart('chart-rent-group'); if (!c) return;
    var data = d.rent_group || [];
    c.setOption({
      title: opt('租金负担能力分组占比'),
      tooltip: Object.assign({ trigger: 'item', formatter: '{b}<br/>{c}套 ({d}%)' }, tooltipStyle),
      legend: { type: 'scroll', orient: 'vertical', right: 6, top: 'middle', textStyle: { color: '#4b5563', fontSize: 10 } },
      series: [{
        type: 'pie', radius: ['38%', '65%'], center: ['38%', '55%'],
        data: data.map(function (x, i) { return { name: x.name, value: x.count, itemStyle: { color: COLORS[i % COLORS.length] } }; }),
        label: { color: '#374151', fontSize: 10 }
      }]
    }, true);
  }

  function renderCommunities(d) {
    var c = getChart('chart-communities'); if (!c) return;
    var data = (d.top_communities || []).slice(0, 15).reverse();
    c.setOption({
      title: opt('小区房源数量 TOP15'),
      tooltip: Object.assign({ trigger: 'axis', formatter: function (params) { var p = params[0]; return p.name + '<br/>房源: ' + p.value + '套'; } }, tooltipStyle),
      grid: { left: 130, right: 30, top: 50, bottom: 30 },
      xAxis: Object.assign({ type: 'value' }, axisCommon),
      yAxis: Object.assign({ type: 'category', data: data.map(function (x) { return x.name; }), axisLabel: { color: '#4b5563', fontSize: 10 } }, axisCommon),
      series: [{ type: 'bar', data: data.map(function (x) { return x.count; }), itemStyle: { color: '#fb923c' }, label: { show: true, position: 'right', color: '#6b7280', fontSize: 10 } }]
    }, true);
  }

  // ---------- 查询筛选 ----------
  function val(id) { var el = document.getElementById(id); return el ? el.value : ''; }
  function num(id) { var v = val(id); return v === '' ? null : Number(v); }

  function getFilters() {
    return {
      district: val('f-district'), layout: val('f-layout'),
      orientation: val('f-orientation'), rooms: val('f-rooms'),
      rentMin: num('f-rent-min'), rentMax: num('f-rent-max'),
      areaMin: num('f-area-min'), areaMax: num('f-area-max'),
      subway: val('f-subway'), group: val('f-group')
    };
  }

  function applyFilters(f) {
    return RECORDS.filter(function (r) {
      if (f.district && r.district !== f.district) return false;
      if (f.layout && r.layout !== f.layout) return false;
      if (f.orientation && r.orientation !== f.orientation) return false;
      if (f.rooms && String(r.rooms) !== f.rooms) return false;
      if (f.rentMin != null && r.rent < f.rentMin) return false;
      if (f.rentMax != null && r.rent > f.rentMax) return false;
      if (f.areaMin != null && r.area < f.areaMin) return false;
      if (f.areaMax != null && r.area > f.areaMax) return false;
      if (f.subway && bin_subway(r.subway) !== f.subway) return false;
      if (f.group && r.group !== f.group) return false;
      return true;
    });
  }

  function refresh(list) {
    var d = computeAnalysis(list);
    fillOverview(d);
    renderAll(d);
    renderStats(list, d);
    renderTable(list);
  }

  function onSearch() { refresh(applyFilters(getFilters())); }

  function onReset() {
    ['f-district', 'f-layout', 'f-orientation', 'f-rooms', 'f-subway', 'f-group'].forEach(function (id) { document.getElementById(id).value = ''; });
    ['f-rent-min', 'f-rent-max', 'f-area-min', 'f-area-max'].forEach(function (id) { document.getElementById(id).value = ''; });
    refresh(RECORDS);
  }

  // ---------- 查询结果统计 ----------
  function chip(label, value) {
    return '<span class="stat-chip">' + label + '<b>' + value + '</b></span>';
  }
  function renderStats(list, d) {
    var el = document.getElementById('query-stats');
    if (!list.length) {
      el.innerHTML = '<span class="stat-chip">没有匹配的房源，请调整筛选条件</span>';
      return;
    }
    var minR = Infinity, maxR = 0;
    list.forEach(function (r) { if (r.rent < minR) minR = r.rent; if (r.rent > maxR) maxR = r.rent; });
    el.innerHTML =
      chip('匹配房源', fmt(d.overview.total) + ' 套') +
      chip('平均租金', fmt(d.overview.avg_rent) + ' 元/月') +
      chip('租金范围', fmt(minR) + ' — ' + fmt(maxR)) +
      chip('平均面积', fmt(d.overview.avg_area) + ' ㎡') +
      chip('平均单价', fmt(d.overview.avg_unit_price) + ' 元/㎡/月');
  }

  // ---------- 明细表格（分页） ----------
  var PAGE_SIZE = 10;
  var currentList = [];
  var currentPage = 1;

  function renderTable(list) {
    currentList = list.slice().sort(function (a, b) { return a.rent - b.rent; });
    currentPage = 1;
    drawTable();
  }

  function drawTable() {
    var tbody = document.getElementById('result-body');
    var total = currentList.length;
    var pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    if (currentPage > pages) currentPage = pages;
    var start = (currentPage - 1) * PAGE_SIZE;
    var pageData = currentList.slice(start, start + PAGE_SIZE);
    var html = pageData.map(function (r) {
      return '<tr>' +
        '<td>' + r.district + '</td>' +
        '<td>' + (r.biz || '—') + '</td>' +
        '<td>' + (r.community || '—') + '</td>' +
        '<td>' + r.layout + '</td>' +
        '<td class="num">' + fmt(r.area) + '</td>' +
        '<td>' + r.orientation + '</td>' +
        '<td class="num">' + fmt(r.rent) + '</td>' +
        '<td class="num">' + fmt(r.unit) + '</td>' +
        '<td class="num">' + (r.subway != null ? fmt(r.subway) : '—') + '</td>' +
        '</tr>';
    }).join('');
    if (!html) html = '<tr><td colspan="9" style="text-align:center;color:#9ca3af;padding:24px;">暂无数据</td></tr>';
    tbody.innerHTML = html;
    document.getElementById('result-count').textContent = '(共 ' + fmt(total) + ' 套)';
    renderPagination(total, pages);
  }

  function pageWindow(cur, pages) {
    var res = [], added = {};
    function add(p) { if (p >= 1 && p <= pages && !added[p]) { added[p] = 1; res.push(p); } }
    add(1); add(2);
    add(cur - 1); add(cur); add(cur + 1);
    add(pages - 1); add(pages);
    res.sort(function (a, b) { return a - b; });
    var out = [];
    for (var i = 0; i < res.length; i++) {
      if (i > 0 && res[i] - res[i - 1] > 1) out.push('...');
      out.push(res[i]);
    }
    return out;
  }

  function renderPagination(total, pages) {
    var el = document.getElementById('pagination');
    var html = '<button ' + (currentPage === 1 ? 'disabled' : '') + ' data-page="' + (currentPage - 1) + '">上一页</button>';
    pageWindow(currentPage, pages).forEach(function (p) {
      if (p === '...') html += '<span class="page-info">…</span>';
      else html += '<button class="' + (p === currentPage ? 'active' : '') + '" data-page="' + p + '">' + p + '</button>';
    });
    html += '<button ' + (currentPage === pages ? 'disabled' : '') + ' data-page="' + (currentPage + 1) + '">下一页</button>';
    html += '<span class="page-info">第 ' + currentPage + ' / ' + pages + ' 页，共 ' + fmt(total) + ' 条</span>';
    el.innerHTML = html;
    var btns = el.querySelectorAll('button[data-page]');
    for (var i = 0; i < btns.length; i++) {
      btns[i].addEventListener('click', function () {
        var p = parseInt(this.getAttribute('data-page'), 10);
        if (p >= 1 && p <= pages) { currentPage = p; drawTable(); }
      });
    }
  }

  // ---------- 填充筛选下拉选项 ----------
  function fillSelect(id, values, labelFn) {
    var sel = document.getElementById(id);
    // 保留第一个"全部"选项
    while (sel.options.length > 1) sel.remove(1);
    values.forEach(function (v) {
      var o = document.createElement('option');
      o.value = v; o.textContent = labelFn ? labelFn(v) : v;
      sel.appendChild(o);
    });
  }

  function populateFilters() {
    if (!RECORDS.length) return;
    function unique(key) {
      var s = {};
      RECORDS.forEach(function (r) { if (r[key] != null && r[key] !== '') s[r[key]] = 1; });
      return Object.keys(s).sort();
    }
    fillSelect('f-district', unique('district'));
    fillSelect('f-layout', unique('layout'));
    fillSelect('f-orientation', unique('orientation'));
    var rooms = unique('rooms').map(Number).filter(function (n) { return n >= 1 && n <= 6; }).sort(function (a, b) { return a - b; });
    fillSelect('f-rooms', rooms, function (n) { return n + '室'; });
    fillSelect('f-subway', SUBWAY_ORDER);
    fillSelect('f-group', GROUP_ORDER);
  }

  // ---------- 入口 ----------
  function init() {
    populateFilters();

    if (!RECORDS.length) {
      var badge = document.getElementById('dataBadge');
      badge.textContent = '明细数据未生成，请先运行 backend/analyze.py';
      return;
    }

    // 初始渲染：用预计算聚合（快且精确），明细由 RECORDS 提供
    var d = FULL || computeAnalysis(RECORDS);
    fillOverview(d);
    renderAll(d);
    renderStats(RECORDS, d);
    renderTable(RECORDS);

    // 绑定查询交互
    document.getElementById('btn-search').addEventListener('click', onSearch);
    document.getElementById('btn-reset').addEventListener('click', onReset);
    // 下拉框变化即时联动
    ['f-district', 'f-layout', 'f-orientation', 'f-rooms', 'f-subway', 'f-group'].forEach(function (id) {
      document.getElementById(id).addEventListener('change', onSearch);
    });
    // 数值输入回车/失焦联动
    ['f-rent-min', 'f-rent-max', 'f-area-min', 'f-area-max'].forEach(function (id) {
      var el = document.getElementById(id);
      el.addEventListener('change', onSearch);
      el.addEventListener('keydown', function (e) { if (e.key === 'Enter') onSearch(); });
    });
  }

  // 窗口缩放时重绘所有图表
  window.addEventListener('resize', function () {
    Object.keys(chartMap).forEach(function (k) { chartMap[k].resize(); });
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

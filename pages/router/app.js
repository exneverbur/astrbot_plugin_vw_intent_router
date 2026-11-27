/** 意图路由看板（方案 A：精炼单模块重构）
 *
 * 运行在 AstrBot 插件 Page 的 sandbox iframe 里，通过 window.AstrBotPluginPage
 * 调插件后端接口。无外部依赖，保持零构建与单测兼容。
 */

const bridge = window.AstrBotPluginPage;

/* ==========================================================================
 * 1. 常量与文案字典
 * ========================================================================== */

const WINDOW_LABELS = {
  86400: "近 24 小时",
  259200: "近 3 天",
  604800: "近 7 天",
  2592000: "近 30 天",
};

const DELAY_SOURCE_LABELS = {
  none: "不需要等",
  willingness: "低意愿随机微延迟",
  cooldown: "两次开口最小间隔",
  directed_bypass: "直接叫她，立刻回",
  stale: "等过期了，已丢弃",
};

const DECISION_META = {
  reply: ["放行回复", "good"],
  merged: ["并进上一批", "accent"],
  proactive: ["主动插梗", "mid"],
  blocked: ["熔断不回", "bad"],
  safety: ["安全拦截", "bad"],
  ignore: ["不值得回", "muted"],
  pending: ["等判定", "muted"],
  direct: ["直接叫她", "good"],
  out_of_scope: ["不在范围", "muted"],
  no_text: ["无文本", "muted"],
  noise: ["噪声", "muted"],
};

const SCORE_LABELS = [
  ["reply_score", "值得回"],
  ["relevance_to_bot", "相关度"],
  ["confidence", "把握度"],
  ["interest_match", "兴趣度"],
  ["rare_interject_score", "插梗值"],
  ["risk", "风险值"],
];

const FILTERS = [
  ["all", "全部"],
  ["reply", "放行"],
  ["merged", "合并"],
  ["proactive", "插梗"],
  ["quiet", "没回"],
  ["marked", "已标记"],
];

/** 一键场景预设：把 5 组档位打包成 3 种直观群聊风格。 */
const SCENE_PRESETS = [
  {
    id: "quiet",
    name: "🤫 安静旁观",
    desc: "多等大家说完、拉长接话间隔、极少插梗、说多了迅速安静。适合大水群或工作群。",
    levels: { wait: 4, reply: 4, proactive: 1, density: 4, state: 4 },
  },
  {
    id: "balanced",
    name: "💬 自然聊天（推荐）",
    desc: "全部使用默认第 3 档：冷群快判、热群自动扩批，自然接话不刷屏。",
    levels: { wait: 3, reply: 3, proactive: 3, density: 3, state: 3 },
  },
  {
    id: "active",
    name: "⚡ 活跃接梗",
    desc: "反应更快、接话间隔更紧凑、遇到好梗更愿意插一句。适合熟人小群。",
    levels: { wait: 2, reply: 2, proactive: 4, density: 2, state: 2 },
  },
];

const KNOB_HINTS = {
  wait: "收到普通群聊后先观察一小会儿再判断：冷群快判，热群自动放大批容量并等大家说完再看。",
  reply: "值得回时控制两次接话的最小间隔；直接叫到她的（directed）不受间隔限制，立刻回复。",
  proactive: "完全没叫她但遇到好梗时，按极低概率插一句，并受意愿、密度与次数上限保护。",
  density: "她最近说得越多越自动收敛；短/中/长三档硬上限防止在群里刷屏。",
  state: "意愿低于回复线时只接点名和强相关话题、少接闲话；低于插话线时禁止主动插嘴。",
};

/** 仅在 URL 带 ?dev=1 时渲染的开发者底层参数清单。 */
const DEV_PARAM_GROUPS = [
  {
    title: "聊天上下文",
    items: [
      ["use_virtual_world_context", "优先读取 VW", "仅精确当前会话，失败回本地"],
      ["context_timeout", "读取超时（秒）", "0.05 ~ 5 秒，默认 0.5"],
      ["context_len", "历史条数", "0 关闭历史，最多 80 条"],
    ],
  },
  {
    title: "批次与等待",
    items: [
      ["enable_batch", "批次开关", "关闭后每条即时判断"],
      ["adaptive", "自适应等待", "关闭后固定等 batch_interval"],
      ["batch_size", "基础批大小", "自适应时会按群活跃度动态缩放"],
      ["interval_min", "冷群最短等待（秒）", "默认 3"],
      ["interval_step", "停手静默窗（秒）", "默认 4"],
      ["batch_interval", "最长批次等待（秒）", "默认 20"],
      ["buffer_seconds", "队列 TTL（秒）", "默认 120"],
    ],
  },
  {
    title: "回复与插梗",
    items: [
      ["reply_cooldown_seconds", "接话最小间隔（秒）", "默认 60"],
      ["reply_min_gap_jitter_seconds", "低意愿随机微延迟（秒）", "默认 0"],
      ["stale_message_seconds", "过期丢弃阈值（秒）", "默认 15"],
      ["reply_delay_max_seconds", "延迟上限（秒）", "默认 90"],
      ["base_p", "插梗基础概率", "默认 0.02"],
      ["hard_cap", "插梗概率上限", "默认 0.08"],
      ["rare_threshold", "插梗价值门槛", "默认 0.85"],
      ["confidence_threshold", "把握门槛", "默认 0.90"],
      ["reply_willingness_line", "回复意愿线", "默认 0.10"],
      ["willingness_floor", "插梗意愿熔断线", "默认 0.20"],
    ],
  },
  {
    title: "密度衰减与熔断",
    items: [
      ["penalty_base", "惩罚底数", "默认 0.5"],
      ["load_penalty_floor", "负载系数下限", "默认 0.2"],
      ["load_penalty_slope", "群活跃度斜率", "默认 2.0"],
      ["silence_bonus_cap", "沉默补偿上限", "默认 0.10"],
      ["half_life_short", "短半衰期（分）", "默认 5"],
      ["half_life_mid", "中半衰期（分）", "默认 30"],
      ["half_life_long", "长半衰期（分）", "默认 360"],
      ["mix_short", "短权重", "三权重之和须为 1"],
      ["mix_mid", "中权重", "默认 0.30"],
      ["mix_long", "长权重", "默认 0.20"],
      ["breaker_short_count", "短熔断次数", "默认 2"],
      ["breaker_mid_count", "中熔断次数", "默认 5"],
      ["breaker_long_count", "长熔断次数", "默认 12"],
      ["willingness_default", "固定默认意愿", "默认 0.55"],
      ["keep_days", "记录保留天数", "默认 30"],
    ],
  },
];

/* ==========================================================================
 * 2. 状态与通用工具
 * ========================================================================== */

const ui = {
  token: "",
  stats: {},
  status: {},
  params: {},
  settings: {},
  presets: {},
  groupRules: {},
  draft: {},
  dirty: false,
  session: "",
  tab: "board",
  filter: "all",
  query: "",
  open: {},
  savedAt: "",
  refreshedAt: 0,
  paramsSignature: "",
  theme: "dark",
};

function isDevMode() {
  try {
    return Boolean(window.location && String(window.location.search || "").includes("dev=1"));
  } catch (error) {
    return false;
  }
}

function $(id) {
  return document.getElementById(id);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function mark(node, name, on) {
  if (!node || !node.classList) return;
  if (on) node.classList.add(name);
  else node.classList.remove(name);
}

function toast(message) {
  const box = $("toast");
  if (!box) return;
  box.textContent = message;
  mark(box, "hidden", false);
  window.clearTimeout(toast._timer);
  toast._timer = window.setTimeout(() => mark(box, "hidden", true), 3000);
}

async function apiGet(endpoint, params = {}) {
  const query = { ...params };
  if (ui.token) query.token = ui.token;
  return bridge.apiGet(endpoint, query);
}

async function apiPost(endpoint, body = {}) {
  const payload = { ...body };
  if (ui.token) payload.token = ui.token;
  return bridge.apiPost(endpoint, payload);
}

function formatTime(ts) {
  const value = Number(ts);
  if (!Number.isFinite(value) || value <= 0) return "";
  const date = new Date(value * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatSeconds(seconds) {
  const value = Number(seconds) || 0;
  if (value <= 0) return "刚刚";
  if (value < 90) return `${Math.round(value)} 秒`;
  if (value < 3600) return `${Math.round(value / 60)} 分钟`;
  return `${(value / 3600).toFixed(1)} 小时`;
}

function fixed(value, digits = 2) {
  const number = Number(value);
  return Number.isFinite(number) ? number.toFixed(digits) : "-";
}

function percent(part, total) {
  const all = Number(total) || 0;
  if (!all) return "0%";
  return `${Math.round((Number(part || 0) / all) * 100)}%`;
}

function decisionMeta(decision) {
  return DECISION_META[decision] || [decision || "?", "muted"];
}

function shortSession(umo) {
  const text = String(umo || "");
  if (!text) return "?";
  const parts = text.split(":");
  return parts[parts.length - 1] || text;
}

function effectiveParam(key) {
  if (key in ui.draft) return ui.draft[key];
  if (key in ui.settings) return ui.settings[key];
  return ui.params[key];
}

function paramGroups() {
  return ui.presets && ui.presets.groups ? ui.presets.groups : {};
}

function helpDot(text) {
  const dot = el("span", "help-dot", "?");
  if (!text) return dot;
  dot.setAttribute("data-tip", text);
  dot.setAttribute("title", text);
  dot.setAttribute("tabindex", "0");
  dot.setAttribute("role", "note");
  dot.addEventListener("mouseenter", () => {
    if (typeof dot.getBoundingClientRect !== "function") return;
    const rect = dot.getBoundingClientRect();
    dot.dataset.side = rect.left + rect.width / 2 > window.innerWidth / 2 ? "right" : "left";
  });
  return dot;
}

/* ==========================================================================
 * 3. 状态、KPI 与体检渲染
 * ========================================================================== */

function batchLine(batch) {
  const info = batch || {};
  if (!info.enabled) return "关闭（即时判断）";
  const span = Number(info.interval || 0);
  const low = Number(info.interval_min || 0);
  const step = Number(info.interval_step || 0);
  return info.adaptive && span > 0
    ? `自适应（冷群 ${low}~${Math.min(low * 2, span)}s，停手 ${step}s，上限 ${span}s）`
    : `固定等 ${span}s`;
}

function fact(label, value, tone) {
  const box = el("span", `fact${tone ? ` ${tone}` : ""}`);
  box.appendChild(el("span", "k", label));
  box.appendChild(el("span", "v", value));
  return box;
}

function renderFacts() {
  const status = ui.status || {};
  const provider = status.willingness_provider || {};
  const context = status.chat_context || {};
  const box = $("facts");
  if (box) box.innerHTML = "";

  const pills = [];
  const push = (label, value, tone) => {
    if (box) box.appendChild(fact(label, value, tone));
    pills.push(`${label}：${value}`);
  };

  push("判断模型", status.judge_provider_id || "会话默认");
  push(
    "意愿来源",
    provider.breaker_open ? `VM 熔断（${formatSeconds(provider.breaker_seconds)}后重试）` : `${provider.mode || "-"} · 正常`,
    provider.breaker_open ? "bad" : "good",
  );
  push("虚拟世界", status.vm_linked ? "已联动" : "未安装（固定意愿）", status.vm_linked ? "" : "warn");
  const ctxLabel =
    context.source === "vw" ? "VW 现场" : Number(context.message_count) ? `本地 ${context.message_count} 条` : "无现场";
  push("上下文", ctxLabel, context.fallback_reason ? "warn" : "");
  if (context.fallback_reason) push("上下文降级", context.fallback_reason, "warn");
  push("批次策略", batchLine(status.batch));
  if (provider.last_error) push("最近回落", provider.last_error, "warn");

  if ($("status-line")) $("status-line").textContent = pills.join("；");

  // 顶部状态灯
  const pill = $("health-pill");
  if (pill) {
    pill.textContent = !status.enable
      ? "已停用"
      : provider.breaker_open
        ? "意愿熔断"
        : context.fallback_reason
          ? "上下文降级"
          : "运行中";
    ["good", "warn", "bad"].forEach((t) => mark(pill, t, false));
    mark(pill, "good", Boolean(status.enable) && !provider.breaker_open && !context.fallback_reason);
    mark(pill, "warn", Boolean(status.enable) && Boolean(context.fallback_reason) && !provider.breaker_open);
    mark(pill, "bad", !status.enable || Boolean(provider.breaker_open));
  }

  mark($("paused-banner"), "hidden", Boolean(status.enable));

  // 仅在异常时浮出警示横幅
  const alertBox = $("alert-banner");
  if (alertBox) {
    const warns = [];
    if (status.enable && provider.breaker_open) {
      warns.push(`虚拟世界意愿接口熔断中（${formatSeconds(provider.breaker_seconds)}后重试），当前使用默认意愿`);
    }
    if (status.enable && context.fallback_reason && context.fallback_reason !== "not_installed") {
      warns.push(`上下文已降级为本地现场（原因：${context.fallback_reason}）`);
    }
    alertBox.textContent = warns.join("；");
    mark(alertBox, "hidden", warns.length === 0);
  }

  const at = $("updated-at");
  if (at) {
    if (ui.refreshedAt) {
      const d = new Date(ui.refreshedAt);
      const pad = (n) => String(n).padStart(2, "0");
      at.textContent = `更新于 ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    } else {
      at.textContent = "";
    }
  }
}

function renderHealthGrid() {
  const grid = $("health-grid");
  if (!grid) return;
  grid.innerHTML = "";
  const status = ui.status || {};
  const counters = status.counters || {};
  const provider = status.willingness_provider || {};
  const context = status.chat_context || {};
  const items = [
    ["判断模型", status.judge_provider_id || "会话默认 Provider"],
    ["虚拟世界联动", status.vm_linked ? "已连接" : "未安装（独立运行）"],
    ["上下文来源", context.source === "vw" ? "虚拟世界" : `本地（${context.message_count || 0} 条）`],
    ["模型调用 / 失败", `${counters.judge_calls || 0} 次 / ${counters.judge_failed || 0} 次`],
    ["超时 / 排队超时", `${counters.judge_timeout || 0} / ${counters.judge_queue_timeout || 0}`],
    ["缓存命中", `${counters.cache_hits || 0} 次`],
    ["过期丢弃 / 仍注入", `${counters.stale_dropped || 0} / ${counters.stale_injected || 0}`],
    ["意愿回落次数", `${provider.fallbacks || 0} 次`],
  ];
  items.forEach(([k, v]) => {
    const box = el("div", "health-item");
    box.appendChild(el("div", "k", k));
    box.appendChild(el("div", "v", v));
    grid.appendChild(box);
  });
}

function renderStatus() {
  const status = ui.status || {};
  if ($("enable-toggle")) $("enable-toggle").checked = Boolean(status.enable);
  if ($("proactive-toggle")) $("proactive-toggle").checked = Boolean(status.proactive_enabled);
  renderFacts();
  renderHealthGrid();

  const storage = status.storage || {};
  if ($("data-line")) {
    $("data-line").textContent = `当前共存储发言记录 ${storage.speech || 0} 条、判定流水 ${storage.judgement || 0} 条。`;
  }

  const select = $("session");
  if (select) {
    const previous = ui.session;
    select.innerHTML = "";
    const all = document.createElement("option");
    all.value = "";
    all.textContent = "全部会话";
    select.appendChild(all);
    (status.sessions || []).forEach((umo) => {
      const option = document.createElement("option");
      option.value = umo;
      option.textContent = shortSession(umo);
      option.title = umo;
      select.appendChild(option);
    });
    select.value = (status.sessions || []).includes(previous) ? previous : "";
    ui.session = select.value;
  }
}

function metricCard(label, value, sub, tone) {
  const box = el("div", `metric${tone ? ` tone-${tone}` : ""}`);
  box.appendChild(el("div", "k", label));
  box.appendChild(el("div", "v", value));
  box.appendChild(el("div", "s", sub || ""));
  return box;
}

function renderCards(report) {
  const box = $("cards");
  if (box) {
    box.innerHTML = "";
    const counts = report.counts || {};
    const byDecision = counts.by_decision || {};
    const proactive = report.proactive || {};
    const judged = Number(counts.judged || 0);
    const reply = Number(byDecision.reply || 0);
    const merged = Number(byDecision.merged || 0);
    const proactiveHit = Number(byDecision.proactive || 0);
    const quiet =
      Number(byDecision.blocked || 0) + Number(byDecision.ignore || 0) + Number(byDecision.safety || 0);
    const days = Math.max(1, Math.round(Number(report.window_seconds || 0) / 86400));

    box.appendChild(metricCard("总判定数", judged, `近 ${days} 天 · 带分 ${counts.scored || 0} 条`));
    box.appendChild(metricCard("放行回复", reply, `占比 ${percent(reply, judged)}`, "good"));
    box.appendChild(metricCard("并入批次", merged, "同批合并为一次回复", "accent"));
    box.appendChild(
      metricCard("主动插梗", proactiveHit, `候选 ${proactive.candidates || 0} · 命中 ${percent(proactiveHit, proactive.candidates || 0)}`, "mid"),
    );
    box.appendChild(metricCard("安静拦截", quiet, `熔断 ${byDecision.blocked || 0} · 安全 ${byDecision.safety || 0}`));
  }

  const mini = $("cost-mini");
  if (mini) {
    mini.innerHTML = "";
    const counters = report.counters || {};
    const fb = (report.counts || {}).feedback || {};
    [
      ["判断调用", `${counters.judge_calls || 0} 次`],
      ["失败", `${counters.judge_failed || 0} 次`],
      ["缓存命中", `${counters.cache_hits || 0} 次`],
      ["Tokens", `${counters.total_tokens || 0}（入 ${counters.prompt_tokens || 0} / 出 ${counters.completion_tokens || 0}）`],
      ["人工标记", `${fb.good || 0} 👍 / ${fb.bad || 0} 👎`],
    ].forEach(([k, v]) => {
      const span = el("span", "");
      span.appendChild(el("i", "", k));
      span.appendChild(el("b", "", v));
      mini.appendChild(span);
    });
  }
}

/* ==========================================================================
 * 4. 此刻状态与分布图
 * ========================================================================== */

function nowRow(label, valueText, ratio, tone) {
  const row = el("div", "now-row");
  row.appendChild(el("span", "k", label));
  const track = el("div", "track");
  const fill = el("i", tone || "");
  fill.style.width = `${Math.round(Math.max(0, Math.min(1, Number(ratio) || 0)) * 100)}%`;
  track.appendChild(fill);
  row.appendChild(track);
  row.appendChild(el("span", "v", valueText));
  return row;
}

function renderNow(report) {
  const box = $("now-body");
  if (!box) return;
  box.innerHTML = "";
  const latest = report.latest || {};
  if (!Number((report.counts || {}).judged || 0) || !latest) {
    box.appendChild(el("p", "empty", "暂无判定记录，群里发言后这里会显示她当时的状态。"));
    return;
  }
  const replyLine = Number(effectiveParam("reply_willingness_line")) || 0.1;
  const floor = Number(effectiveParam("willingness_floor")) || 0.2;
  const willingness = Number(latest.willingness) || 0;
  const tone = willingness < replyLine ? "tone-bad" : willingness < floor ? "tone-mid" : "tone-good";
  box.appendChild(nowRow("回复意愿", fixed(willingness), willingness, tone));
  const note =
    willingness < replyLine
      ? `低于回复线 ${fixed(replyLine)}：少接普通闲话，点名和强相关话题照常回`
      : willingness < floor
        ? `过了回复线 ${fixed(replyLine)}，但低于插话线 ${fixed(floor)}：不会主动插嘴`
        : `高于插话线 ${fixed(floor)}：正常接话，插梗另看密度`;
  box.appendChild(el("div", "now-note", note));
  box.appendChild(nowRow("最近发言量", fixed(latest.weighted_recent_W), Number(latest.weighted_recent_W) / 3, ""));
  box.appendChild(nowRow("群内负载", fixed(latest.normalized_load), latest.normalized_load, ""));
  if (latest.penalty !== undefined && latest.penalty !== null) {
    box.appendChild(nowRow("密度系数", fixed(latest.penalty), latest.penalty, latest.penalty < 0.4 ? "tone-mid" : "tone-good"));
  }
  const breakdown = latest.breakdown || {};
  if (breakdown.silence_seconds !== undefined) {
    box.appendChild(el("div", "now-note", `距离上次开口已过 ${formatSeconds(breakdown.silence_seconds)}。`));
  }
}

function renderChart(container, dist, options) {
  if (!container) return;
  const opts = options || {};
  container.innerHTML = "";
  const entries = Object.entries(dist || {});
  const total = entries.reduce((sum, [, count]) => sum + Number(count || 0), 0);
  if (!total) {
    container.appendChild(el("p", "empty", opts.empty || "这段时间没有数据。"));
    return;
  }
  const body = el("div", "chart-body");
  entries.forEach(([label, count]) => {
    const row = el("div", "chart-row");
    row.appendChild(el("span", "", label));
    const track = el("div", "track");
    const fill = el("i", opts.tone || "");
    fill.style.width = `${Math.round((Number(count || 0) / total) * 100)}%`;
    track.appendChild(fill);
    row.appendChild(track);
    row.appendChild(el("span", "count", String(count)));
    row.setAttribute("title", `${label}：${count} 条，占 ${percent(count, total)}`);
    body.appendChild(row);
  });
  const marks = el("div", "chart-marks");
  (opts.thresholds || []).forEach((item) => {
    const line = el("div", `chart-mark ${item.tone || ""}`);
    line.style.left = `${Math.max(0, Math.min(1, Number(item.value) || 0)) * 100}%`;
    marks.appendChild(line);
  });
  if (marks.children.length) body.appendChild(marks);
  container.appendChild(body);

  const axis = el("div", "chart-axis");
  axis.appendChild(el("span", ""));
  const scale = el("div", "scale");
  ["0", "0.5", "1.0"].forEach((tick) => scale.appendChild(el("span", "", tick)));
  axis.appendChild(scale);
  axis.appendChild(el("span", ""));
  container.appendChild(axis);

  if ((opts.thresholds || []).length) {
    const legend = el("div", "chart-legend");
    opts.thresholds.forEach((item) => {
      const entry = el("span", "");
      const swatch = el("span", `swatch ${item.tone || ""}`);
      swatch.style.borderColor = item.tone === "bad" ? "var(--bad)" : "var(--mid)";
      entry.appendChild(swatch);
      entry.appendChild(el("span", "", `${item.name} ${fixed(item.value)}${item.note ? `（${item.note}）` : ""}`));
      legend.appendChild(entry);
    });
    container.appendChild(legend);
  }
}

/* ==========================================================================
 * 5. 判定流水表（搜索 + 说话人 + 6 维进度条诊断卡）
 * ========================================================================== */

function allRows() {
  return (ui.stats || {}).recent || [];
}

function countFor(key, rows) {
  if (key === "all") return rows.length;
  if (key === "quiet") return rows.filter((row) => ["blocked", "ignore", "safety"].includes(row.decision)).length;
  if (key === "marked") return rows.filter((row) => Boolean(row.feedback)).length;
  return rows.filter((row) => row.decision === key).length;
}

function filterRows(rows) {
  let list = rows;
  const mode = ui.filter;
  if (mode === "quiet") list = list.filter((row) => ["blocked", "ignore", "safety"].includes(row.decision));
  else if (mode === "marked") list = list.filter((row) => Boolean(row.feedback));
  else if (mode !== "all") list = list.filter((row) => row.decision === mode);

  const q = String(ui.query || "").trim().toLowerCase();
  if (q) {
    list = list.filter((row) =>
      `${row.sender || ""} ${row.text || ""} ${row.reason || ""} ${row.umo || ""}`.toLowerCase().includes(q),
    );
  }
  return list;
}

function renderFilters() {
  const box = $("filters");
  if (!box) return;
  box.innerHTML = "";
  const rows = allRows();
  FILTERS.forEach(([key, label]) => {
    const count = countFor(key, rows);
    const button = el("button", `chip${ui.filter === key ? " is-active" : ""}`, `${label} ${count}`);
    button.type = "button";
    button.setAttribute("aria-pressed", ui.filter === key ? "true" : "false");
    button.addEventListener("click", () => {
      ui.filter = key;
      renderFilters();
      renderJudgements();
    });
    box.appendChild(button);
  });
}

function scoreLine(scores) {
  if (!scores) return "";
  const parts = [
    ["回", scores.reply_score],
    ["关", scores.relevance_to_bot],
    ["插", scores.rare_interject_score],
    ["信", scores.confidence],
  ].filter(([, value]) => Number(value) > 0);
  return parts.slice(0, 3).map(([name, value]) => `${name} ${fixed(value)}`).join(" · ");
}

function detailRow(row) {
  const tr = el("tr", "detail");
  const td = el("td", "");
  td.colSpan = 6;
  const grid = el("div", "detail-grid");

  // 左侧：文字诊断信息
  const list = el("dl");
  const add = (term, value, className) => {
    list.appendChild(el("dt", "", term));
    list.appendChild(el("dd", className || "", value));
  };
  add("原话", `${row.sender ? `${row.sender}：` : ""}${row.text || "（空）"}`, "quote");
  add("理由", row.reason || "（未写理由）");
  const breakdown = row.breakdown || {};
  if (breakdown.willingness !== undefined) {
    add(
      "意愿与密度",
      `意愿 ${fixed(breakdown.willingness)} · 发言量 ${fixed(breakdown.weighted_recent)} · 负载 ${fixed(
        breakdown.normalized_load,
      )} · 沉默 ${formatSeconds(breakdown.silence_seconds)}${
        breakdown.penalty !== undefined ? ` · 系数 ${fixed(breakdown.penalty)}` : ""
      }`,
    );
  }
  if (Number(breakdown.delay) > 0) {
    add(
      "延迟",
      `${formatSeconds(breakdown.delay)}（${DELAY_SOURCE_LABELS[breakdown.delay_source] || breakdown.delay_source || "未知"}）`,
    );
  }
  if (breakdown.suggested_action) {
    const suggested = DECISION_META[breakdown.suggested_action];
    add(
      "模型建议",
      `${suggested ? suggested[0] : breakdown.suggested_action}${breakdown.directed ? " · 明确叫她" : ""}`,
    );
  }
  add("追踪 ID", `#${row.id} · ${row.umo || ""}`);
  grid.appendChild(list);

  // 右侧：6 维可视化分数条
  const scores = row.scores || {};
  const bars = el("div", "score-bars");
  const hasScores = SCORE_LABELS.some(([key]) => key in scores);
  if (hasScores) {
    SCORE_LABELS.forEach(([key, label]) => {
      const val = Number(scores[key] || 0);
      const r = el("div", "score-bar-row");
      r.appendChild(el("span", "k", label));
      const track = el("div", "track");
      const tone = key === "risk" ? (val >= 0.5 ? "tone-bad" : "") : val >= 0.7 ? "tone-good" : val >= 0.4 ? "tone-mid" : "";
      const fill = el("i", tone);
      fill.style.width = `${Math.round(Math.max(0, Math.min(1, val)) * 100)}%`;
      track.appendChild(fill);
      r.appendChild(track);
      r.appendChild(el("span", "v", fixed(val)));
      bars.appendChild(r);
    });
  } else {
    bars.appendChild(el("p", "empty", "规则直通或前置过滤，未调用打分模型。"));
  }
  grid.appendChild(bars);

  td.appendChild(grid);
  tr.appendChild(td);
  return tr;
}

function renderJudgements() {
  const body = $("judgement-body");
  if (!body) return;
  body.innerHTML = "";
  const total = allRows().length;
  if ($("judgement-note")) $("judgement-note").textContent = total ? `最近 ${total} 条` : "";
  const rows = filterRows(allRows());
  if (!rows.length) {
    const tr = el("tr");
    const td = el("td", "empty", total ? "当前筛选或搜索下没有匹配记录。" : "暂无判定记录，群里说话后即刻出现。");
    td.colSpan = 6;
    tr.appendChild(td);
    body.appendChild(tr);
    if ($("table-note")) $("table-note").textContent = "";
    return;
  }

  rows.forEach((row) => {
    const meta = decisionMeta(row.decision);
    const tr = el("tr", `data-row${ui.open[row.id] ? " open" : ""}`);
    tr.setAttribute("tabindex", "0");

    tr.appendChild(el("td", "cell-time", formatTime(row.ts)));
    const session = el("td", "cell-session", shortSession(row.umo));
    session.setAttribute("title", row.umo || "");
    tr.appendChild(session);

    const textCell = el("td", "cell-text");
    const line = el("span", "msg-body");
    if (row.sender) line.appendChild(el("span", "msg-sender", row.sender));
    line.appendChild(document.createTextNode(row.text || "（空）"));
    textCell.setAttribute("title", `${row.sender ? `${row.sender}：` : ""}${row.text || ""}`);
    textCell.appendChild(line);
    tr.appendChild(textCell);

    const decisionCell = el("td", "");
    const tag = el("span", `tag${meta[1] === "muted" ? "" : ` ${meta[1]}`}`, meta[0]);
    decisionCell.appendChild(tag);
    if (Number(row.probability) > 0) {
      decisionCell.appendChild(el("span", "faint", ` ${fixed(row.probability)}`));
    }
    tr.appendChild(decisionCell);

    const scoreCell = el("td", "cell-score", scoreLine(row.scores) || "-");
    tr.appendChild(scoreCell);

    const markCell = el("td", "cell-mark");
    [
      ["👍", "good"],
      ["👎", "bad"],
    ].forEach(([icon, value]) => {
      const button = el("button", `small${row.feedback === value ? " primary" : ""}`, icon);
      button.type = "button";
      button.setAttribute("title", value === "good" ? "判得对" : "判错了");
      button.addEventListener("click", (event) => {
        if (event && event.stopPropagation) event.stopPropagation();
        sendFeedback(row.id, value);
      });
      markCell.appendChild(button);
    });
    tr.appendChild(markCell);

    const toggle = () => {
      ui.open[row.id] = !ui.open[row.id];
      renderJudgements();
    };
    tr.addEventListener("click", toggle);
    tr.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        toggle();
      }
    });

    body.appendChild(tr);
    if (ui.open[row.id]) body.appendChild(detailRow(row));
  });

  if ($("table-note")) {
    $("table-note").textContent = `显示 ${rows.length} / ${total} 条（${
      WINDOW_LABELS[Number(($("window") || {}).value)] || ""
    }）。点击任意行展开诊断详情与 6 维分数条。`;
  }
}

async function sendFeedback(id, value) {
  try {
    await apiPost("feedback", { id, value });
    toast("已记下这条反馈");
    loadStats();
  } catch (error) {
    toast(error.message || "标记失败");
  }
}

/* ==========================================================================
 * 6. 手感档位、场景预设与分群群规
 * ========================================================================== */

function knobSummary(id, effective) {
  if (id === "wait") {
    const min = Number(effective.interval_min || 0);
    const step = Number(effective.interval_step || 0);
    const max = Number(effective.batch_interval || 0);
    return `冷群约等 ${min}~${Math.min(min * 2, max)}s，停手 ${step}s 开判，最长 ${max}s（热群自动扩批）`;
  }
  if (id === "reply") {
    const cd = Number(effective.reply_cooldown_seconds || 0);
    const jit = Number(effective.reply_min_gap_jitter_seconds || 0);
    return `普通接话至少隔 ${cd}s${jit > 0 ? `，低意愿微延迟 0~${jit}s` : ""}，点名立刻回`;
  }
  if (id === "proactive") {
    const base = Math.round(Number(effective.base_p || 0) * 1000) / 10;
    const cap = Math.round(Number(effective.hard_cap || 0) * 1000) / 10;
    return `好梗基础插话率 ${base}%，封顶 ${cap}%`;
  }
  if (id === "density") {
    return `主动插梗上限：10 分 ${effective.breaker_short_count ?? 2} 次 / 1 时 ${
      effective.breaker_mid_count ?? 5
    } 次 / 24 时 ${effective.breaker_long_count ?? 12} 次`;
  }
  if (id === "state") {
    return `意愿 < ${fixed(effective.reply_willingness_line)} 少接闲话，< ${fixed(
      effective.willingness_floor,
    )} 禁止插梗`;
  }
  return "";
}

function currentGroupLevels(effective) {
  const result = {};
  Object.entries(paramGroups()).forEach(([id, group]) => {
    result[id] =
      [1, 2, 3, 4, 5].find((n) =>
        Object.entries(group.values).every(([key, values]) => effective[key] === values[n - 1]),
      ) || null;
  });
  return result;
}

function renderScenes(effective) {
  const box = $("scene-cards");
  if (!box) return;
  box.innerHTML = "";
  const groups = paramGroups();
  const levels = currentGroupLevels(effective);
  SCENE_PRESETS.forEach((scene) => {
    const matched = Object.entries(scene.levels).every(([gid, lvl]) => !groups[gid] || levels[gid] === lvl);
    const btn = el("button", `scene-card${matched ? " is-active" : ""}`);
    btn.type = "button";
    btn.appendChild(el("span", "scene-name", scene.name));
    btn.appendChild(el("span", "scene-desc", scene.desc));
    btn.addEventListener("click", () => {
      Object.entries(scene.levels).forEach(([gid, lvl]) => {
        const g = groups[gid];
        if (!g) return;
        Object.entries(g.values).forEach(([key, values]) => {
          ui.draft[key] = values[lvl - 1];
        });
      });
      ui.dirty = true;
      renderParams();
    });
    box.appendChild(btn);
  });
}

function renderSaveBar() {
  const count = Object.keys(ui.draft || {}).length;
  const line = $("dirty-line");
  if (line) {
    line.textContent = count
      ? `有 ${count} 项改动还没保存`
      : ui.savedAt
        ? `已保存（${ui.savedAt}）`
        : "没有未保存的修改";
    mark(line, "is-dirty", count > 0);
  }
  const bar = $("savebar");
  if (bar) {
    mark(bar, "is-dirty", count > 0);
    mark(bar, "is-clean", count === 0);
  }
  const save = $("params-save");
  if (save) {
    save.disabled = count === 0;
    save.textContent = count ? `保存参数（${count}）` : "保存参数";
  }
  const cancel = $("params-cancel");
  if (cancel) cancel.disabled = count === 0;
  mark($("tab-dirty"), "hidden", count === 0);
}

function renderKnobs() {
  const box = $("knobs-form");
  if (!box) return;
  box.innerHTML = "";
  const effective = { ...ui.params, ...ui.settings, ...ui.draft };
  renderScenes(effective);

  const vmLinked =
    ui.status.vm_linked && ["auto", "vm"].includes((ui.status.willingness_provider || {}).mode || "auto");

  Object.entries(paramGroups()).forEach(([id, group]) => {
    const muted = id === "state" && !vmLinked;
    const section = el("section", `knob${muted ? " is-muted" : ""}`);
    const head = el("div", "knob-head");
    head.appendChild(el("span", "knob-title", group.title));
    const level = [1, 2, 3, 4, 5].find((n) =>
      Object.entries(group.values).every(([key, values]) => effective[key] === values[n - 1]),
    );
    head.appendChild(
      el("span", `badge ${level ? "badge-good" : "badge-warn"}`, level ? `第 ${level} 档 · ${group.names[level - 1]}` : "自定义"),
    );
    head.appendChild(helpDot(KNOB_HINTS[id]));
    section.appendChild(head);

    if (id === "wait" && effective.enable_batch === false) {
      section.appendChild(el("p", "knob-hint", "未启用：批次已关闭，每条消息即时判断"));
    } else if (id === "state" && !vmLinked) {
      section.appendChild(el("p", "knob-hint", `未接入虚拟世界：当前使用固定意愿（${fixed(effective.willingness_default)}）`));
    }
    const summary = knobSummary(id, effective);
    if (summary) section.appendChild(el("p", "knob-hint", summary));

    const applyLevel = (n) => {
      Object.entries(group.values).forEach(([key, values]) => {
        ui.draft[key] = values[n - 1];
      });
      ui.dirty = true;
      renderParams();
    };

    // 保留同步隐藏 range 输入，兼顾读屏/键盘与前端单测契约
    const range = el("input", "sr-only");
    range.type = "range";
    range.min = "1";
    range.max = "5";
    range.step = "1";
    range.value = level || group.level || 3;
    range.setAttribute("aria-label", `${group.title}档位`);
    range.addEventListener("change", () => applyLevel(Number(range.value)));
    section.appendChild(range);

    // 可视化五档分段胶囊按钮
    const seg = el("div", "seg");
    const activeLevel = level || group.level || 3;
    group.names.forEach((name, idx) => {
      const n = idx + 1;
      const btn = el("button", `seg-btn${n === activeLevel ? " is-active" : ""}`, name);
      btn.type = "button";
      btn.addEventListener("click", () => applyLevel(n));
      seg.appendChild(btn);
    });
    section.appendChild(seg);

    box.appendChild(section);
  });
  renderSaveBar();
}

function renderGroupRules() {
  const select = $("group-rule-session");
  const textarea = $("group-rule-text");
  if (!select || !textarea) return;
  const sessions = Array.from(
    new Set([...(ui.status.sessions || []), ...Object.keys(ui.groupRules || {})]),
  ).sort();
  const prev = select.value;
  select.innerHTML = "";
  if (!sessions.length) {
    const empty = document.createElement("option");
    empty.value = "";
    empty.textContent = "暂无群聊记录";
    select.appendChild(empty);
    textarea.value = "";
    textarea.disabled = true;
    return;
  }
  textarea.disabled = false;
  sessions.forEach((umo) => {
    const opt = document.createElement("option");
    opt.value = umo;
    opt.textContent = `${shortSession(umo)}${ui.groupRules[umo] ? " ● 已设群规" : ""}`;
    select.appendChild(opt);
  });
  select.value = sessions.includes(prev) ? prev : sessions[0];
  textarea.value = ui.groupRules[select.value] || "";
}

function paramField(key, label, hint) {
  const field = el("label", "field");
  const head = el("span", "field-head");
  head.appendChild(el("span", "field-name", label));
  head.appendChild(helpDot(hint));
  field.appendChild(head);
  const value = effectiveParam(key);
  const input = el("input");
  if (typeof value === "boolean") {
    input.type = "checkbox";
    input.checked = value;
  } else {
    input.type = "number";
    input.step = Number.isInteger(value) ? "1" : "0.01";
    input.value = value;
  }
  input.dataset.key = key;
  field.appendChild(input);
  input.addEventListener("input", () => {
    ui.draft[key] = input.type === "checkbox" ? input.checked : Number(input.value);
    ui.dirty = true;
    renderSaveBar();
  });
  return field;
}

function renderParams() {
  const box = $("params-form");
  if (box) box.innerHTML = "";
  renderKnobs();
  renderGroupRules();
  const adv = $("advanced-card");
  if (adv) mark(adv, "hidden", !isDevMode());
  if (!isDevMode() || !box) {
    renderSaveBar();
    return;
  }
  DEV_PARAM_GROUPS.forEach((group) => {
    const section = el("section", "param-group");
    const head = el("div", "param-group-head");
    head.appendChild(el("span", "param-group-title", group.title));
    section.appendChild(head);
    const grid = el("div", "params");
    group.items.forEach(([key, label, hint]) => grid.appendChild(paramField(key, label, hint)));
    section.appendChild(grid);
    box.appendChild(section);
  });
  renderSaveBar();
}

function acceptParams(result) {
  ui.params = result.params || {};
  ui.settings = result.settings || {};
  ui.presets = result.presets || {};
  if (result.group_rules && typeof result.group_rules === "object") {
    ui.groupRules = { ...result.group_rules };
  }
  ui.draft = {};
  ui.dirty = false;
}

async function saveParams() {
  const params = { ...ui.draft };
  try {
    const result = await apiPost("params", { params });
    acceptParams(result);
    const date = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    ui.savedAt = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
    renderParams();
    toast("参数已保存并立即生效");
  } catch (error) {
    toast(error.message || "保存失败");
  }
}

async function resetParams() {
  try {
    const params = {};
    Object.values(paramGroups()).forEach((group) => {
      Object.entries(group.values).forEach(([key, values]) => {
        params[key] = values[2];
      });
    });
    const result = await apiPost("params", { params });
    acceptParams(result);
    renderParams();
    toast("已全部恢复为推荐默认档");
  } catch (error) {
    toast(error.message || "恢复失败");
  }
}

async function loadParams() {
  const result = await apiGet("params");
  if (!ui.dirty) {
    const signature =
      JSON.stringify(result.params || {}) +
      JSON.stringify(result.settings || {}) +
      JSON.stringify(result.group_rules || {});
    const changed = signature !== ui.paramsSignature;
    acceptParams(result);
    ui.paramsSignature = signature;
    if (changed) renderParams();
  }
}

/* ==========================================================================
 * 7. 数据加载、交互事件与启动
 * ========================================================================== */

async function loadStatus() {
  ui.status = await apiGet("status");
  renderStatus();
}

async function loadStats() {
  const windowSeconds = $("window") ? $("window").value : 604800;
  const params = { window: windowSeconds, limit: 80 };
  if (ui.session) params.session = ui.session;
  const report = await apiGet("stats", params);
  ui.stats = report;
  renderCards(report);
  const replyLine = Number(effectiveParam("reply_willingness_line")) || 0.1;
  const floor = Number(effectiveParam("willingness_floor")) || 0.2;
  const scored = Number((report.counts || {}).scored || 0);
  if ($("willingness-note")) $("willingness-note").textContent = scored ? `${scored} 条带分` : "";
  if ($("penalty-note")) $("penalty-note").textContent = scored ? `${scored} 条带系数` : "";
  renderChart($("willingness-chart"), report.willingness_dist, {
    thresholds: [
      { value: replyLine, name: "回复线", tone: "mid", note: "少接闲话" },
      { value: floor, name: "插话线", tone: "bad", note: "不主动插嘴" },
    ],
    empty: "当前窗口内没有带意愿的判定记录。",
  });
  renderChart($("penalty-chart"), report.density_penalty_dist, {
    empty: "当前窗口内没有带密度系数的记录。",
    thresholds: [{ value: 0.5, name: "折半", tone: "mid", note: "0.5" }],
  });
  renderNow(report);
  renderFilters();
  renderJudgements();
  ui.refreshedAt = Date.now();
  renderFacts();
}

async function refreshAll() {
  try {
    await Promise.all([loadStatus(), loadParams()]);
    await loadStats();
  } catch (error) {
    toast(error.message || "读取失败");
  }
}

async function control(body) {
  try {
    const result = await apiPost("control", body);
    ui.status = result.status || ui.status;
    if ("proactive_enabled" in body) ui.params.proactive_enabled = ui.status.proactive_enabled;
    renderStatus();
    renderKnobs();
    toast((result.changed || []).join("；") || "已更新");
  } catch (error) {
    toast(error.message || "操作失败");
  }
}

async function saveGroupRule(clear = false) {
  const sel = $("group-rule-session");
  const box = $("group-rule-text");
  if (!sel || !sel.value || !box) return;
  const text = clear ? "" : box.value.trim();
  try {
    const result = await apiPost("params", { group_rules: { [sel.value]: text } });
    acceptParams(result);
    renderGroupRules();
    toast(clear ? "已恢复沿用全局群规" : "分群专属群规已保存");
  } catch (error) {
    toast(error.message || "保存失败");
  }
}

async function exportData() {
  try {
    const params = ui.session ? { session: ui.session } : {};
    await bridge.download("data", params, "intent-router-export.json");
  } catch (error) {
    toast(error.message || "导出失败");
  }
}

async function clearData() {
  if (!window.confirm("清空所有发言记录与判定流水？此操作不可撤销。")) return;
  try {
    await apiPost("data", { clear: true });
    toast("已清空全部记录");
    refreshAll();
  } catch (error) {
    toast(error.message || "清空失败");
  }
}

function setTab(name) {
  ui.tab = name;
  document.querySelectorAll("[role=tab]").forEach((button) => {
    const on = button.dataset.tab === name;
    mark(button, "is-active", on);
    button.setAttribute("aria-selected", on ? "true" : "false");
  });
  ["board", "params", "data"].forEach((key) => {
    mark($(`pane-${key}`), "hidden", key !== name);
  });
  if (name === "board") loadStats();
  if (name === "params") loadParams();
  if (name === "data") loadStatus();
}

function applyTheme(theme) {
  ui.theme = theme === "light" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", ui.theme);
  const button = $("theme-toggle");
  if (button) {
    button.textContent = ui.theme === "dark" ? "☾" : "☀";
    button.setAttribute("title", ui.theme === "dark" ? "切换浅色主题" : "切换深色主题");
  }
}

function boot() {
  $("refresh").addEventListener("click", refreshAll);
  $("window").addEventListener("change", loadStats);
  $("session").addEventListener("change", () => {
    ui.session = $("session").value;
    loadStats();
  });
  $("enable-toggle").addEventListener("change", (e) => control({ enable: e.target.checked }));
  $("proactive-toggle").addEventListener("change", (e) => control({ proactive_enabled: e.target.checked }));
  $("paused-enable").addEventListener("click", () => control({ enable: true }));

  const search = $("search-input");
  if (search) {
    search.addEventListener("input", () => {
      ui.query = search.value;
      renderJudgements();
    });
  }

  $("params-cancel").addEventListener("click", () => {
    ui.draft = {};
    ui.dirty = false;
    renderParams();
  });
  $("params-save").addEventListener("click", saveParams);
  $("params-reset").addEventListener("click", resetParams);

  const grSel = $("group-rule-session");
  if (grSel) {
    grSel.addEventListener("change", () => {
      if ($("group-rule-text")) $("group-rule-text").value = ui.groupRules[grSel.value] || "";
    });
  }
  if ($("group-rule-save")) $("group-rule-save").addEventListener("click", () => saveGroupRule(false));
  if ($("group-rule-clear")) $("group-rule-clear").addEventListener("click", () => saveGroupRule(true));

  $("data-export").addEventListener("click", exportData);
  $("data-prune").addEventListener("click", async () => {
    try {
      const result = await apiPost("data", { prune: true });
      toast(`已清理 ${result.removed || 0} 条过期记录`);
      refreshAll();
    } catch (error) {
      toast(error.message || "清理失败");
    }
  });
  $("data-clear").addEventListener("click", clearData);

  document.querySelectorAll("[role=tab]").forEach((button) => {
    button.addEventListener("click", () => setTab(button.dataset.tab));
  });
  $("theme-toggle").addEventListener("click", () => {
    const next = ui.theme === "dark" ? "light" : "dark";
    try {
      window.localStorage.setItem("router-theme", next);
    } catch (error) {
      /* 隐私模式忽略 */
    }
    applyTheme(next);
  });

  let saved = "";
  try {
    saved = window.localStorage.getItem("router-theme") || "";
  } catch (error) {
    saved = "";
  }
  applyTheme(saved || "dark");
  setTab("board");
  refreshAll();
  window.setInterval(() => {
    if (document.hidden) return;
    loadStatus().catch(() => {});
    loadStats().catch(() => {});
  }, 15000);
}

boot();

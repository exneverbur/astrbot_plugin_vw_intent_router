/** 意图路由看板。
 *
 * 运行在 AstrBot 插件 Page 的 sandbox iframe 里，只能通过 window.AstrBotPluginPage
 * bridge 调插件后端接口（和「虚拟世界」编辑器同一套写法）。
 *
 * 页面分三层，从上到下回答三个问题：
 *   事实条  —— 现在是什么状态（哪一项不正常才上色）
 *   数字    —— 这段时间多少条、怎么判的（主次分明，成本收成一条）
 *   流水    —— 具体是哪一条（一行一条，点开看理由和全部分数）
 *
 * 「参数」是另一块：每组五个档位的滑块 + 一个永远在眼前的保存栏。
 */

const bridge = window.AstrBotPluginPage;

const WINDOW_LABELS = {
  86400: "近 24 小时",
  259200: "近 3 天",
  604800: "近 7 天",
  2592000: "近 30 天",
};

/** 延迟来源：流水里 breakdown.delay_source 的中文说法。 */
const DELAY_SOURCE_LABELS = {
  none: "不需要等",
  willingness: "意愿低的随机小延迟",
  cooldown: "两次开口的最小间隔",
  directed_bypass: "叫到她的，直接回",
  stale: "等过期了，已丢弃",
};

/** 核心参数：按用途分组，每项都有悬停说明（label 后面的 ? 上停一下）。 */
const PARAM_GROUPS = [
  {
    title: "正常回复",
    hint: "她在群里接话的那条路——判断模型说「值得回」时走这里。",
    items: [
      [
        "reply_willingness_line",
        "意愿降级线",
        "她的意愿低于这个值时不会拒绝，只是降低回复概率——**不再排队等待**。默认 0.10。\n" +
          "调高：意愿低时更少接话；调低：更愿意接。",
      ],
      [
        "reply_min_gap_jitter_seconds",
        "低意愿随机延迟（秒）",
        "想让回复别太秒答时用：每次最多随机等 0 ~ 这个值。默认 0 = 不延迟。\n" +
          "叫到她的（directed）不生效；以前那个固定 30 秒的排队延迟已经删掉了。",
      ],
      [
        "reply_cooldown_seconds",
        "两次开口的最小间隔（秒）",
        "同一条会话里，距上一次预计重投时刻至少隔这么久，下一波消息要排到间隔之后再放行。默认 60。\n" +
          "调大：群里刷屏时她更不容易连着回；调 0：不限制。",
      ],
      [
        "stale_message_seconds",
        "过期消息不再硬塞（秒）",
        "等完之后消息已经超过这个年龄：同一会话期间又来了新消息，就丢弃这次放行；\n" +
          "没人接着说话时仍然注入（晚到的回复也比没有强）。默认 15，0 = 不检查。",
      ],
      [
        "reply_delay_max_seconds",
        "一次延迟的上限（秒）",
        "随机小延迟和剩余冷却取较大值，再按这个上限封顶。默认 90，0 = 不限。\n" +
          "调小：最坏情况也能更快开口；调大：更接近「慢慢回」的手感，但一句回复可能等到几分钟。",
      ],
    ],
  },
  {
    title: "主动插嘴",
    hint: "完全没在跟她说话、但确实是个好梗时才考虑。概率故意做得很低，插嘴多了会很吵。",
    items: [
      [
        "base_p",
        "插嘴基础概率",
        "每条「好梗」消息的起始插嘴概率。默认 0.02（2%）。\n" +
          "想让她更爱插话就把它和下面的上限一起调大。",
      ],
      [
        "hard_cap",
        "插嘴概率上限",
        "算法算出来的概率再高也不会超过这个值（还会被密度和熔断继续压）。默认 0.08。",
      ],
      [
        "rare_threshold",
        "插话价值门槛",
        "判断模型给这条消息的「这梗值不值得插一句」分数（0~1）低于它就放弃。默认 0.85。\n" +
          "调低：更容易被逗得插话。",
      ],
      [
        "confidence_threshold",
        "把握门槛",
        "模型对自己判断的自信度低于它就不插嘴。默认 0.90。调低：允许她凭直觉插话。",
      ],
      [
        "willingness_floor",
        "意愿熔断线",
        "她的意愿低于它时插嘴直接归零（只影响插嘴，正常回复不受影响）。默认 0.20。",
      ],
    ],
  },
  {
    title: "密度惩罚",
    hint: "她自己最近说得多不多。这是一段乘在概率上的系数：说得越密，概率越低。",
    items: [
      [
        "penalty_base",
        "密度惩罚底数",
        "每多一份「最近说过话」的加权量，概率就乘一次这个数。默认 0.5：说一次折半。\n" +
          "调小：她收敛得更快、更安静。",
      ],
      [
        "load_penalty_floor",
        "密度惩罚下限",
        "仅为 load_factor 下限，不是最终密度系数下限；指数项仍可把最终值压得很低。默认 0.20。",
      ],
      [
        "load_penalty_slope",
        "群活跃度斜率",
        "拿群本身的热闹程度当分母：群里本来就话多，她同样的发言量罚得就轻。默认 2.0。\n" +
          "调大：对相同 normalized_load 惩罚更重。",
      ],
      [
        "silence_bonus_cap",
        "沉默补偿上限",
        "很久没开口时，给插嘴概率加一点补偿，最多加这个比例。默认 0.10（+10%）。",
      ],
    ],
  },
  {
    title: "时间衰减",
    hint: "「最近」到底算多久：把她的发言按离现在的时间折成权重，越近越重。半衰期 = 过了这么久权重剩一半。",
    items: [
      ["half_life_short", "短半衰期（分钟）", "默认 5：5 分钟前的发言权重只剩一半。"],
      ["half_life_mid", "中半衰期（分钟）", "默认 30。"],
      ["half_life_long", "长半衰期（分钟）", "默认 360（6 小时）。调小：只有刚说的话才算数。"],
      [
        "mix_short",
        "短尺度权重",
        "三档衰减按这个比例混合，三个数之和必须等于 1（不会自动归一化；旧自定义值保持兼容）。默认 0.50。",
      ],
      ["mix_mid", "中尺度权重", "默认 0.30。"],
      ["mix_long", "长尺度权重", "默认 0.20。想让「刚刚说过」更管用，就把短的调大。"],
    ],
  },
  {
    title: "硬熔断",
    hint: "硬性次数上限：在窗口内开口次数到顶就完全不再说话。只挡主动插嘴，别人 @ 她照常回。",
    items: [
      ["breaker_short_count", "熔断：短时间内上限（次）", "默认 2 次。填 0 = 关掉这档。"],
      ["breaker_short_window", "熔断窗口：短（秒）", "上面那档统计多久之内。默认 600 秒（10 分钟）。"],
      ["breaker_mid_count", "熔断：中等时间上限（次）", "默认 5 次。填 0 = 关掉这档。"],
      ["breaker_mid_window", "熔断窗口：中（秒）", "默认 3600 秒（1 小时）。"],
      ["breaker_long_count", "熔断：长时间上限（次）", "默认 12 次。填 0 = 关掉这档。"],
      ["breaker_long_window", "熔断窗口：长（秒）", "默认 86400 秒（24 小时）。"],
    ],
  },
  {
    title: "与虚拟世界的联动",
    hint: "意愿值就是「她现在想不想说话」。装了「虚拟世界」就用她的真实状态，没装就用固定值。",
    items: [
      ["willingness_default", "固定意愿（没装虚拟世界时）", "默认 0.55。0 = 完全不想说，1 = 很想说。"],
      ["vm_timeout", "读意愿超时（秒）", "从虚拟世界取意愿最多等这么久，超时先用固定值顶上，不会卡住消息。默认 0.5。"],
      ["vm_breaker_threshold", "连续失败几次熔断", "连续失败这么多次后，暂时不再去问虚拟世界。默认 5 次。"],
      ["vm_breaker_cooldown", "熔断多久后重试（秒）", "熔断后隔这么久再试一次。默认 60。"],
    ],
  },
  {
    title: "记录",
    hint: "存在 router.db 里的数据能留多久。",
    items: [
      [
        "keep_days",
        "记录保留天数",
        "判定流水（以及她在群里说过的话的记录）保留多久，插件启动时清掉过期的。默认 30 天。\n" +
          "看板上的分布图只统计所选窗口内的数据。",
      ],
    ],
  },
];

const KNOB_HINTS = {
  wait: "普通消息分类前等待；固定模式只有 batch_interval 生效，关闭批次时未启用。首批自适应约最小等待的 1～2 倍，满批可提前；不是端到端 SLA。TTL 应留积压余量。",
  reply: "值得回仍会放行，不抽样拒绝。低意愿延迟和剩余冷却取较大值，再封顶。冷却按预计重投时刻计算；help 优先路径跳过普通冷却。",
  proactive:
    "worth=false 才考虑。只有特别值得她参与的话才考虑插话；通过门槛后仍受意愿、发言密度、次数上限和随机概率约束。普通消息评分通常 0～0.3；四项保守条件均满足才允许 ≥0.85。降低门槛不承诺召回或固定回复率。",
  density: "统计所有被捕获的开口；次数上限只挡额外插话。半衰期影响分子和用户分母，档位并非对所有历史严格单调。",
  state:
    "低于回复线只排队，低于插话线禁止主动插话；等于门槛不触发。不会修改真实意愿或固定意愿，概率仍乘意愿。",
};

const WAIT_ITEMS = [
  ["enable_batch", "批次开关", "关闭后判断等待滑块未启用，保留已保存值。"],
  ["adaptive", "自适应等待", "关闭时仅最长批次等待生效。"],
  ["batch_size", "满批条数", "达到该数量可提前触发，默认 5。"],
  ["interval_min", "最小等待（秒）", "自适应首批等待基线，默认 5。"],
  ["interval_step", "追加等待（秒）", "后续消息随机追加等待，默认 8。"],
  ["batch_interval", "最长批次等待（秒）", "首条入队起等待上限，默认 30；不包括模型和释放延迟。"],
  ["buffer_seconds", "队列 TTL（秒）", "AstrBot 配置键 buffer_age，默认 120；应大于最长等待并留积压余量。"],
];

/** 决策 → 中文名 + 色调。后端 decision 字段就是这些字符串。 */
const DECISION_META = {
  reply: ["放行回复", "good"],
  merged: ["并进上一批", "accent"],
  proactive: ["主动插嘴", "mid"],
  blocked: ["熔断不回", "bad"],
  safety: ["安全拦截", "bad"],
  ignore: ["不值得回", "muted"],
  pending: ["等判定", "muted"],
  direct: ["直接叫到她", "good"],
  out_of_scope: ["不在范围", "muted"],
  no_text: ["没有文字", "muted"],
  noise: ["噪声", "muted"],
};

const SCORE_LABELS = [
  ["reply_score", "值得回"],
  ["rare_interject_score", "插嘴价值"],
  ["confidence", "把握"],
  ["interest_match", "兴趣"],
  ["relevance_to_bot", "相关"],
  ["risk", "风险"],
];

const ui = {
  token: "",
  stats: {},
  status: {},
  params: {},
  settings: {},
  presets: {},
  draft: {},
  dirty: false,
  session: "",
  tab: "board",
  filter: "all",
  open: {},
  savedAt: "",
  refreshedAt: 0,
  paramsSignature: "",
  theme: "dark",
};

/* ---------- 小工具 ---------- */

function $(id) {
  return document.getElementById(id);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

/** 加/去一个 class。测试里的 DOM stub 没有 toggle，所以只走 add/remove。 */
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
  toast._timer = window.setTimeout(() => mark(box, "hidden", true), 3200);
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
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
    date.getMinutes(),
  )}`;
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

/** 参数当前生效值：草稿 > 覆盖设置 > 默认。 */
function effectiveParam(key) {
  if (key in ui.draft) return ui.draft[key];
  if (key in ui.settings) return ui.settings[key];
  return ui.params[key];
}

function paramGroups() {
  return ui.presets && ui.presets.groups ? ui.presets.groups : {};
}

/* ---------- 状态 ---------- */

function batchLine(batch) {
  const info = batch || {};
  if (!info.enabled) return "关（每条立刻判）";
  const span = Number(info.interval || 0);
  const low = Number(info.interval_min || 0);
  const high = Math.min(low * 2, span);
  const step = Number(info.interval_step || 0);
  const adaptive =
    info.adaptive && span > 0
      ? `首条等 ${low}~${high}s，之后每条 +≤${step}s（最多 ${span}s）`
      : `固定等 ${span}s`;
  return `开（攒够 ${info.size} 条或${adaptive}）`;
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
  box.innerHTML = "";

  const pills = [];
  const push = (label, value, tone) => {
    box.appendChild(fact(label, value, tone));
    pills.push(`${label}：${value}`);
  };

  push("判断模型", status.judge_provider_id || "（会话默认）");
  if (provider.breaker_open) {
    push("意愿来源", `VM 熔断中，${formatSeconds(provider.breaker_seconds)}后重试`, "bad");
  } else {
    push("意愿来源", `${provider.mode || "-"} · VM 正常`, "good");
  }
  push("虚拟世界", status.vm_linked ? "已接上" : "没装，用固定意愿", status.vm_linked ? "" : "warn");
  const contextLabel =
    context.source === "vw" ? "VW" : Number(context.message_count) ? `本地 ${context.message_count} 条` : "无现场";
  push("聊天上下文", `${contextLabel}（API ${context.api_version || "-"}）`, context.fallback_reason ? "warn" : "");
  if (context.fallback_reason) push("上下文降级", context.fallback_reason, "warn");
  if (context.truncated) push("上下文", "已截断到上限", "warn");
  push("bot 捕获", `${context.coverage ? context.coverage.bot_sent || "none" : "none"}（流式/非合作发送可能缺失）`);
  push("批量", batchLine(status.batch));
  push("记录", `发言 ${status.storage ? status.storage.speech || 0 : 0} 条 / 判定 ${
    status.storage ? status.storage.judgement || 0 : 0
  } 条`);
  if (provider.last_error) push("最近一次回落", provider.last_error, "warn");

  $("status-line").textContent = pills.join("；");

  const pill = $("health-pill");
  pill.textContent = !status.enable
    ? "已停用"
    : provider.breaker_open
      ? "意愿来源熔断"
      : context.fallback_reason
        ? "上下文降级"
        : "运行中";
  ["good", "warn", "bad"].forEach((tone) => mark(pill, tone, false));
  mark(pill, "good", Boolean(status.enable) && !provider.breaker_open && !context.fallback_reason);
  mark(pill, "warn", Boolean(status.enable) && Boolean(context.fallback_reason) && !provider.breaker_open);
  mark(pill, "bad", !status.enable || Boolean(provider.breaker_open));

  mark($("paused-banner"), "hidden", Boolean(status.enable));

  const at = $("updated-at");
  if (ui.refreshedAt) {
    const date = new Date(ui.refreshedAt);
    const pad = (n) => String(n).padStart(2, "0");
    at.textContent = `更新于 ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  } else {
    at.textContent = "";
  }
}

function renderStatus() {
  const status = ui.status || {};
  $("enable-toggle").checked = Boolean(status.enable);
  $("proactive-toggle").checked = Boolean(status.proactive_enabled);
  renderFacts();

  const storage = status.storage || {};
  $("data-line").textContent = `她说过 ${storage.speech || 0} 次，判定 ${storage.judgement || 0} 条。`;

  const select = $("session");
  const previous = ui.session;
  select.innerHTML = "";
  const all = document.createElement("option");
  all.value = "";
  all.textContent = "全部会话";
  select.appendChild(all);
  (status.sessions || []).forEach((umo) => {
    const option = document.createElement("option");
    option.value = umo;
    option.textContent = umo;
    select.appendChild(option);
  });
  select.value = (status.sessions || []).includes(previous) ? previous : "";
  ui.session = select.value;
}

/* ---------- 数字 ---------- */

function metricCard(label, value, sub, tone) {
  const box = el("div", `metric${tone ? ` tone-${tone}` : ""}`);
  box.appendChild(el("div", "k", label));
  box.appendChild(el("div", "v", value));
  box.appendChild(el("div", "s", sub || ""));
  return box;
}

function renderCards(report) {
  const box = $("cards");
  box.innerHTML = "";
  const counts = report.counts || {};
  const byDecision = counts.by_decision || {};
  const proactive = report.proactive || {};
  const counters = report.counters || {};
  const judged = Number(counts.judged || 0);
  const reply = Number(byDecision.reply || 0);
  const merged = Number(byDecision.merged || 0);
  const proactiveHit = Number(byDecision.proactive || 0);
  const quiet =
    Number(byDecision.blocked || 0) + Number(byDecision.ignore || 0) + Number(byDecision.safety || 0);
  const days = Math.max(1, Math.round(Number(report.window_seconds || 0) / 86400));

  box.appendChild(metricCard("判定条数", judged, `窗口 ${days} 天 · 带分数 ${counts.scored || 0} 条`));
  box.appendChild(metricCard("放行回复", reply, `占判定 ${percent(reply, judged)}`, "good"));
  box.appendChild(metricCard("并进上一批", merged, "同一批里并进上面那次", "accent"));
  box.appendChild(
    metricCard(
      "主动插嘴",
      proactiveHit,
      `候选 ${proactive.candidates || 0} 条 · 命中 ${percent(proactiveHit, proactive.candidates || 0)}`,
      "mid",
    ),
  );
  box.appendChild(metricCard("不值得回", quiet, `熔断 ${byDecision.blocked || 0} · 安全 ${byDecision.safety || 0}`));

  const wide = el("div", "metric wide");
  wide.appendChild(el("div", "k", "这一段的开销"));
  const mini = el("div", "mini");
  const bits = [
    ["判断调用", `${counters.judge_calls || 0} 次`],
    ["失败", `${counters.judge_failed || 0} 次`],
    ["缓存命中", `${counters.cache_hits || 0} 次`],
    ["tokens", `${counters.total_tokens || 0}（入 ${counters.prompt_tokens || 0} / 出 ${
      counters.completion_tokens || 0
    }）`],
    ["人工标记", `${counts.feedback ? counts.feedback.good || 0 : 0} 👍 / ${
      counts.feedback ? counts.feedback.bad || 0 : 0
    } 👎`],
  ];
  bits.forEach(([key, value]) => {
    const item = el("span", "");
    item.appendChild(el("i", "", key));
    item.appendChild(el("b", "", value));
    mini.appendChild(item);
  });
  wide.appendChild(mini);
  box.appendChild(wide);
}

/* ---------- 此刻 ---------- */

function nowRow(label, valueText, ratio, tone) {
  const row = el("div", "now-row");
  row.appendChild(el("span", "k", label));
  const track = el("div", "track");
  const fill = el("i", tone ? tone : "");
  const width = Math.max(0, Math.min(1, Number(ratio) || 0));
  fill.style.width = `${Math.round(width * 100)}%`;
  track.appendChild(fill);
  row.appendChild(track);
  row.appendChild(el("span", "v", valueText));
  return row;
}

function renderNow(report) {
  const box = $("now-body");
  box.innerHTML = "";
  const latest = report.latest || {};
  const judged = Number((report.counts || {}).judged || 0);
  if (!judged || !latest) {
    box.appendChild(
      el(
        "p",
        "empty",
        "还没有判定记录。群里随便说句话，等这一批落定，这里就会出现她当时的状态。",
      ),
    );
    return;
  }
  const replyLine = Number(effectiveParam("reply_willingness_line")) || 0.1;
  const floor = Number(effectiveParam("willingness_floor")) || 0.2;
  const willingness = Number(latest.willingness) || 0;
  const tone = willingness < replyLine ? "tone-bad" : willingness < floor ? "tone-mid" : "tone-good";
  box.appendChild(nowRow("回复意愿", fixed(willingness), willingness, tone));
  const note =
    willingness < replyLine
      ? `低于回复线 ${fixed(replyLine)}：她愿意回，但会排队晚一点`
      : willingness < floor
        ? `过了回复线 ${fixed(replyLine)}，但低于插话线 ${fixed(floor)}：不会主动插嘴`
        : `高于插话线 ${fixed(floor)}：该回的回，插不插嘴另看密度`;
  const noteRow = el("div", "now-note", note);
  box.appendChild(noteRow);

  box.appendChild(nowRow("最近发言量", fixed(latest.weighted_recent_W), Number(latest.weighted_recent_W) / 3, ""));
  box.appendChild(nowRow("群里的负载", fixed(latest.normalized_load), latest.normalized_load, ""));
  if (latest.penalty !== undefined && latest.penalty !== null) {
    // 旧记录（这次升级之前写的）没存系数，如实空着，不要显示成 0.00

    box.appendChild(nowRow("密度系数", fixed(latest.penalty), latest.penalty, latest.penalty < 0.4 ? "tone-mid" : "tone-good"));
  }
  const breakdown = latest.breakdown || {};
  if (breakdown.silence_seconds !== undefined) {
    const silence = el("div", "now-note", `她上一次开口是 ${formatSeconds(breakdown.silence_seconds)}前。`);
    box.appendChild(silence);
  }
}

/* ---------- 分布 ---------- */

function renderChart(container, dist, options) {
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

/* ---------- 流水 ---------- */

function allRows() {
  return (ui.stats || {}).recent || [];
}

function filterRows(rows) {
  const mode = ui.filter;
  if (mode === "all") return rows;
  if (mode === "quiet") return rows.filter((row) => ["blocked", "ignore", "safety"].includes(row.decision));
  if (mode === "marked") return rows.filter((row) => Boolean(row.feedback));
  return rows.filter((row) => row.decision === mode);
}

const FILTERS = [
  ["all", "全部"],
  ["reply", "放行"],
  ["merged", "合并"],
  ["proactive", "插嘴"],
  ["quiet", "没回"],
  ["marked", "已标记"],
];

function renderFilters() {
  const box = $("filters");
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

function countFor(key, rows) {
  if (key === "all") return rows.length;
  if (key === "quiet") return rows.filter((row) => ["blocked", "ignore", "safety"].includes(row.decision)).length;
  if (key === "marked") return rows.filter((row) => Boolean(row.feedback)).length;
  return rows.filter((row) => row.decision === key).length;
}

function fullScoreLine(scores) {
  if (!scores) return "";
  return [
    ["值得回", scores.reply_score],
    ["插嘴价值", scores.rare_interject_score],
    ["把握", scores.confidence],
    ["兴趣", scores.interest_match],
    ["相关", scores.relevance_to_bot],
    ["风险", scores.risk],
  ]
    .map(([name, value]) => `${name} ${fixed(value)}`)
    .join(" · ");
}

function shortSession(umo) {
  const text = String(umo || "");
  if (!text) return "?";
  const parts = text.split("!");
  return parts[parts.length - 1] || text;
}

function scoreLine(scores) {
  if (!scores) return "";
  const parts = [
    ["回", scores.reply_score],
    ["插", scores.rare_interject_score],
    ["信", scores.confidence],
    ["相关", scores.relevance_to_bot],
  ];
  const values = parts.filter(([, value]) => Number(value) > 0);
  // 只放得下三项；其余在展开行与 title 里，这里不留省略号打断阅读。
  return values.slice(0, 3).map(([name, value]) => `${name} ${fixed(value)}`).join(" · ");
}

function detailRow(row) {
  const tr = el("tr", "detail");
  const td = el("td", "");
  td.colSpan = 6;
  const list = el("dl");

  const add = (term, value, className) => {
    list.appendChild(el("dt", "", term));
    const dd = el("dd", className || "", value);
    list.appendChild(dd);
  };

  add("内容", row.text || "（空）", "quote");
  add("理由", row.reason || "（没有写理由）");
  const scores = row.scores || {};
  const scoreText = SCORE_LABELS.filter(([key]) => key in scores)
    .map(([key, label]) => `${label} ${fixed(scores[key])}`)
    .join(" · ");
  add("分数", scoreText || "（没存分数）");
  const breakdown = row.breakdown || {};
  if (breakdown.willingness !== undefined) {
    add(
      "当时的意愿 / 密度",
      `意愿 ${fixed(breakdown.willingness)} · 最近发言 ${fixed(breakdown.weighted_recent)} · 负载 ${fixed(
        breakdown.normalized_load,
      )} · 沉默 ${formatSeconds(breakdown.silence_seconds)}${
        breakdown.penalty !== undefined ? ` · 密度系数 ${fixed(breakdown.penalty)}` : ""
      }`,
    );
  }
  if (Number(breakdown.delay) > 0) {
    // 只有真的等了才多这一行：delay=0 是常态，天天写「延迟 0 秒」只会把卡片撑长
    add(
      "延迟",
      `${formatSeconds(breakdown.delay)}（来源：${
        DELAY_SOURCE_LABELS[breakdown.delay_source] || breakdown.delay_source || "未知"
      }）`,
    );
  }
  if (breakdown.suggested_action) {
    const suggested = DECISION_META[breakdown.suggested_action];
    add(
      "模型的建议",
      `${suggested ? suggested[0] : breakdown.suggested_action}（${breakdown.suggested_action}）${
        breakdown.directed ? " · 这条是叫到她的" : ""
      }`,
    );
  }
  add("记录", `#${row.id} · ${row.umo || ""}`);

  td.appendChild(list);
  tr.appendChild(td);
  return tr;
}

function renderJudgements() {
  const body = $("judgement-body");
  if (!body) return;
  body.innerHTML = "";
  const total = allRows().length;
  $("judgement-note").textContent = total ? `共 ${total} 条 · 最近的在前` : "";
  const rows = filterRows(allRows());
  if (!rows.length) {
    const tr = el("tr");
    const td = el(
      "td",
      "empty",
      allRows().length ? "这个筛选下没有记录，点「全部」看看。" : "还没有判定记录：群里说句话，等这一批落定就有了。",
    );
    td.colSpan = 6;
    tr.appendChild(td);
    body.appendChild(tr);
    $("table-note").textContent = "";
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
    const text = el("td", "cell-text", row.text || "（空）");
    text.setAttribute("title", row.text || "");
    tr.appendChild(text);

    const decisionCell = el("td", "");
    const tag = el("span", `tag${meta[1] === "muted" ? "" : ` ${meta[1]}`}`, meta[0]);
    tag.setAttribute("title", `模型给的决策：${row.decision || "?"}`);
    decisionCell.appendChild(tag);
    if (Number(row.probability) > 0) {
      decisionCell.appendChild(el("span", "faint", ` ${fixed(row.probability)}`));
    }
    tr.appendChild(decisionCell);

    const scoreCell = el("td", "cell-score", scoreLine(row.scores) || "-");
    scoreCell.title = fullScoreLine(row.scores);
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

  $("table-note").textContent = `显示 ${rows.length} / ${total} 条，最近的在前（窗口 ${
    WINDOW_LABELS[Number(($("window") || {}).value)] || ""
  }）。点一行展开理由和全部分数。`;
}

async function sendFeedback(id, value) {
  try {
    await apiPost("feedback", { id, value });
    toast("已记下，统计里的「误触发」会跟着变");
    loadStats();
  } catch (error) {
    toast(error.message || "标记失败");
  }
}

/* ---------- 参数 ---------- */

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
    mark($("tab-dirty"), "hidden", false);
  });
  return field;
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
  mark($("savebar"), "is-dirty", count > 0);
  const save = $("params-save");
  if (save) {
    save.disabled = count === 0;
    save.textContent = count ? `保存参数（${count}）` : "保存参数";
  }
  const cancel = $("params-cancel");
  if (cancel) cancel.disabled = count === 0;
  // 「恢复默认」即使这一轮没改也要能点：当前值可能是上次保存的，不等于默认档。
  mark($("tab-dirty"), "hidden", count === 0);
}

function renderKnobs() {
  const box = $("knobs-form");
  box.innerHTML = "";
  const effective = { ...ui.params, ...ui.settings, ...ui.draft };
  Object.entries(paramGroups()).forEach(([id, group]) => {
    const section = el("section", "knob");
    const head = el("div", "knob-head");
    head.appendChild(el("span", "knob-title", group.title));
    const level = [1, 2, 3, 4, 5].find((n) =>
      Object.entries(group.values).every(([key, values]) => effective[key] === values[n - 1]),
    );
    head.appendChild(
      el(
        "span",
        `badge ${level ? "badge-good" : "badge-warn"}`,
        level ? `第 ${level} 档 · ${group.names[level - 1]}` : "自定义（手动调过数值）",
      ),
    );
    head.appendChild(helpDot(KNOB_HINTS[id]));
    section.appendChild(head);

    // 状态一行：说清这一组现在是不是真的在生效
    let stateLine = "";
    if (id === "wait") {
      stateLine = !effective.enable_batch
        ? "未启用：批次已关闭，这些等待参数现在不起作用"
        : effective.adaptive
          ? "自适应：三个等待参数都在生效"
          : "固定模式：只有「最长批次等待」生效";
    } else if (id === "state") {
      const linked = ui.status.vm_linked && ["auto", "vm"].includes((ui.status.willingness_provider || {}).mode || "auto");
      stateLine = linked
        ? `意愿来源：虚拟世界（超时/未启用时回退固定值 ${effective.willingness_default}）`
        : `意愿来源：${
            (ui.status.willingness_provider || {}).mode === "heuristic" ? "启发式（深夜降低）" : "固定"
          } ${effective.willingness_default}；低于回复线 ${effective.reply_willingness_line} 只排队`;
    }
    if (stateLine) section.appendChild(el("p", "knob-hint", stateLine));
    section.appendChild(el("p", "knob-hint", KNOB_HINTS[id]));

    const slider = el("div", "slider");
    const input = el("input");
    input.type = "range";
    input.min = "1";
    input.max = "5";
    input.step = "1";
    input.value = level || group.level || 3;
    input.setAttribute("aria-label", `${group.title}档位`);
    input.addEventListener("change", () => {
      const n = Number(input.value);
      Object.entries(group.values).forEach(([key, values]) => {
        ui.draft[key] = values[n - 1];
      });
      ui.dirty = true;
      renderParams();
    });
    slider.appendChild(input);

    const ticks = el("div", "ticks");
    const current = level || group.level || 3;
    group.names.forEach((name, index) => {
      ticks.appendChild(el("span", index + 1 === current ? "tick on" : "tick", name));
    });
    slider.appendChild(ticks);
    section.appendChild(slider);

    const values = el("details", "knob-values");
    values.appendChild(el("summary", "", "这档对应哪些参数值"));
    values.appendChild(
      el(
        "p",
        "mono",
        Object.keys(group.values)
          .map((key) => `${key} = ${effective[key]}`)
          .join("　"),
      ),
    );
    section.appendChild(values);

    box.appendChild(section);
  });
  renderSaveBar();
}

function renderParams() {
  const box = $("params-form");
  box.innerHTML = "";
  renderKnobs();
  [
    {
      title: "聊天上下文（与意愿独立）",
      items: [
        ["use_virtual_world_context", "优先读取VW", "仅精确当前会话；失败回本地"],
        ["context_timeout", "读取总超时（秒）", "0.05至5秒，默认0.5"],
        ["context_len", "历史条数", "0关闭历史；最多80条"],
      ],
    },
    { title: "批次高级设置", items: WAIT_ITEMS },
    ...PARAM_GROUPS,
  ].forEach((group) => {
    const section = el("section", "param-group");
    const head = el("div", "param-group-head");
    head.appendChild(el("span", "param-group-title", group.title));
    if (group.hint) head.appendChild(helpDot(group.hint));
    section.appendChild(head);
    const grid = el("div", "params");
    group.items.forEach(([key, label, hint]) => {
      grid.appendChild(paramField(key, label, hint));
    });
    section.appendChild(grid);
    box.appendChild(section);
  });
  renderSaveBar();
}

function acceptParams(result) {
  ui.params = result.params || {};
  ui.settings = result.settings || {};
  ui.presets = result.presets || {};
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
    toast("参数已保存并生效，不用重载插件");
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
    toast("五个滑块已回到第 3 档（第 3 档是当前默认）");
  } catch (error) {
    toast(error.message || "恢复失败");
  }
}

async function loadParams() {
  const result = await apiGet("params");
  if (!ui.dirty) {
    const signature = JSON.stringify(result.params || {}) + JSON.stringify(result.settings || {});
    const changed = signature !== ui.paramsSignature;
    acceptParams(result);
    ui.paramsSignature = signature;
    if (changed) renderParams();
  }
}

/* ---------- 加载 ---------- */

async function loadStatus() {
  ui.status = await apiGet("status");
  renderStatus();
}

async function loadStats() {
  const windowSeconds = $("window").value;
  const params = { window: windowSeconds, limit: 80 };
  if (ui.session) params.session = ui.session;
  const report = await apiGet("stats", params);
  ui.stats = report;
  renderCards(report);
  const replyLine = Number(effectiveParam("reply_willingness_line")) || 0.1;
  const floor = Number(effectiveParam("willingness_floor")) || 0.2;
  const judged = Number((report.counts || {}).scored || 0);
  $("willingness-note").textContent = judged ? `${judged} 条带分数` : "";
  $("penalty-note").textContent = judged ? `${judged} 条带系数` : "";
  renderChart($("willingness-chart"), report.willingness_dist, {
    thresholds: [
      { value: replyLine, name: "回复线", tone: "mid", note: "低于它只排队" },
      { value: floor, name: "插话线", tone: "bad", note: "低于它不插嘴" },
    ],
    empty: "这段窗口里没有判定记录：换个更长的窗口，或者等群里说句话。",
  });
  renderChart($("penalty-chart"), report.density_penalty_dist, {
    tone: "",
    empty: "这段时间没有带密度系数的记录（越接近 1 越松，越接近 0 说明她说得太密）。",
    thresholds: [
      { value: 0.5, name: "折半", tone: "mid", note: "系数 0.5" },
    ],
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

/* ---------- 操作 ---------- */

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

async function exportData() {
  try {
    const params = ui.session ? { session: ui.session } : {};
    await bridge.download("data", params, "intent-router-export.json");
  } catch (error) {
    toast(error.message || "导出失败");
  }
}

async function clearData() {
  if (!window.confirm("清空所有发言记录与判定流水？这个不能撤销。")) return;
  try {
    await apiPost("data", { clear: true });
    toast("已清空");
    refreshAll();
  } catch (error) {
    toast(error.message || "清空失败");
  }
}

/* ---------- 分区 / 主题 ---------- */

function setTab(name) {
  ui.tab = name;
  const buttons = document.querySelectorAll("[role=tab]");
  buttons.forEach((button) => {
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
    button.setAttribute("title", ui.theme === "dark" ? "切到浅色" : "切到深色");
  }
}

function boot() {
  $("refresh").addEventListener("click", refreshAll);
  $("window").addEventListener("change", loadStats);
  $("session").addEventListener("change", () => {
    ui.session = $("session").value;
    loadStats();
  });
  $("enable-toggle").addEventListener("change", (event) => control({ enable: event.target.checked }));
  $("proactive-toggle").addEventListener("change", (event) =>
    control({ proactive_enabled: event.target.checked }),
  );
  $("paused-enable").addEventListener("click", () => control({ enable: true }));
  $("params-cancel").addEventListener("click", () => {
    ui.draft = {};
    ui.dirty = false;
    renderParams();
  });
  $("params-save").addEventListener("click", saveParams);
  $("params-reset").addEventListener("click", resetParams);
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
      /* 隐私模式下存不了就算了，只影响下次打开 */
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

"""离散手感模板；模板元数据不参与运行配置加载。"""
from __future__ import annotations

import json
import math
import os
import shutil
import tempfile
from dataclasses import asdict, replace
from pathlib import Path

from .config import Settings, Tunable

PRESET_VERSION = 1
GROUPS = {
    "wait": {"title": "攒话等待", "names": ["快判", "稍快", "当前默认", "多等", "慢判"], "values": {
        "interval_min": [1, 2, 3, 5, 8], "interval_step": [2, 3, 4, 6, 8], "batch_interval": [10, 15, 20, 30, 45]}},
    "reply": {"title": "接话间隔", "names": ["紧凑", "稍快", "当前默认", "慢回", "很慢"], "values": {
        "reply_cooldown_seconds": [0, 20, 60, 90, 120], "reply_min_gap_jitter_seconds": [0.0, 0.0, 0.0, 1.5, 3.0], "reply_delay_max_seconds": [5, 30, 90, 120, 180]}},
    "proactive": {"title": "主动插梗", "names": ["很少", "少", "当前默认", "偶尔", "较积极"], "values": {
        "base_p": [.005, .01, .02, .04, .08], "hard_cap": [.02, .04, .08, .10, .15], "rare_threshold": [.95, .90, .85, .80, .75], "confidence_threshold": [.97, .95, .90, .87, .85]}},
    "density": {"title": "话多收敛", "names": ["轻", "较轻", "当前默认", "较强", "强"], "values": {
        "penalty_base": [.8, .65, .5, .4, .3], "load_penalty_floor": [.5, .35, .2, .15, .1], "load_penalty_slope": [1, 1.5, 2, 2.5, 3],
        "half_life_short": [2, 3.5, 5, 7.5, 10], "half_life_mid": [10, 20, 30, 45, 60], "half_life_long": [120, 240, 360, 540, 720],
        "breaker_short_count": [6, 4, 2, 2, 1], "breaker_mid_count": [15, 10, 5, 4, 3], "breaker_long_count": [36, 24, 12, 9, 6]}},
    "state": {"title": "状态影响", "names": ["轻", "较轻", "当前默认", "较强", "强"], "values": {
        "reply_willingness_line": [0, .05, .10, .20, .35], "willingness_floor": [0, .10, .20, .30, .45]}},
}
WAIT_FIELDS = {"interval_min", "interval_step", "batch_interval", "enable_batch", "adaptive", "batch_size", "buffer_seconds", "use_virtual_world_context", "context_timeout", "context_len"}


def expand(group: str, level: int) -> dict:
    if group not in GROUPS or type(level) is not int or not 1 <= level <= 5:
        raise ValueError("档位必须为 1..5 整数，分组必须存在")
    return {key: values[level - 1] for key, values in GROUPS[group]["values"].items()}


def describe(settings: Settings, tunable: Tunable) -> dict:
    effective = {**asdict(tunable), **{k: getattr(settings, k) for k in WAIT_FIELDS}}
    result = {}
    for key, group in GROUPS.items():
        level = next((n for n in range(1, 6) if all(effective[k] == v for k, v in expand(key, n).items())), None)
        result[key] = {**group, "level": level}
    return {"preset_version": PRESET_VERSION, "groups": result}


def validate(settings: Settings, tunable: Tunable, incoming: dict) -> tuple[Settings, Tunable]:
    known = set(asdict(tunable)) | WAIT_FIELDS
    if set(incoming) - known:
        raise ValueError("未知参数：" + ", ".join(sorted(set(incoming) - known)))
    for key, value in incoming.items():
        if isinstance(getattr(settings if key in WAIT_FIELDS else tunable, key), bool):
            if type(value) is not bool:
                raise ValueError(key + " 必须为布尔值")
        elif isinstance(value, bool) or not isinstance(value, (float, int)) or not math.isfinite(value):
            raise ValueError(key + " 必须为有限数字")
    candidate = replace(tunable, **{k: v for k, v in incoming.items() if k not in WAIT_FIELDS})
    normalized = candidate.normalized()
    if any(getattr(candidate, k) != getattr(normalized, k) for k in incoming if k not in WAIT_FIELDS):
        raise ValueError("参数超出合法范围")
    if set(incoming) & {"mix_short", "mix_mid", "mix_long"} and not math.isclose(candidate.mix_short + candidate.mix_mid + candidate.mix_long, 1, abs_tol=1e-9):
        raise ValueError("三个衰减权重之和必须为 1；不会自动归一化")
    wait = replace(settings, **{k: v for k, v in incoming.items() if k in WAIT_FIELDS})
    if wait.interval_min < 0 or wait.interval_step < 0 or wait.batch_interval < 1 or wait.buffer_seconds < 10 or wait.batch_size < 1 or int(wait.batch_size) != wait.batch_size:
        raise ValueError("批次时间必须合法，批次大小必须为正整数")
    if not 0.05 <= wait.context_timeout <= 5.0 or not 0 <= wait.context_len <= 80 or int(wait.context_len) != wait.context_len:
        raise ValueError("上下文超时必须为0.05..5秒，条数为0..80整数")
    return wait, normalized


class EffectiveStore:
    """原子保存两个来源的有效值；不触碰用户 AstrBot 策略配置。"""
    def __init__(self, path: Path, legacy: Path):
        self.path, self.legacy = Path(path), Path(legacy)
        self.settings_patch = {}
        self.group_rules: dict[str, str] = {}
        self.load_error = ""

    def load(self, settings: Settings, tunable: Tunable) -> tuple[Settings, Tunable]:
        if not self.path.exists():
            return settings, tunable
        try:
            raw = json.loads(self.path.read_text("utf-8"))
            if not isinstance(raw, dict) or not isinstance(raw.get("settings", {}), dict) or not isinstance(raw.get("tunable", {}), dict):
                raise ValueError("配置必须为对象")
            # 只加载具体值，不套用 positions/templates。缺项沿用来源默认。
            saved = {k: v for k, v in raw.get("settings", {}).items() if k in WAIT_FIELDS}
            wait, _ = validate(settings, tunable, saved)
            values = {k: v for k, v in raw.get("tunable", {}).items() if k in asdict(tunable)}
            for key, value in values.items():
                if isinstance(getattr(tunable, key), bool):
                    if type(value) is not bool:
                        raise ValueError(key + " 必须为布尔值")
                elif isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
                    raise ValueError(key + " 必须为有限数字")
            raw_rules = raw.get("group_rules", {})
            if isinstance(raw_rules, dict):
                self.group_rules = {
                    str(k): str(v).strip()[:1000]
                    for k, v in raw_rules.items()
                    if str(k).strip() and str(v or "").strip()
                }
            self.settings_patch = saved
            return wait, replace(tunable, **values).normalized()
        except (OSError, ValueError, TypeError, OverflowError) as exc:
            self.load_error = str(exc)
            return settings, tunable

    def save(self, settings: Settings, tunable: Tunable, incoming: dict | None = None, *, group_rules: dict[str, str] | None = None) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        backup = self.legacy.with_name("overrides.pre-handfeel-v1.json")
        if self.legacy.exists() and not backup.exists():
            shutil.copy2(self.legacy, backup)
        patch = {**self.settings_patch, **{k: getattr(settings, k) for k in (incoming or {}) if k in WAIT_FIELDS}}
        next_rules = dict(self.group_rules)
        if isinstance(group_rules, dict):
            for k, v in group_rules.items():
                key = str(k).strip()
                if not key:
                    continue
                val = str(v or "").strip()[:1000]
                if val:
                    next_rules[key] = val
                else:
                    next_rules.pop(key, None)
        if self.load_error and self.path.exists():
            corrupt_backup = self.path.with_suffix(".invalid-backup.json")
            if not corrupt_backup.exists():
                shutil.copy2(self.path, corrupt_backup)
        raw = {"preset_version": PRESET_VERSION, "positions": {k: v["level"] for k, v in describe(settings, tunable)["groups"].items()},
               "settings": patch, "tunable": asdict(tunable), "group_rules": next_rules}
        fd, name = tempfile.mkstemp(prefix=self.path.name + ".", suffix=".tmp", dir=self.path.parent)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                json.dump(raw, stream, ensure_ascii=False, indent=2)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(name, self.path)
            self.settings_patch = patch
            self.group_rules = next_rules
            self.load_error = ""
        finally:
            if os.path.exists(name):
                os.unlink(name)

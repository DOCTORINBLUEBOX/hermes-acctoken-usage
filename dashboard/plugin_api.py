"""ACCTOKEN 用量后端 —— 挂在 /api/plugins/acctoken-usage/ 下。

数据来源：
  1. 平台 API（精确）：/v1/dashboard/billing/subscription + /v1/dashboard/billing/usage
     返回总额度与累计已用（美分），两者相减 = 可用额度。
  2. 本地快照：每次刷新把累计已用写进 snapshots.json，用差分算「今日」「近 7 天」花费。
  3. Hermes state.db：session_model_usage 表按天/模型聚合 token，配合 /api/pricing
     的价格表估算「按模型」花费（仅含 Hermes 自己的调用，标注为估算）。
"""

from __future__ import annotations

import json
import os
import sqlite3
import time
import urllib.request
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any

from fastapi import APIRouter

router = APIRouter()

BASE_URL = "https://www.acctoken.com"
KEY_ENV = "HERMES_CUSTOM_ACCTOKEN_API_KEY"
DATA_SUBDIR = "plugin-data/acctoken-usage"
SNAPSHOT_FILE = "snapshots.json"
PRICING_FILE = "pricing.json"
PRICING_TTL = 24 * 3600
WEEKDAYS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]


# ---------------------------------------------------------------------------
# paths / config
# ---------------------------------------------------------------------------
def _home() -> Path:
    return Path(os.environ.get("HERMES_HOME") or (Path.home() / ".hermes"))


def _data_dir() -> Path:
    d = _home() / DATA_SUBDIR
    d.mkdir(parents=True, exist_ok=True)
    return d


def _api_key() -> str | None:
    key = os.environ.get(KEY_ENV)
    if key and key.strip():
        return key.strip()
    env_file = _home() / ".env"
    try:
        for line in env_file.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = line.strip()
            if line.startswith(KEY_ENV + "="):
                value = line.split("=", 1)[1].strip().strip('"').strip("'")
                if value:
                    return value
    except OSError:
        pass
    return None


# ---------------------------------------------------------------------------
# HTTP
# ---------------------------------------------------------------------------
def _fetch_json(path: str, key: str, timeout: float = 15.0) -> Any:
    """GET 一个 JSON。用 http.client 而不是 urllib：在 Hermes 的插件宿主里
    urllib.urlopen 会被拦成 Connection refused（http.client 直连正常）。"""
    import http.client

    conn = http.client.HTTPSConnection("www.acctoken.com", 443, timeout=timeout)
    try:
        conn.request(
            "GET",
            path,
            headers={
                "Authorization": f"Bearer {key}",
                "Accept": "application/json",
                "User-Agent": "hermes-acctoken-usage/1.0",
            },
        )
        resp = conn.getresponse()
        body = resp.read()
        if resp.status >= 400:
            raise RuntimeError(f"HTTP {resp.status}: {body[:200].decode('utf-8', 'replace')}")
        return json.loads(body.decode("utf-8"))
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# snapshots (daily used-amount deltas)
# ---------------------------------------------------------------------------
def _load_snapshots() -> dict:
    path = _data_dir() / SNAPSHOT_FILE
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict) and isinstance(data.get("days"), dict):
            return data
    except (OSError, ValueError):
        pass
    return {"days": {}, "points": []}


def _save_snapshots(snaps: dict) -> None:
    path = _data_dir() / SNAPSHOT_FILE
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(snaps, ensure_ascii=False), encoding="utf-8")
    tmp.replace(path)


def _record_snapshot(snaps: dict, used: float) -> None:
    """把当前累计已用记进今天的区间，并追加一个时间点。"""
    now = time.time()
    today = date.today().isoformat()
    day = snaps["days"].get(today)
    if not day:
        day = {"first": used, "last": used, "ts": now, "first_ts": now}
        snaps["days"][today] = day
    day.setdefault("first_ts", day.get("ts", now))
    day["last"] = used
    day["ts"] = now

    points = snaps.setdefault("points", [])
    points.append([round(now), round(used, 4)])
    if len(points) > 4000:
        snaps["points"] = points[-2000:]

    cutoff = (date.today() - timedelta(days=60)).isoformat()
    snaps["days"] = {k: v for k, v in snaps["days"].items() if k >= cutoff}


# ---------------------------------------------------------------------------
# pricing
# ---------------------------------------------------------------------------
def _load_pricing(key: str) -> dict:
    cache = _data_dir() / PRICING_FILE
    if cache.exists() and time.time() - cache.stat().st_mtime < PRICING_TTL:
        try:
            data = json.loads(cache.read_text(encoding="utf-8"))
            if isinstance(data, dict) and data:
                return data
        except (OSError, ValueError):
            pass

    raw = _fetch_json("/api/pricing", key, timeout=20.0)
    items = raw.get("data") if isinstance(raw, dict) else None
    prices: dict[str, dict] = {}
    for item in items or []:
        name = item.get("model_name")
        if not name:
            continue
        try:
            official_in = float(item.get("official_input_price") or 0)
            ratio = float(item.get("model_ratio") or 0)
            comp = float(item.get("completion_ratio") or 0) or 4.0
        except (TypeError, ValueError):
            continue
        # official_input_price 是官方牌价（元/百万 token），model_ratio 是本站折扣
        # 峰时价 = 官方价 × 折扣；谷时价 = 峰时价的一半（DeepSeek 峰谷计价）。
        peak_in = official_in * ratio
        if peak_in <= 0:
            continue
        prices[name] = {
            "peak_input": peak_in,
            "peak_output": peak_in * comp,
            "peak_cache": peak_in * 0.02,
        }
    if prices:
        cache.write_text(json.dumps(prices, ensure_ascii=False), encoding="utf-8")
    return prices


def _price_for(prices: dict, model: str) -> dict | None:
    if model in prices:
        return prices[model]
    # 常见别名回退
    aliases = {
        "deepseek-flash": "deepseek-v4.1-flash",
        "deepseek-v4-flash": "deepseek-v4-flash",
    }
    alias = aliases.get(model)
    if alias and alias in prices:
        return prices[alias]
    # 前缀匹配（deepseek-v4.1-flash-1214 之类）
    for name in prices:
        if model.startswith(name) or name.startswith(model):
            return prices[name]
    return None


def _is_peak(ts: float) -> bool:
    dt = datetime.fromtimestamp(ts)
    if dt.weekday() >= 5:
        return False
    return (9 <= dt.hour < 12) or (14 <= dt.hour < 18)


def _cost(prices: dict, model: str, inp: int, out: int, cache: int, peak: bool) -> float:
    p = _price_for(prices, model)
    if not p:
        return 0.0
    factor = 1.0 if peak else 0.5
    return (inp * p["peak_input"] + out * p["peak_output"] + cache * p["peak_cache"]) * factor / 1_000_000


# ---------------------------------------------------------------------------
# local Hermes usage (state.db)
# ---------------------------------------------------------------------------
def _local_usage(days: int = 30) -> dict[str, dict]:
    """按天聚合 Hermes 本地用量：{date: {cost, tokens, calls, models: {model: {...}}}}"""
    db = _home() / "state.db"
    if not db.exists():
        return {}
    since = time.time() - days * 86400
    out: dict[str, dict] = {}
    try:
        con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
        try:
            rows = con.execute(
                """
                SELECT date(last_seen, 'unixepoch', 'localtime') AS d,
                       model,
                       SUM(api_call_count),
                       SUM(input_tokens),
                       SUM(output_tokens),
                       SUM(cache_read_tokens),
                       AVG(last_seen)
                FROM session_model_usage
                WHERE last_seen >= ?
                GROUP BY d, model
                """,
                (since,),
            ).fetchall()
        finally:
            con.close()
    except sqlite3.Error:
        return {}

    for d, model, calls, inp, outp, cache, avg_ts in rows:
        if not d:
            continue
        inp, outp, cache = int(inp or 0), int(outp or 0), int(cache or 0)
        calls = int(calls or 0)
        tokens = inp + outp + cache
        peak = _is_peak(float(avg_ts or 0))
        entry = out.setdefault(d, {"tokens": 0, "calls": 0, "cost": 0.0, "models": {}})
        entry["tokens"] += tokens
        entry["calls"] += calls
        entry["models"].setdefault(model, {"tokens": 0, "calls": 0, "raw": []})
        entry["models"][model]["tokens"] += tokens
        entry["models"][model]["calls"] += calls
        entry["models"][model]["raw"].append((inp, outp, cache, peak))
    return out


def _local_costs(local: dict[str, dict], prices: dict) -> None:
    """给 _local_usage 的结果补上估算费用（原地修改）。"""
    for day in local.values():
        day_cost = 0.0
        for model, m in day["models"].items():
            cost = sum(_cost(prices, model, inp, outp, cache, peak) for inp, outp, cache, peak in m.pop("raw"))
            m["cost"] = round(cost, 4)
            day_cost += cost
        day["cost"] = round(day_cost, 4)


# ---------------------------------------------------------------------------
# summary
# ---------------------------------------------------------------------------
def build_summary() -> dict:
    key = _api_key()
    if not key:
        return {"ok": False, "error": f"缺少 API key（{KEY_ENV}）"}

    try:
        sub = _fetch_json("/v1/dashboard/billing/subscription", key)
        usage = _fetch_json("/v1/dashboard/billing/usage", key)
    except Exception as exc:  # noqa: BLE001 - 网络错误直接回报给前端
        import socket

        detail = str(exc)
        try:
            ips = sorted({ai[4][0] for ai in socket.getaddrinfo("www.acctoken.com", 443, proto=socket.IPPROTO_TCP)})
            detail += f" | dns={ips}"
        except Exception as dns_exc:  # noqa: BLE001
            detail += f" | dns-error={dns_exc}"
        proxies = {k: v for k, v in os.environ.items() if "proxy" in k.lower()}
        if proxies:
            detail += f" | env-proxy={proxies}"
        return {"ok": False, "error": f"请求 ACCTOKEN 失败：{detail}"}

    limit = float(sub.get("hard_limit_usd") or 0)
    used = float(usage.get("total_usage") or 0) / 100.0
    balance = round(limit - used, 4)

    snaps = _load_snapshots()
    _record_snapshot(snaps, used)
    _save_snapshots(snaps)

    try:
        prices = _load_pricing(key)
    except Exception:  # noqa: BLE001
        prices = {}

    local = _local_usage()
    if prices:
        _local_costs(local, prices)

    today_iso = date.today().isoformat()
    week_days: list[dict] = []
    today_info: dict = {"date": today_iso, "cost": None, "source": "none"}

    for offset in range(6, -1, -1):
        d = (date.today() - timedelta(days=offset)).isoformat()
        day_snap = snaps["days"].get(d)
        local_day = local.get(d)
        est = local_day["cost"] if local_day else None

        cost: float | None = None
        source = "none"
        if d == today_iso:
            # 今天：只有快照从当天 00:30 之前开始才算全天精确；否则优先本地估算
            snap_cost = None
            snap_since = None
            snap_full_day = False
            if day_snap and day_snap.get("first") is not None:
                snap_cost = round(max(0.0, used - float(day_snap["first"])), 4)
                first_ts = float(day_snap.get("first_ts") or day_snap.get("ts") or 0)
                day_start = time.mktime(datetime.fromisoformat(d).timetuple())
                snap_full_day = first_ts > 0 and (first_ts - day_start) <= 1800
                snap_since = datetime.fromtimestamp(first_ts).strftime("%H:%M") if first_ts else None

            if snap_cost is not None and snap_full_day:
                cost, source = snap_cost, "snapshot"
            elif est is not None:
                cost, source = round(est, 4), "estimate"
            elif snap_cost is not None:
                cost, source = snap_cost, "snapshot"
            today_info = {
                "date": d,
                "cost": cost,
                "source": source,
                "snapshot_cost": snap_cost,
                "snapshot_since": snap_since,
                "estimate": round(est, 4) if est is not None else None,
                "calls": local_day["calls"] if local_day else 0,
                "tokens": local_day["tokens"] if local_day else 0,
            }
        else:
            if day_snap and day_snap.get("first") is not None and day_snap.get("last") is not None:
                cost = round(max(0.0, float(day_snap["last"]) - float(day_snap["first"])), 4)
                source = "snapshot"
            elif est is not None:
                cost = round(est, 4)
                source = "estimate"

        week_days.append({
            "date": d,
            "label": WEEKDAYS[date.fromisoformat(d).weekday()],
            "day": date.fromisoformat(d).day,
            "cost": cost,
            "source": source,
        })

    known = [x["cost"] for x in week_days if x["cost"] is not None]
    week_cost = round(sum(known), 4) if known else None
    covered = len(known)
    avg_daily = round(week_cost / covered, 4) if week_cost and covered else None
    days_left = int(balance / avg_daily) if avg_daily and avg_daily > 0 and covered >= 4 else None

    # 按模型：近 7 天（本地估算，仅 Hermes 自己的调用）
    model_agg: dict[str, dict] = {}
    for offset in range(7):
        d = (date.today() - timedelta(days=offset)).isoformat()
        local_day = local.get(d)
        if not local_day:
            continue
        for model, m in local_day["models"].items():
            agg = model_agg.setdefault(model, {"model": model, "cost": 0.0, "tokens": 0, "calls": 0})
            agg["cost"] += m.get("cost", 0.0)
            agg["tokens"] += m["tokens"]
            agg["calls"] += m["calls"]
    models = sorted(model_agg.values(), key=lambda x: x["cost"], reverse=True)
    total_model_cost = sum(m["cost"] for m in models) or 0
    for m in models:
        m["cost"] = round(m["cost"], 4)
        m["share"] = round(m["cost"] / total_model_cost, 4) if total_model_cost else 0

    return {
        "ok": True,
        "updated_at": int(time.time()),
        "currency": "CNY",
        "balance": round(balance, 2),
        "limit": round(limit, 2),
        "used": round(used, 2),
        "today": today_info,
        "week": {"cost": week_cost, "covered_days": covered, "days": week_days},
        "avg_daily": avg_daily,
        "days_left": days_left,
        "models": models,
    }


@router.get("/summary")
async def summary() -> dict:
    return build_summary()


@router.get("/health")
async def health() -> dict:
    return {"ok": True, "key_present": bool(_api_key())}

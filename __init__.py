"""ACCTOKEN 用量插件（Hermes SDK）。

给 agent 提供 ``acctoken_usage`` 工具，直接复用 dashboard 后端的 ``build_summary()``。
"""

from __future__ import annotations

import importlib.util
import os
import socket
import sys
import urllib.request
from pathlib import Path

from hermes_sdk import Plugin, ToolCall

plugin = Plugin()

_API_MODULE = None


def _api():
    global _API_MODULE
    if _API_MODULE is None:
        path = Path(__file__).resolve().parent / "dashboard" / "plugin_api.py"
        name = "acctoken_usage_plugin_api"
        spec = importlib.util.spec_from_file_location(name, path)
        if spec is None or spec.loader is None:
            raise ImportError(f"无法加载 {path}")
        module = importlib.util.module_from_spec(spec)
        sys.modules[name] = module
        spec.loader.exec_module(module)
        _API_MODULE = module
    return _API_MODULE


def _diagnose() -> dict:
    out: dict = {}
    try:
        out["proxies"] = urllib.request.getproxies()
    except Exception as exc:  # noqa: BLE001
        out["proxies"] = f"err: {exc}"
    out["env_proxy"] = {k: v for k, v in os.environ.items() if "proxy" in k.lower()}
    try:
        with socket.create_connection(("www.acctoken.com", 443), timeout=8):
            out["tcp"] = "ok"
    except Exception as exc:  # noqa: BLE001
        out["tcp"] = f"err: {exc}"
    try:
        opener = urllib.request._opener  # type: ignore[attr-defined]
        out["handlers"] = [type(h).__name__ for h in opener.handlers] if opener else None
    except Exception as exc:  # noqa: BLE001
        out["handlers"] = f"err: {exc}"
    try:
        import http.client

        conn = http.client.HTTPSConnection("www.acctoken.com", 443, timeout=10)
        conn.request("GET", "/api/status")
        out["http_client"] = conn.getresponse().status
        conn.close()
    except Exception as exc:  # noqa: BLE001
        out["http_client"] = f"err: {exc}"
    return out


@plugin.tool(
    summary="查看 ACCTOKEN 中转站余额与用量",
    emoji="💳",
    requires_env=("HERMES_CUSTOM_ACCTOKEN_API_KEY",),
)
def acctoken_usage(ctx: ToolCall) -> dict:
    """查看 ACCTOKEN 中转站（acctoken.com）的账户额度与用量。

    返回：可用额度 balance、总额度 limit、累计已用 used（单位 ¥，按平台实时接口）、
    今日花费 today（含 source：snapshot=平台快照差分精确值，estimate=本地估算）、
    近 7 天花费 week（按天明细 days）、日均 avg_daily、预计可用天数 days_left，
    以及近 7 天按模型的本地估算统计 models。
    当用户问“余额还剩多少”“今天/这周花了多少”“还能用几天”时调用。
    """
    summary = _api().build_summary()
    if not summary.get("ok"):
        return {"ok": False, "error": summary.get("error", "查询失败"), "diag": _diagnose()}
    summary.pop("currency", None)
    return summary

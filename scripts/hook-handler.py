#!/usr/bin/env python3
"""Antigravity lifecycle hook handler for proxy-guard.

Tracks active conversations in <PLUGIN_ROOT>/.runtime/task-state.json so the
MCP monitor runs 30s lightweight proxy heartbeats only while tasks are active.
"""

from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path

STALE_SECONDS = 600.0


def load_state(path: Path) -> dict:
    default = {
        "activeConversations": {},
        "lastStop": None,
        "lastErrorAt": 0.0,
    }
    if not path.exists():
        return default
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            return default
        active = data.get("activeConversations")
        if not isinstance(active, dict):
            active = {}
        return {
            "activeConversations": active,
            "lastStop": data.get("lastStop"),
            "lastErrorAt": float(data.get("lastErrorAt") or 0.0),
        }
    except Exception:
        return default


def save_state(path: Path, state: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    payload = json.dumps(state, ensure_ascii=False)
    tmp.write_text(payload, encoding="utf-8")
    for attempt in range(5):
        try:
            os.replace(tmp, path)
            return
        except OSError:
            if attempt == 4:
                try:
                    path.write_text(payload, encoding="utf-8")
                except OSError:
                    pass
                return
            time.sleep(0.03)


def main() -> int:
    raw = ""
    try:
        raw = sys.stdin.read()
    except Exception:
        raw = ""

    try:
        payload = json.loads(raw) if raw.strip() else {}
        if not isinstance(payload, dict):
            payload = {}
    except Exception:
        payload = {}

    event = str(payload.get("hookEventName") or "")
    conv_id = str(payload.get("conversationId") or "default")
    now = time.time()

    runtime_dir = Path(__file__).resolve().parent.parent / ".runtime"
    state_path = runtime_dir / "task-state.json"

    state = load_state(state_path)
    active = state["activeConversations"]

    stale_keys = [
        k
        for k, v in active.items()
        if not isinstance(v, dict)
        or (now - float(v.get("lastEventAt") or 0.0)) > STALE_SECONDS
    ]
    for k in stale_keys:
        active.pop(k, None)

    if event == "PreInvocation":
        prev = active.get(conv_id)
        started_at = (
            float(prev.get("startedAt"))
            if isinstance(prev, dict) and prev.get("startedAt")
            else now
        )
        active[conv_id] = {
            "startedAt": started_at,
            "lastEventAt": now,
        }
        save_state(state_path, state)
        sys.stdout.write(json.dumps({"injectSteps": []}))
        return 0

    if event == "Stop":
        active.pop(conv_id, None)
        reason = str(payload.get("terminationReason") or "")
        err = str(payload.get("error") or "")
        state["lastStop"] = {
            "conversationId": conv_id,
            "terminationReason": reason,
            "error": err,
            "at": now,
        }
        if reason == "ERROR":
            state["lastErrorAt"] = now
        save_state(state_path, state)
        sys.stdout.write(json.dumps({"decision": "stop"}))
        return 0

    save_state(state_path, state)
    sys.stdout.write("{}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
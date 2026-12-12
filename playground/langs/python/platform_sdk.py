"""The playground's stand-in for the Python SDK's step API (platform_sdk), as a step run by Pyodide in the browser
sees it: PlatformApp and its @app.activity decorator, Ctx (attempt, execution, activity, item, progress(),
check_cancelled(), inbox(timeout=), usage(input_tokens=, output_tokens=)), PermanentFailure and Cancelled. The calls
go to the in-page worker that runs the step (through the Web Worker's host object), not to a server; nothing here
reaches the network. run_step() is what the Web Worker calls."""
from __future__ import annotations

import inspect
import json
import sys
import traceback
import types
import typing

__all__ = ["Cancelled", "Ctx", "PermanentFailure", "PlatformApp", "poller_options"]

STEP_FILE = "step.py"


class PermanentFailure(Exception):
    """A failure no retry can fix (error kind permanent): not retried."""


class Cancelled(Exception):
    """The step was cancelled (error kind cancelled)."""


class Ctx:
    def __init__(self, host, call):
        self._host = host
        self.attempt = int(call.get("attempt") or 0)
        self.execution = call.get("execution") or ""
        self.activity = call.get("activity") or ""
        self.workflow = call.get("workflow") or ""
        self.item = call.get("item")

    def progress(self, message: str) -> None:
        self._host.progress(str(message))

    def cancelled(self) -> bool:
        return bool(self._host.cancelled())

    async def check_cancelled(self) -> None:
        if self._host.cancelled():
            raise Cancelled("the step was cancelled")

    async def inbox(self, timeout: float = 0) -> list[dict]:
        return json.loads(await self._host.call("inbox", json.dumps({"timeout": timeout})))

    async def usage(self, input_tokens: int = 0, output_tokens: int = 0, cost: float = 0, calls: int = 1) -> dict:
        return json.loads(await self._host.call("usage", json.dumps(
            {"inputTokens": input_tokens, "outputTokens": output_tokens, "cost": cost, "calls": calls})))


class PlatformApp:
    def __init__(self, namespace: str = "", **_):
        self.namespace = namespace
        self.activities: dict[str, typing.Callable] = {}

    def activity(self, name: str, description: str = "", **_):
        def register(fn):
            self.activities[name] = fn
            return fn
        return register

    def run_poller(self, **_):
        raise RuntimeError("the playground runs the steps itself")


def poller_options(prefix: str = "") -> dict:
    return {}


def _line(tb) -> int:
    line = 0
    for frame in traceback.extract_tb(tb):
        if frame.filename == STEP_FILE:
            line = frame.lineno
    return line


async def run_step(code: str, step: str, call_json: str, host) -> str:
    """Runs one step: the code is executed as a fresh module, its @app.activity(step) is called with the input."""
    call = json.loads(call_json)

    def out(**kw):
        return json.dumps(kw)

    try:
        compiled = compile(code, STEP_FILE, "exec")
    except SyntaxError as e:
        return out(kind="permanent", error=f"{type(e).__name__}: {e.msg} (line {e.lineno})", line=e.lineno or 0)
    mod = types.ModuleType("step")
    mod.__file__ = STEP_FILE
    sys.modules["step"] = mod
    try:
        exec(compiled, mod.__dict__)
        apps = [v for v in vars(mod).values() if isinstance(v, PlatformApp)]
        fn = next((a.activities[step] for a in apps if step in a.activities), None)
        if fn is None:
            return out(kind="permanent", error=f'the code has no @app.activity("{step}")')
        params = list(inspect.signature(fn).parameters.values())
        hints = typing.get_type_hints(fn)
        model = hints.get(params[0].name) if params else None
        data = call.get("input") or {}
        inp = model(**data) if isinstance(model, type) and hasattr(model, "model_dump") else data
        ctx = Ctx(host, call)
        result = fn(inp, ctx) if len(params) > 1 else fn(inp)
        if inspect.isawaitable(result):
            result = await result
        if hasattr(result, "model_dump"):
            result = result.model_dump()
        return out(result=result)
    except PermanentFailure as e:
        return out(kind="permanent", error=str(e), line=_line(e.__traceback__))
    except Cancelled as e:
        return out(kind="cancelled", error=str(e) or "the step was cancelled")
    except Exception as e:  # noqa: BLE001 (any other exception is an ordinary failure, retried)
        text = f"{type(e).__name__}: {e}" if str(e) else type(e).__name__
        return out(kind="failed", error=text, line=_line(e.__traceback__))
    finally:
        sys.modules.pop("step", None)

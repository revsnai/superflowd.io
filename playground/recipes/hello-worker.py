"""The hello worker in Python: the steps com.example.hello.greet and com.example.hello.split.

    pip install superflowd_sdk-0.1.0-py3-none-any.whl        # the Python SDK, with fastapi, pydantic, uvicorn, httpx
    SUPERFLOWD_WORKER_SERVER=https://127.0.0.1:7443 SUPERFLOWD_WORKER_CERT=hello-1.crt SUPERFLOWD_WORKER_KEY=hello-1.key SUPERFLOWD_WORKER_CA=ca.crt \
        python3 worker.py                                   # polls the server ("superflowd config env worker")
    python3 worker.py                                       # else serves 127.0.0.1:7701 (HELLO_HOST, HELLO_PORT)
    python3 worker.py --describe                            # what the server reads from GET /describe
"""

from __future__ import annotations

import os
import sys

from pydantic import BaseModel, Field

from platform_sdk import Ctx, PlatformApp, poller_options

app = PlatformApp(namespace="com.example.hello")


class GreetIn(BaseModel):
    name: str = Field(max_length=100, description="who to greet")


class GreetOut(BaseModel):
    greeting: str
    by: str


@app.activity("greet", description="Says hello to someone")
async def greet(inp: GreetIn, ctx: Ctx) -> GreetOut:
    ctx.progress(f"greeting {inp.name}")
    return GreetOut(greeting=f"Hello, {inp.name}!", by="python")


class SplitIn(BaseModel):
    text: str = Field(max_length=1000)


class SplitOut(BaseModel):
    items: list[str]


@app.activity("split", description="Splits a comma-separated list of names")
async def split(inp: SplitIn, ctx: Ctx) -> SplitOut:
    return SplitOut(items=[n.strip() for n in inp.text.split(",") if n.strip()])


if __name__ == "__main__":
    if "--describe" in sys.argv:
        app.main(["--describe"])
    elif os.environ.get("SUPERFLOWD_WORKER_SERVER"):
        app.run_poller(**poller_options("SUPERFLOWD_WORKER_"))
    else:
        import uvicorn

        uvicorn.run(app.asgi, host=os.environ.get("HELLO_HOST", "127.0.0.1"),
                    port=int(os.environ.get("HELLO_PORT", "7701")), log_level="warning")

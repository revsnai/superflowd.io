"""The workflow recipes' worker in Python: the steps of com.example.recipes that the recipes in docs/examples/recipe-*.md
use, the same steps as ../java, ../go and ../rust.

    pip install superflowd_sdk-*.whl                          # the Python SDK, with fastapi, pydantic, uvicorn, httpx
    SUPERFLOWD_WORKER_SERVER=https://127.0.0.1:7443 SUPERFLOWD_WORKER_CERT=recipes-1.crt SUPERFLOWD_WORKER_KEY=recipes-1.key \
        SUPERFLOWD_WORKER_CA=ca.crt python3 worker.py

Each step is a stand-in, small enough to read at a glance: put your own work in its place. The inbox recipe's step also
needs psycopg (pip install "psycopg[binary]") and RECIPES_DATABASE_URL, the recipes' own database.
"""

from __future__ import annotations

import asyncio
import os

from pydantic import BaseModel, Field

from platform_sdk import Ctx, PermanentFailure, PlatformApp, poller_options

app = PlatformApp(namespace="com.example.recipes")


# ------------------------------------------------------------------------------------------------- One step

class GreetIn(BaseModel):
    name: str = Field(max_length=100)


class GreetOut(BaseModel):
    greeting: str


@app.activity("greet", description="Says hello to someone")
async def greet(inp: GreetIn, ctx: Ctx) -> GreetOut:
    return GreetOut(greeting=f"Hello, {inp.name}!")


# ------------------------------------------------------------------------------------------------- Passing data

UNIT_PRICES = {"mug": 1200, "poster": 1800, "t-shirt": 2500}      # in cents


class PriceIn(BaseModel):
    item: str
    quantity: int
    express: bool


class PriceOut(BaseModel):
    unitMinor: int
    shippingMinor: int
    totalMinor: int


@app.activity("price", description="Prices an order line, with shipping")
async def price(inp: PriceIn, ctx: Ctx) -> PriceOut:
    unit = UNIT_PRICES[inp.item]
    shipping = 900 if inp.express else 300
    return PriceOut(unitMinor=unit, shippingMinor=shipping, totalMinor=unit * inp.quantity + shipping)


# ------------------------------------------------------------------------------------------------- When a step fails

class RateIn(BaseModel):
    currency: str
    failures: int = 0          # how many attempts fail first, to show the retries


class RateOut(BaseModel):
    rate: float
    attempt: int


@app.activity("fetch-rate", description="Reads an exchange rate from a service that is sometimes down")
async def fetch_rate(inp: RateIn, ctx: Ctx) -> RateOut:
    if ctx.attempt <= inp.failures:
        raise RuntimeError(f"rate service unavailable (attempt {ctx.attempt})")      # retried
    return RateOut(rate={"EUR": 1.0, "GBP": 0.85, "USD": 1.08}[inp.currency], attempt=ctx.attempt)


PAYMENTS: dict[str, str] = {}      # stands in for the payment provider, which keeps one payment per key


class ChargeIn(BaseModel):
    card: str
    amountMinor: int
    rate: float


class ChargeOut(BaseModel):
    payment: str
    chargedMinor: int


@app.activity("charge", description="Charges a card once, however often it runs")
async def charge(inp: ChargeIn, ctx: Ctx) -> ChargeOut:
    if inp.card.endswith("0002"):
        raise PermanentFailure("declined: the card was refused")                       # not retried
    key = f"{ctx.execution}/{ctx.activity}"           # the same for every attempt of this step
    payment = PAYMENTS.setdefault(key, f"pay-{len(PAYMENTS) + 1}")
    return ChargeOut(payment=payment, chargedMinor=round(inp.amountMinor * inp.rate))


class ReceiptIn(BaseModel):
    payment: str


class ReceiptOut(BaseModel):
    sent: bool


@app.activity("send-receipt", description="Sends the receipt: no key, so it must not run twice")
async def send_receipt(inp: ReceiptIn, ctx: Ctx) -> ReceiptOut:
    ctx.progress(f"receipt for {inp.payment} sent")
    return ReceiptOut(sent=True)


# ------------------------------------------------------------------------------------------------- Transactional inbox

async def recipes_db():
    """A connection to the recipes' own database. Leaving its `async with` commits, or rolls back on an error."""
    import psycopg                                     # only the inbox recipe needs it
    return await psycopg.AsyncConnection.connect(os.environ["RECIPES_DATABASE_URL"])


class ReserveIn(BaseModel):
    message: str
    item: str
    quantity: int
    lostAnswers: int = 0       # how many attempts lose their answer after their commit, to show a redelivery


class ReserveOut(BaseModel):
    duplicate: bool
    reserved: int


@app.activity("reserve-stock", description="Reserves stock for an order message: once, however often it arrives")
async def reserve_stock(inp: ReserveIn, ctx: Ctx) -> ReserveOut:
    async with await recipes_db() as db:               # one transaction: the inbox row and the effect, or neither
        cur = await db.execute(
            "INSERT INTO recipes_inbox (message_id) VALUES (%s) ON CONFLICT DO NOTHING", (inp.message,))
        first = cur.rowcount == 1                      # 0: the message was here before, so its effect was too
        if first:
            await db.execute(
                "UPDATE recipes_stock SET reserved = reserved + %s WHERE item = %s", (inp.quantity, inp.item))
        cur = await db.execute("SELECT reserved FROM recipes_stock WHERE item = %s", (inp.item,))
        (reserved,) = await cur.fetchone()
    if ctx.attempt <= inp.lostAnswers:
        raise RuntimeError(f"the answer of attempt {ctx.attempt} was lost after its commit")      # retried
    return ReserveOut(duplicate=not first, reserved=reserved)


# ------------------------------------------------------------------------------------------------- Waiting for a person

class ApprovalIn(BaseModel):
    release: str


class ApprovalOut(BaseModel):
    approvedBy: str


@app.activity("wait-for-approval", description="Waits until a person sends the signal approve")
async def wait_for_approval(inp: ApprovalIn, ctx: Ctx) -> ApprovalOut:
    ctx.progress(f"waiting for approval of {inp.release}")
    while True:
        await ctx.check_cancelled()                    # a cancel of the run ends the wait
        for m in await ctx.inbox(timeout=20):          # the signals sent to this run
            if m["class"] == "signal" and m["name"] == "approve":
                who = (m.get("body") or {}).get("by", "someone")
                ctx.progress(f"approved by {who}")
                return ApprovalOut(approvedBy=who)


# ------------------------------------------------------------------------------------------------- One child run per item

class SplitIn(BaseModel):
    text: str = Field(max_length=1000)


class SplitOut(BaseModel):
    items: list[str]


@app.activity("split", description="Splits a comma-separated list")
async def split(inp: SplitIn, ctx: Ctx) -> SplitOut:
    return SplitOut(items=[s.strip() for s in inp.text.split(",") if s.strip()])


class ResizeIn(BaseModel):
    photo: str
    width: int


class ResizeOut(BaseModel):
    thumbnail: str


@app.activity("resize", description="Makes a thumbnail of one photo")
async def resize(inp: ResizeIn, ctx: Ctx) -> ResizeOut:
    if not inp.photo.endswith(".jpg"):
        raise PermanentFailure(f"not a photo: {inp.photo}")
    await asyncio.sleep(1)                             # stands in for the work
    return ResizeOut(thumbnail=f"thumbs/{inp.width}/{inp.photo}")


# ------------------------------------------------------------------------------------------------- The right worker

class TrainIn(BaseModel):
    dataset: str


class TrainOut(BaseModel):
    model: str


@app.activity("train", description="Trains a model: it needs a worker with 4 GB to spare")
async def train(inp: TrainIn, ctx: Ctx) -> TrainOut:
    return TrainOut(model=f"model-of-{inp.dataset}")


# ------------------------------------------------------------------------------------------------- Deadlines and budgets

class SummarizeIn(BaseModel):
    calls: int


class SummarizeOut(BaseModel):
    summary: str


@app.activity("summarize", description="Calls a model a few times, and reports the tokens each call used")
async def summarize(inp: SummarizeIn, ctx: Ctx) -> SummarizeOut:
    n = 0
    while n < inp.calls:
        await ctx.check_cancelled()
        await asyncio.sleep(0.5)                       # stands in for one model call
        n += 1
        used = await ctx.usage(input_tokens=200, output_tokens=100)
        ctx.progress(f"call {n}: {used['usage']['inputTokens'] + used['usage']['outputTokens']} tokens so far")
        if used["over"]:                               # the run is over its budget, and is cancelled: call no more
            break
    return SummarizeOut(summary=f"summary after {n} calls")


if __name__ == "__main__":
    app.run_poller(**poller_options("SUPERFLOWD_WORKER_"))

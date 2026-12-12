//! The workflow recipes' worker in Rust: the steps of com.example.recipes that the recipes in docs/examples/recipe-*.md
//! use, the same steps as ../python/worker.py, ../java and ../go.
//!
//!   cargo build --release
//!   SUPERFLOWD_WORKER_SERVER=https://127.0.0.1:7443 SUPERFLOWD_WORKER_CERT=recipes-1.crt SUPERFLOWD_WORKER_KEY=recipes-1.key \
//!       SUPERFLOWD_WORKER_CA=ca.crt target/release/recipes-worker
//!
//! Each step is a stand-in, small enough to read at a glance: put your own work in its place. The inbox recipe's step
//! also needs RECIPES_DATABASE_URL, the recipes' own database. A workflow's inputs are text, so a number that comes
//! from them is read from text or a number alike (`number` below).
use platform_sdk::{App, Ctx, PollerConfig, Shutdown, StepError};
use serde::{Deserialize, Deserializer, Serialize};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

/// A number that a template may give as text, such as "{{input.quantity}}".
fn number<'de, D: Deserializer<'de>>(d: D) -> Result<i64, D::Error> {
    match serde_json::Value::deserialize(d)? {
        serde_json::Value::Number(n) if n.is_i64() => Ok(n.as_i64().unwrap()),
        serde_json::Value::String(s) if s.trim().parse::<i64>().is_ok() => Ok(s.trim().parse().unwrap()),
        other => Err(serde::de::Error::custom(format!("not a whole number: {other}"))),
    }
}

// ------------------------------------------------------------------------------------------------- One step

#[derive(Deserialize)]
struct GreetIn {
    name: String,
}

#[derive(Serialize)]
struct GreetOut {
    greeting: String,
}

fn greet(i: GreetIn) -> Result<GreetOut, StepError> {
    if i.name.chars().count() > 100 {
        return Err(StepError::input("name is at most 100 characters"));
    }
    Ok(GreetOut { greeting: format!("Hello, {}!", i.name) })
}

// ------------------------------------------------------------------------------------------------- Passing data

fn unit_price(item: &str) -> i64 {
    match item {
        "mug" => 1200, // in cents
        "poster" => 1800,
        _ => 2500, // t-shirt: the workflow allows no other item
    }
}

#[derive(Deserialize)]
struct PriceIn {
    item: String,
    #[serde(deserialize_with = "number")]
    quantity: i64,
    express: String, // "{{input.express}}": "true" or "false"
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PriceOut {
    unit_minor: i64,
    shipping_minor: i64,
    total_minor: i64,
}

fn price(i: PriceIn) -> Result<PriceOut, StepError> {
    let unit = unit_price(&i.item);
    let shipping = if i.express == "true" { 900 } else { 300 };
    Ok(PriceOut { unit_minor: unit, shipping_minor: shipping, total_minor: unit * i.quantity + shipping })
}

// ------------------------------------------------------------------------------------------------- When a step fails

#[derive(Deserialize)]
struct RateIn {
    currency: String,
    #[serde(default, deserialize_with = "number")]
    failures: i64, // how many attempts fail first, to show the retries
}

#[derive(Serialize)]
struct RateOut {
    rate: f64,
    attempt: u32,
}

fn fetch_rate(i: RateIn, ctx: &Ctx) -> Result<RateOut, StepError> {
    if i64::from(ctx.attempt) <= i.failures {
        return Err(StepError::failed(format!("rate service unavailable (attempt {})", ctx.attempt))); // retried
    }
    let rate = match i.currency.as_str() {
        "GBP" => 0.85,
        "USD" => 1.08,
        _ => 1.0, // EUR
    };
    Ok(RateOut { rate, attempt: ctx.attempt })
}

/// Stands in for the payment provider, which keeps one payment per key.
static PAYMENTS: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChargeIn {
    card: String,
    #[serde(deserialize_with = "number")]
    amount_minor: i64,
    rate: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ChargeOut {
    payment: String,
    charged_minor: i64,
}

fn charge(i: ChargeIn, ctx: &Ctx) -> Result<ChargeOut, StepError> {
    let key = format!("{}/{}", ctx.execution, ctx.activity); // the same for every attempt of this step
    pay(i, key)
}

/// The charge by its key: the provider's side, which keeps one payment per key.
fn pay(i: ChargeIn, key: String) -> Result<ChargeOut, StepError> {
    if i.card.ends_with("0002") {
        return Err(StepError::permanent("declined: the card was refused")); // not retried
    }
    let mut payments = PAYMENTS.lock().unwrap();
    let payments = payments.get_or_insert_with(HashMap::new);
    let next = format!("pay-{}", payments.len() + 1);
    let payment = payments.entry(key).or_insert(next).clone();
    Ok(ChargeOut { payment, charged_minor: (i.amount_minor as f64 * i.rate).round() as i64 })
}

#[derive(Deserialize)]
struct ReceiptIn {
    payment: String,
}

#[derive(Serialize)]
struct ReceiptOut {
    sent: bool,
}

fn send_receipt(i: ReceiptIn, ctx: &Ctx) -> Result<ReceiptOut, StepError> {
    ctx.progress(format!("receipt for {} sent", i.payment));
    Ok(ReceiptOut { sent: true })
}

// ------------------------------------------------------------------------------------------------- Transactional inbox

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReserveIn {
    message: String,
    item: String,
    #[serde(deserialize_with = "number")]
    quantity: i64,
    #[serde(default, deserialize_with = "number")]
    lost_answers: i64, // how many attempts lose their answer after their commit, to show a redelivery
}

#[derive(Serialize)]
struct ReserveOut {
    duplicate: bool,
    reserved: i64,
}

fn reserve_stock(i: ReserveIn, ctx: &Ctx) -> Result<ReserveOut, StepError> {
    let url = std::env::var("RECIPES_DATABASE_URL").map_err(|_| "no RECIPES_DATABASE_URL")?;
    let mut db = postgres::Client::connect(&url, postgres::NoTls).map_err(|e| e.to_string())?; // the recipes' own database
    let mut tx = db.transaction().map_err(|e| e.to_string())?; // one transaction: the inbox row and the effect, or neither
    let rows = tx
        .execute("INSERT INTO recipes_inbox (message_id) VALUES ($1) ON CONFLICT DO NOTHING", &[&i.message])
        .map_err(|e| e.to_string())?;
    let first = rows == 1; // 0: the message was here before, so its effect was too
    if first {
        tx.execute("UPDATE recipes_stock SET reserved = reserved + $1 WHERE item = $2", &[&(i.quantity as i32), &i.item])
            .map_err(|e| e.to_string())?;
    }
    let row = tx.query_one("SELECT reserved FROM recipes_stock WHERE item = $1", &[&i.item]).map_err(|e| e.to_string())?;
    let reserved: i32 = row.get(0);
    tx.commit().map_err(|e| e.to_string())?;
    if i64::from(ctx.attempt) <= i.lost_answers {
        return Err(StepError::failed(format!("the answer of attempt {} was lost after its commit", ctx.attempt))); // retried
    }
    Ok(ReserveOut { duplicate: !first, reserved: reserved.into() })
}

// ------------------------------------------------------------------------------------------------- Waiting for a person

#[derive(Deserialize)]
struct ApprovalIn {
    release: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ApprovalOut {
    approved_by: String,
}

fn wait_for_approval(i: ApprovalIn, ctx: &Ctx) -> Result<ApprovalOut, StepError> {
    ctx.progress(format!("waiting for approval of {}", i.release));
    loop {
        ctx.check_cancelled()?; // a cancel of the run ends the wait
        for m in ctx.inbox(Duration::from_secs(20))? {
            // the signals sent to this run
            if m.is("signal", "approve") {
                let who = m.body["by"].as_str().unwrap_or("someone").to_string();
                ctx.progress(format!("approved by {who}"));
                return Ok(ApprovalOut { approved_by: who });
            }
        }
    }
}

// ------------------------------------------------------------------------------------------------- One child run per item

#[derive(Deserialize)]
struct SplitIn {
    text: String,
}

#[derive(Serialize)]
struct SplitOut {
    items: Vec<String>,
}

fn split(i: SplitIn) -> Result<SplitOut, StepError> {
    if i.text.chars().count() > 1000 {
        return Err(StepError::input("text is at most 1000 characters"));
    }
    Ok(SplitOut { items: i.text.split(',').map(str::trim).filter(|s| !s.is_empty()).map(String::from).collect() })
}

#[derive(Deserialize)]
struct ResizeIn {
    photo: String,
    #[serde(deserialize_with = "number")]
    width: i64,
}

#[derive(Serialize)]
struct ResizeOut {
    thumbnail: String,
}

fn resize(i: ResizeIn) -> Result<ResizeOut, StepError> {
    if !i.photo.ends_with(".jpg") {
        return Err(StepError::permanent(format!("not a photo: {}", i.photo)));
    }
    std::thread::sleep(Duration::from_secs(1)); // stands in for the work
    Ok(ResizeOut { thumbnail: format!("thumbs/{}/{}", i.width, i.photo) })
}

// ------------------------------------------------------------------------------------------------- The right worker

#[derive(Deserialize)]
struct TrainIn {
    dataset: String,
}

#[derive(Serialize)]
struct TrainOut {
    model: String,
}

fn train(i: TrainIn) -> Result<TrainOut, StepError> {
    Ok(TrainOut { model: format!("model-of-{}", i.dataset) })
}

// ------------------------------------------------------------------------------------------------- Deadlines and budgets

#[derive(Deserialize)]
struct SummarizeIn {
    #[serde(deserialize_with = "number")]
    calls: i64,
}

#[derive(Serialize)]
struct SummarizeOut {
    summary: String,
}

fn summarize(i: SummarizeIn, ctx: &Ctx) -> Result<SummarizeOut, StepError> {
    let mut n = 0;
    while n < i.calls {
        ctx.check_cancelled()?;
        std::thread::sleep(Duration::from_millis(500)); // stands in for one model call
        n += 1;
        let used = ctx.usage(200, 100)?;
        ctx.progress(format!("call {n}: {} tokens so far", used.input_tokens + used.output_tokens));
        if used.over {
            break; // the run is over its budget, and is cancelled: call no more
        }
    }
    Ok(SummarizeOut { summary: format!("summary after {n} calls") })
}

// ------------------------------------------------------------------------------------------------- The worker

fn recipes() -> App {
    let mut app = App::new("com.example.recipes");
    app.step("greet", "Says hello to someone", |i, _: &Ctx| greet(i));
    app.step("price", "Prices an order line, with shipping", |i, _: &Ctx| price(i));
    app.step("fetch-rate", "Reads an exchange rate from a service that is sometimes down", fetch_rate);
    app.step("charge", "Charges a card once, however often it runs", charge);
    app.step("send-receipt", "Sends the receipt: no key, so it must not run twice", send_receipt);
    app.step("reserve-stock", "Reserves stock for an order message: once, however often it arrives", reserve_stock);
    app.step("wait-for-approval", "Waits until a person sends the signal approve", wait_for_approval);
    app.step("split", "Splits a comma-separated list", |i, _: &Ctx| split(i));
    app.step("resize", "Makes a thumbnail of one photo", |i, _: &Ctx| resize(i));
    app.step("train", "Trains a model: it needs a worker with 4 GB to spare", |i, _: &Ctx| train(i));
    app.step("summarize", "Calls a model a few times, and reports the tokens each call used", summarize);
    app
}

fn main() {
    let app = recipes();
    if std::env::args().any(|a| a == "--describe") {
        return app.main();
    }
    let mut config = PollerConfig::from_env("SUPERFLOWD_WORKER_").unwrap_or_else(|e| {
        eprintln!("recipes worker (rust): {e}");
        std::process::exit(2)
    });
    config.shutdown = Shutdown::on_signals(); // SIGTERM or Ctrl-C: give back what has not started
    if let Err(e) = app.run_poller(config) {
        eprintln!("recipes worker (rust): {e}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input<T: serde::de::DeserializeOwned>(json: serde_json::Value) -> T {
        serde_json::from_value(json).unwrap()
    }

    #[test]
    fn greets_and_refuses_a_long_name() {
        assert_eq!(greet(input(serde_json::json!({"name": "Ada"}))).unwrap().greeting, "Hello, Ada!");
        assert_eq!(greet(GreetIn { name: "a".repeat(101) }).err().unwrap().kind, "input");
    }

    #[test]
    fn prices_from_text_inputs() {
        let out = price(input(serde_json::json!({"item": "mug", "quantity": "3", "express": "true"}))).unwrap();
        assert_eq!((out.unit_minor, out.shipping_minor, out.total_minor), (1200, 900, 4500));
        assert!(serde_json::from_value::<PriceIn>(serde_json::json!({"item": "mug", "quantity": "often", "express": "false"})).is_err());
    }

    #[test]
    fn charges_once_per_key_and_declines_for_good() {
        let i = || input::<ChargeIn>(serde_json::json!({"card": "4000000000000077", "amountMinor": "2500", "rate": 0.85}));
        let a = pay(i(), "run-1/charge".into()).unwrap();
        let b = pay(i(), "run-1/charge".into()).unwrap();
        assert_eq!((a.payment.clone(), a.charged_minor), (b.payment, 2125));
        let declined = input::<ChargeIn>(serde_json::json!({"card": "4000000000000002", "amountMinor": 2500, "rate": 1.0}));
        assert_eq!(pay(declined, "run-2/charge".into()).err().unwrap().kind, "permanent");
    }

    #[test]
    fn splits_and_resizes_only_photos() {
        assert_eq!(split(input(serde_json::json!({"text": " beach.jpg, ,dog.jpg"}))).unwrap().items, ["beach.jpg", "dog.jpg"]);
        assert_eq!(resize(input(serde_json::json!({"photo": "notes.txt", "width": "320"}))).err().unwrap().kind, "permanent");
        assert_eq!(resize(input(serde_json::json!({"photo": "dog.jpg", "width": "320"}))).unwrap().thumbnail, "thumbs/320/dog.jpg");
    }
}

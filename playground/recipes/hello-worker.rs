//! The hello worker in Rust: com.example.hello.greet and com.example.hello.split.
//!
//!   SUPERFLOWD_WORKER_SERVER=https://127.0.0.1:7443 SUPERFLOWD_WORKER_CERT=w1.crt SUPERFLOWD_WORKER_KEY=w1.key SUPERFLOWD_WORKER_CA=ca.crt cargo run --release
//!                                       # poll mode ("superflowd config env worker")
//!   cargo run --release                 # serve mode: 127.0.0.1:7701 (HELLO_HOST, HELLO_PORT)
//!   cargo run --release -- --describe   # what the server reads from GET /describe
use platform_sdk::{App, Ctx, PollerConfig, Shutdown, StepError};
use serde::{Deserialize, Serialize};
use std::net::TcpListener;

#[derive(Deserialize)]
struct GreetIn {
    name: String,
}

#[derive(Serialize)]
struct GreetOut {
    greeting: String,
    by: &'static str,
}

#[derive(Deserialize)]
struct SplitIn {
    text: String,
}

#[derive(Serialize)]
struct SplitOut {
    items: Vec<String>,
}

fn main() {
    let mut app = App::new("com.example.hello");
    app.step("greet", "Says hello to someone", |i: GreetIn, ctx: &Ctx| -> Result<GreetOut, StepError> {
        ctx.progress(format!("greeting {}", i.name));
        Ok(GreetOut { greeting: format!("Hello, {}!", i.name), by: "rust" })
    });
    app.step("split", "Splits a comma-separated list of names", |i: SplitIn, _: &Ctx| -> Result<SplitOut, StepError> {
        Ok(SplitOut { items: i.text.split(',').map(str::trim).filter(|s| !s.is_empty()).map(String::from).collect() })
    });
    if std::env::args().any(|a| a == "--describe") {
        return app.main();
    }
    if std::env::var("SUPERFLOWD_WORKER_SERVER").is_ok() {
        let mut config = PollerConfig::from_env("SUPERFLOWD_WORKER_").unwrap_or_else(|e| {
            eprintln!("hello worker (rust): {e}");
            std::process::exit(2)
        });
        config.shutdown = Shutdown::on_signals(); // SIGTERM or Ctrl-C: give back what has not started
        if let Err(e) = app.run_poller(config) {
            eprintln!("hello worker (rust): {e}");
            std::process::exit(1);
        }
        return;
    }
    let host = std::env::var("HELLO_HOST").unwrap_or_else(|_| "127.0.0.1".into());
    let port = std::env::var("HELLO_PORT").unwrap_or_else(|_| "7701".into());
    let listener = TcpListener::bind(format!("{host}:{port}")).expect("listen");
    eprintln!("hello worker (rust) on {}", listener.local_addr().unwrap());
    app.serve(listener);
}

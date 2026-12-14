package com.revsnai.superflowd.examples.recipes;

import com.example.platform.sdk.Message;
import com.example.platform.sdk.Used;
import com.revsnai.superflowd.sdk.Check;
import com.revsnai.superflowd.sdk.PermanentFailure;
import com.revsnai.superflowd.sdk.StepContext;
import com.revsnai.superflowd.sdk.Worker;

import java.net.URI;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Duration;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * The workflow recipes' worker in Java: the steps of com.example.recipes that the recipes in docs/examples/recipe-*.md
 * use, the same steps as ../python/worker.py, ../go and ../rust, written with {@link Worker}.
 *
 * <pre>
 *   javac --release 26 -cp '/usr/lib/superflowd/lib/*' -d build $(find src/main/java -name '*.java')
 *   jar --create --file recipes-worker.jar --main-class com.revsnai.superflowd.examples.recipes.Recipes -C build .
 *   superflowd worker --jar recipes-worker.jar --poll https://127.0.0.1:7443 \
 *       --cert recipes-1.crt --key recipes-1.key --ca ca.crt --slots cpu=4 --memory-mb 1024
 * </pre>
 *
 * Each step is a stand-in, small enough to read at a glance: put your own work in its place. The inbox recipe's step
 * also needs RECIPES_DATABASE_URL, the recipes' own database, and PostgreSQL's JDBC driver, which is in superflowd's lib/.
 */
public final class Recipes {

    // --------------------------------------------------------------------------------------------- One step

    public record GreetIn(String name) {
        public GreetIn {
            Check.maxLength(name, 100, "name is at most 100 characters");
        }
    }

    public record GreetOut(String greeting) {
    }

    static GreetOut greet(GreetIn in) {
        return new GreetOut("Hello, " + in.name() + "!");
    }

    // --------------------------------------------------------------------------------------------- Passing data

    static final Map<String, Integer> UNIT_PRICES = Map.of("mug", 1200, "poster", 1800, "t-shirt", 2500);   // in cents

    public record PriceIn(String item, int quantity, boolean express) {
    }

    public record PriceOut(int unitMinor, int shippingMinor, int totalMinor) {
    }

    static PriceOut price(PriceIn in) {
        int unit = UNIT_PRICES.get(in.item());
        int shipping = in.express() ? 900 : 300;
        return new PriceOut(unit, shipping, unit * in.quantity() + shipping);
    }

    // --------------------------------------------------------------------------------------------- When a step fails

    /** failures: how many attempts fail first, to show the retries. */
    public record RateIn(String currency, int failures) {
    }

    public record RateOut(double rate, int attempt) {
    }

    static RateOut fetchRate(RateIn in, StepContext step) {
        if (step.attempt() <= in.failures()) {
            throw new IllegalStateException("rate service unavailable (attempt " + step.attempt() + ")");   // retried
        }
        return new RateOut(Map.of("EUR", 1.0, "GBP", 0.85, "USD", 1.08).get(in.currency()), step.attempt());
    }

    static final Map<String, String> PAYMENTS = new ConcurrentHashMap<>();   // stands in for the payment provider, one payment per key

    public record ChargeIn(String card, long amountMinor, double rate) {
    }

    public record ChargeOut(String payment, long chargedMinor) {
    }

    static ChargeOut charge(ChargeIn in, StepContext step) {
        if (in.card().endsWith("0002")) {
            throw new PermanentFailure("declined: the card was refused");                    // not retried
        }
        String key = step.key();                          // <run>/<step>: the same for every attempt of this step
        String payment = PAYMENTS.computeIfAbsent(key, k -> "pay-" + (PAYMENTS.size() + 1));
        return new ChargeOut(payment, Math.round(in.amountMinor() * in.rate()));
    }

    public record ReceiptIn(String payment) {
    }

    public record ReceiptOut(boolean sent) {
    }

    static ReceiptOut sendReceipt(ReceiptIn in, StepContext step) {
        step.progress("receipt for " + in.payment() + " sent");
        return new ReceiptOut(true);
    }

    // --------------------------------------------------------------------------------------------- Transactional inbox

    /** A connection to the recipes' own database, from its URL: postgresql://user:password@host:port/database. */
    static Connection recipesDb() throws SQLException {
        URI url = URI.create(System.getenv("RECIPES_DATABASE_URL"));
        String[] user = url.getUserInfo().split(":", 2);
        String port = url.getPort() == -1 ? "" : ":" + url.getPort();               // none: PostgreSQL's 5432
        return DriverManager.getConnection("jdbc:postgresql://" + url.getHost() + port + url.getPath(), user[0], user[1]);
    }

    /** lostAnswers: how many attempts lose their answer after their commit, to show a redelivery. */
    public record ReserveIn(String message, String item, int quantity, int lostAnswers) {
    }

    public record ReserveOut(boolean duplicate, int reserved) {
    }

    static ReserveOut reserveStock(ReserveIn in, StepContext step) throws SQLException {
        boolean first;
        int reserved;
        try (Connection db = recipesDb()) {
            db.setAutoCommit(false);                       // one transaction: the inbox row and the effect, or neither
            try (PreparedStatement inbox = db.prepareStatement(
                    "INSERT INTO recipes_inbox (message_id) VALUES (?) ON CONFLICT DO NOTHING")) {
                inbox.setString(1, in.message());
                first = inbox.executeUpdate() == 1;        // 0: the message was here before, so its effect was too
            }
            if (first) {
                try (PreparedStatement stock = db.prepareStatement(
                        "UPDATE recipes_stock SET reserved = reserved + ? WHERE item = ?")) {
                    stock.setInt(1, in.quantity());
                    stock.setString(2, in.item());
                    stock.executeUpdate();
                }
            }
            try (PreparedStatement read = db.prepareStatement("SELECT reserved FROM recipes_stock WHERE item = ?")) {
                read.setString(1, in.item());
                try (ResultSet row = read.executeQuery()) {
                    row.next();
                    reserved = row.getInt(1);
                }
            }
            db.commit();
        }
        if (step.attempt() <= in.lostAnswers()) {
            throw new IllegalStateException("the answer of attempt " + step.attempt() + " was lost after its commit");   // retried
        }
        return new ReserveOut(!first, reserved);
    }

    // --------------------------------------------------------------------------------------------- Waiting for a person

    public record ApprovalIn(String release) {
    }

    public record ApprovalOut(String approvedBy) {
    }

    static ApprovalOut waitForApproval(ApprovalIn in, StepContext step) {
        step.progress("waiting for approval of " + in.release());
        while (true) {
            step.checkCancelled();                         // a cancel of the run ends the wait
            for (Message m : step.inbox(Duration.ofSeconds(20))) {          // the signals sent to this run
                if (m instanceof Message.Signal s && s.name().equals("approve")) {
                    String who = String.valueOf(s.fields().getOrDefault("by", "someone"));
                    step.progress("approved by " + who);
                    return new ApprovalOut(who);
                }
            }
        }
    }

    // --------------------------------------------------------------------------------------------- One child run per item

    public record SplitIn(String text) {
        public SplitIn {
            Check.maxLength(text, 1000, "text is at most 1000 characters");
        }
    }

    public record SplitOut(List<String> items) {
    }

    static SplitOut split(SplitIn in) {
        return new SplitOut(Arrays.stream(in.text().split(",")).map(String::strip).filter(s -> !s.isEmpty()).toList());
    }

    public record ResizeIn(String photo, int width) {
    }

    public record ResizeOut(String thumbnail) {
    }

    static ResizeOut resize(ResizeIn in, StepContext step) {
        if (!in.photo().endsWith(".jpg")) {
            throw new PermanentFailure("not a photo: " + in.photo());
        }
        step.sleep(Duration.ofSeconds(1));                 // stands in for the work
        return new ResizeOut("thumbs/" + in.width() + "/" + in.photo());
    }

    // --------------------------------------------------------------------------------------------- The right worker

    public record TrainIn(String dataset) {
    }

    public record TrainOut(String model) {
    }

    static TrainOut train(TrainIn in) {
        return new TrainOut("model-of-" + in.dataset());
    }

    // --------------------------------------------------------------------------------------------- Deadlines and budgets

    public record SummarizeIn(int calls) {
    }

    public record SummarizeOut(String summary) {
    }

    static SummarizeOut summarize(SummarizeIn in, StepContext step) {
        int n = 0;
        while (n < in.calls()) {
            step.checkCancelled();
            step.sleep(Duration.ofMillis(500));            // stands in for one model call
            n++;
            Used used = step.usage(200, 100);
            step.progress("call " + n + ": " + (used.inputTokens() + used.outputTokens()) + " tokens so far");
            if (used.over()) {                             // the run is over its budget, and is cancelled: call no more
                break;
            }
        }
        return new SummarizeOut("summary after " + n + " calls");
    }

    // --------------------------------------------------------------------------------------------- The worker

    /** The worker: what superflowd worker --jar runs, found through the jar's Main-Class. */
    public static Worker worker() {
        return Worker.of("com.example.recipes")
                .step("greet", "Says hello to someone", Recipes::greet)
                .step("price", "Prices an order line, with shipping", Recipes::price)
                .step("fetch-rate", "Reads an exchange rate from a service that is sometimes down", Recipes::fetchRate)
                .step("charge", "Charges a card once, however often it runs", Recipes::charge)
                .step("send-receipt", "Sends the receipt: no key, so it must not run twice", Recipes::sendReceipt)
                .step("reserve-stock", "Reserves stock for an order message: once, however often it arrives",
                        Recipes::reserveStock)
                .step("wait-for-approval", "Waits until a person sends the signal approve", Recipes::waitForApproval)
                .step("split", "Splits a comma-separated list", Recipes::split)
                .step("resize", "Makes a thumbnail of one photo", Recipes::resize)
                .step("train", "Trains a model: it needs a worker with 4 GB to spare", Recipes::train)
                .step("summarize", "Calls a model a few times, and reports the tokens each call used", Recipes::summarize);
    }

    public static void main(String[] args) {
        worker().run(args);
    }
}

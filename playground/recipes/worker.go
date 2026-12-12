// Command recipes is the workflow recipes' worker in Go: the steps of com.example.recipes that the recipes in
// docs/examples/recipe-*.md use, the same steps as ../python/worker.py, ../java and ../rust.
//
//	go build -o recipes-worker .
//	SUPERFLOWD_WORKER_SERVER=https://127.0.0.1:7443 SUPERFLOWD_WORKER_CERT=recipes-1.crt SUPERFLOWD_WORKER_KEY=recipes-1.key \
//	    SUPERFLOWD_WORKER_CA=ca.crt ./recipes-worker
//
// Each step is a stand-in, small enough to read at a glance: put your own work in its place. The inbox recipe's step
// also needs RECIPES_DATABASE_URL, the recipes' own database. A workflow's inputs are text, so a step reads a number
// that comes from them as text (number below).
package main

import (
	"context"
	"fmt"
	"log"
	"math"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"example.com/platform/sdk/sdk"
	"github.com/jackc/pgx/v5"
)

// number reads a number that a template gave as text, such as "{{input.quantity}}": a wrong one is a wrong input.
func number(field, text string) (int64, error) {
	n, err := strconv.ParseInt(strings.TrimSpace(text), 10, 64)
	if err != nil {
		return 0, sdk.Permanent(fmt.Errorf("%s is not a whole number: %q", field, text))
	}
	return n, nil
}

// ------------------------------------------------------------------------------------------------- One step

type GreetIn struct {
	Name string `json:"name" maxLength:"100"`
}

type GreetOut struct {
	Greeting string `json:"greeting"`
}

func greet(ctx *sdk.Ctx, in GreetIn) (GreetOut, error) {
	return GreetOut{Greeting: "Hello, " + in.Name + "!"}, nil
}

// ------------------------------------------------------------------------------------------------- Passing data

var unitPrices = map[string]int64{"mug": 1200, "poster": 1800, "t-shirt": 2500} // in cents

type PriceIn struct {
	Item     string `json:"item"`
	Quantity string `json:"quantity"` // "{{input.quantity}}": text
	Express  string `json:"express"`
}

type PriceOut struct {
	UnitMinor     int64 `json:"unitMinor"`
	ShippingMinor int64 `json:"shippingMinor"`
	TotalMinor    int64 `json:"totalMinor"`
}

func price(ctx *sdk.Ctx, in PriceIn) (PriceOut, error) {
	quantity, err := number("quantity", in.Quantity)
	if err != nil {
		return PriceOut{}, err
	}
	unit := unitPrices[in.Item]
	shipping := int64(300)
	if in.Express == "true" {
		shipping = 900
	}
	return PriceOut{UnitMinor: unit, ShippingMinor: shipping, TotalMinor: unit*quantity + shipping}, nil
}

// ------------------------------------------------------------------------------------------------- When a step fails

type RateIn struct {
	Currency string `json:"currency"`
	Failures string `json:"failures" default:"0"` // how many attempts fail first, to show the retries
}

type RateOut struct {
	Rate    float64 `json:"rate"`
	Attempt int     `json:"attempt"`
}

func fetchRate(ctx *sdk.Ctx, in RateIn) (RateOut, error) {
	failures, err := number("failures", in.Failures)
	if err != nil {
		return RateOut{}, err
	}
	if int64(ctx.Attempt) <= failures {
		return RateOut{}, fmt.Errorf("rate service unavailable (attempt %d)", ctx.Attempt) // retried
	}
	rates := map[string]float64{"EUR": 1.0, "GBP": 0.85, "USD": 1.08}
	return RateOut{Rate: rates[in.Currency], Attempt: ctx.Attempt}, nil
}

var payments = struct { // stands in for the payment provider, which keeps one payment per key
	sync.Mutex
	byKey map[string]string
}{byKey: map[string]string{}}

type ChargeIn struct {
	Card        string  `json:"card"`
	AmountMinor string  `json:"amountMinor"` // "{{input.amountMinor}}": text
	Rate        float64 `json:"rate"`
}

type ChargeOut struct {
	Payment      string `json:"payment"`
	ChargedMinor int64  `json:"chargedMinor"`
}

func charge(ctx *sdk.Ctx, in ChargeIn) (ChargeOut, error) {
	if strings.HasSuffix(in.Card, "0002") {
		return ChargeOut{}, sdk.Permanent(fmt.Errorf("declined: the card was refused")) // not retried
	}
	amount, err := number("amountMinor", in.AmountMinor)
	if err != nil {
		return ChargeOut{}, err
	}
	key := ctx.Execution + "/" + ctx.Activity // the same for every attempt of this step
	payments.Lock()
	payment, found := payments.byKey[key]
	if !found {
		payment = fmt.Sprintf("pay-%d", len(payments.byKey)+1)
		payments.byKey[key] = payment
	}
	payments.Unlock()
	return ChargeOut{Payment: payment, ChargedMinor: int64(math.Round(float64(amount) * in.Rate))}, nil
}

type ReceiptIn struct {
	Payment string `json:"payment"`
}

type ReceiptOut struct {
	Sent bool `json:"sent"`
}

func sendReceipt(ctx *sdk.Ctx, in ReceiptIn) (ReceiptOut, error) {
	ctx.Progress("receipt for " + in.Payment + " sent")
	return ReceiptOut{Sent: true}, nil
}

// ------------------------------------------------------------------------------------------------- Transactional inbox

type ReserveIn struct {
	Message     string `json:"message"`
	Item        string `json:"item"`
	Quantity    string `json:"quantity"`
	LostAnswers string `json:"lostAnswers" default:"0"` // how many attempts lose their answer after their commit
}

type ReserveOut struct {
	Duplicate bool  `json:"duplicate"`
	Reserved  int64 `json:"reserved"`
}

func reserveStock(ctx *sdk.Ctx, in ReserveIn) (ReserveOut, error) {
	quantity, err := number("quantity", in.Quantity)
	if err != nil {
		return ReserveOut{}, err
	}
	lost, err := number("lostAnswers", in.LostAnswers)
	if err != nil {
		return ReserveOut{}, err
	}
	db, err := pgx.Connect(ctx.Context(), os.Getenv("RECIPES_DATABASE_URL")) // the recipes' own database
	if err != nil {
		return ReserveOut{}, err
	}
	defer db.Close(context.Background())
	tx, err := db.Begin(ctx.Context()) // one transaction: the inbox row and the effect, or neither
	if err != nil {
		return ReserveOut{}, err
	}
	defer tx.Rollback(context.Background())
	tag, err := tx.Exec(ctx.Context(),
		"INSERT INTO recipes_inbox (message_id) VALUES ($1) ON CONFLICT DO NOTHING", in.Message)
	if err != nil {
		return ReserveOut{}, err
	}
	first := tag.RowsAffected() == 1 // 0: the message was here before, so its effect was too
	if first {
		if _, err := tx.Exec(ctx.Context(),
			"UPDATE recipes_stock SET reserved = reserved + $1 WHERE item = $2", quantity, in.Item); err != nil {
			return ReserveOut{}, err
		}
	}
	var reserved int64
	if err := tx.QueryRow(ctx.Context(), "SELECT reserved FROM recipes_stock WHERE item = $1", in.Item).Scan(&reserved); err != nil {
		return ReserveOut{}, err
	}
	if err := tx.Commit(ctx.Context()); err != nil {
		return ReserveOut{}, err
	}
	if int64(ctx.Attempt) <= lost {
		return ReserveOut{}, fmt.Errorf("the answer of attempt %d was lost after its commit", ctx.Attempt) // retried
	}
	return ReserveOut{Duplicate: !first, Reserved: reserved}, nil
}

// ------------------------------------------------------------------------------------------------- Waiting for a person

type ApprovalIn struct {
	Release string `json:"release"`
}

type ApprovalOut struct {
	ApprovedBy string `json:"approvedBy"`
}

func waitForApproval(ctx *sdk.Ctx, in ApprovalIn) (ApprovalOut, error) {
	ctx.Progress("waiting for approval of " + in.Release)
	for {
		if err := ctx.CheckCancelled(); err != nil { // a cancel of the run ends the wait
			return ApprovalOut{}, err
		}
		messages, err := ctx.Inbox(20 * time.Second) // the signals sent to this run
		if err != nil {
			return ApprovalOut{}, err
		}
		for _, m := range messages {
			if m.Is(sdk.MsgSignal, "approve") {
				who, ok := m.Fields()["by"].(string)
				if !ok {
					who = "someone"
				}
				ctx.Progress("approved by " + who)
				return ApprovalOut{ApprovedBy: who}, nil
			}
		}
	}
}

// ------------------------------------------------------------------------------------------------- One child run per item

type SplitIn struct {
	Text string `json:"text" maxLength:"1000"`
}

type SplitOut struct {
	Items []string `json:"items"`
}

func split(ctx *sdk.Ctx, in SplitIn) (SplitOut, error) {
	out := SplitOut{Items: []string{}}
	for _, s := range strings.Split(in.Text, ",") {
		if s = strings.TrimSpace(s); s != "" {
			out.Items = append(out.Items, s)
		}
	}
	return out, nil
}

type ResizeIn struct {
	Photo string `json:"photo"`
	Width string `json:"width"`
}

type ResizeOut struct {
	Thumbnail string `json:"thumbnail"`
}

func resize(ctx *sdk.Ctx, in ResizeIn) (ResizeOut, error) {
	if !strings.HasSuffix(in.Photo, ".jpg") {
		return ResizeOut{}, sdk.Permanent(fmt.Errorf("not a photo: %s", in.Photo))
	}
	width, err := number("width", in.Width)
	if err != nil {
		return ResizeOut{}, err
	}
	select { // stands in for the work
	case <-time.After(time.Second):
	case <-ctx.Context().Done():
		return ResizeOut{}, ctx.CheckCancelled()
	}
	return ResizeOut{Thumbnail: fmt.Sprintf("thumbs/%d/%s", width, in.Photo)}, nil
}

// ------------------------------------------------------------------------------------------------- The right worker

type TrainIn struct {
	Dataset string `json:"dataset"`
}

type TrainOut struct {
	Model string `json:"model"`
}

func train(ctx *sdk.Ctx, in TrainIn) (TrainOut, error) {
	return TrainOut{Model: "model-of-" + in.Dataset}, nil
}

// ------------------------------------------------------------------------------------------------- Deadlines and budgets

type SummarizeIn struct {
	Calls string `json:"calls"`
}

type SummarizeOut struct {
	Summary string `json:"summary"`
}

func summarize(ctx *sdk.Ctx, in SummarizeIn) (SummarizeOut, error) {
	calls, err := number("calls", in.Calls)
	if err != nil {
		return SummarizeOut{}, err
	}
	n := int64(0)
	for n < calls {
		if err := ctx.CheckCancelled(); err != nil {
			return SummarizeOut{}, err
		}
		time.Sleep(500 * time.Millisecond) // stands in for one model call
		n++
		used, err := ctx.Usage(200, 100)
		if err != nil {
			return SummarizeOut{}, err
		}
		ctx.Progress(fmt.Sprintf("call %d: %d tokens so far", n, used.InputTokens+used.OutputTokens))
		if used.Over { // the run is over its budget, and is cancelled: call no more
			break
		}
	}
	return SummarizeOut{Summary: fmt.Sprintf("summary after %d calls", n)}, nil
}

// ------------------------------------------------------------------------------------------------- The worker

// recipes is the app with every step of the recipes.
func recipes() *sdk.App {
	app := sdk.NewApp("com.example.recipes")
	sdk.Register(app, sdk.Activity[GreetIn, GreetOut]{Name: "greet", Description: "Says hello to someone", Run: greet})
	sdk.Register(app, sdk.Activity[PriceIn, PriceOut]{Name: "price", Description: "Prices an order line, with shipping", Run: price})
	sdk.Register(app, sdk.Activity[RateIn, RateOut]{Name: "fetch-rate",
		Description: "Reads an exchange rate from a service that is sometimes down", Run: fetchRate})
	sdk.Register(app, sdk.Activity[ChargeIn, ChargeOut]{Name: "charge", Description: "Charges a card once, however often it runs", Run: charge})
	sdk.Register(app, sdk.Activity[ReceiptIn, ReceiptOut]{Name: "send-receipt",
		Description: "Sends the receipt: no key, so it must not run twice", Run: sendReceipt})
	sdk.Register(app, sdk.Activity[ReserveIn, ReserveOut]{Name: "reserve-stock",
		Description: "Reserves stock for an order message: once, however often it arrives", Run: reserveStock})
	sdk.Register(app, sdk.Activity[ApprovalIn, ApprovalOut]{Name: "wait-for-approval",
		Description: "Waits until a person sends the signal approve", Run: waitForApproval})
	sdk.Register(app, sdk.Activity[SplitIn, SplitOut]{Name: "split", Description: "Splits a comma-separated list", Run: split})
	sdk.Register(app, sdk.Activity[ResizeIn, ResizeOut]{Name: "resize", Description: "Makes a thumbnail of one photo", Run: resize})
	sdk.Register(app, sdk.Activity[TrainIn, TrainOut]{Name: "train",
		Description: "Trains a model: it needs a worker with 4 GB to spare", Run: train})
	sdk.Register(app, sdk.Activity[SummarizeIn, SummarizeOut]{Name: "summarize",
		Description: "Calls a model a few times, and reports the tokens each call used", Run: summarize})
	return app
}

func main() {
	app := recipes()
	if len(os.Args) > 1 && os.Args[1] == "--describe" {
		app.Main()
		return
	}
	cfg, err := sdk.PollerConfigFromEnv("SUPERFLOWD_WORKER_")
	if err != nil {
		log.Fatal(err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := app.RunPoller(ctx, cfg); err != nil {
		log.Fatal(err)
	}
}

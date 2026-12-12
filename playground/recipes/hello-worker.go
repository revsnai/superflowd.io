// Command hello is the hello worker in Go: com.example.hello.greet and com.example.hello.split.
//
//	SUPERFLOWD_WORKER_SERVER=https://127.0.0.1:7443 SUPERFLOWD_WORKER_CERT=w1.crt SUPERFLOWD_WORKER_KEY=w1.key SUPERFLOWD_WORKER_CA=ca.crt go run .
//	                       # polls the server for tasks (SUPERFLOWD_WORKER_SLOTS=cpu=2, SUPERFLOWD_WORKER_MEMORY_MB=1024)
//	go run .               # serve mode: serves 127.0.0.1:7701 (HELLO_HOST, HELLO_PORT)
//	go run . --describe    # what the server reads from GET /describe
package main

import (
	"context"
	"log"
	"net"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"example.com/platform/sdk/sdk"
)

type GreetIn struct {
	Name string `json:"name" maxLength:"100" description:"who to greet"`
}

type GreetOut struct {
	Greeting string `json:"greeting"`
	By       string `json:"by"`
}

type SplitIn struct {
	Text string `json:"text" maxLength:"1000"`
}

type SplitOut struct {
	Items []string `json:"items"`
}

func main() {
	app := sdk.NewApp("com.example.hello")
	sdk.Register(app, sdk.Activity[GreetIn, GreetOut]{
		Name: "greet", Description: "Says hello to someone",
		Run: func(ctx *sdk.Ctx, in GreetIn) (GreetOut, error) {
			ctx.Progress("greeting " + in.Name)
			return GreetOut{Greeting: "Hello, " + in.Name + "!", By: "go"}, nil
		},
	})
	sdk.Register(app, sdk.Activity[SplitIn, SplitOut]{
		Name: "split", Description: "Splits a comma-separated list of names",
		Run: func(_ *sdk.Ctx, in SplitIn) (SplitOut, error) {
			out := SplitOut{Items: []string{}}
			for _, n := range strings.Split(in.Text, ",") {
				if n = strings.TrimSpace(n); n != "" {
					out.Items = append(out.Items, n)
				}
			}
			return out, nil
		},
	})
	if len(os.Args) > 1 && os.Args[1] == "--describe" {
		app.Main()
		return
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if os.Getenv("SUPERFLOWD_WORKER_SERVER") != "" {
		cfg, err := sdk.PollerConfigFromEnv("SUPERFLOWD_WORKER_")
		if err != nil {
			log.Fatal(err)
		}
		go func() { <-ctx.Done(); stop() }() // a second SIGINT or SIGTERM ends the worker at once
		if err := app.RunPoller(ctx, cfg); err != nil {
			log.Fatal(err)
		}
		return
	}
	addr := net.JoinHostPort(env("HELLO_HOST", "127.0.0.1"), env("HELLO_PORT", "7701"))
	l, err := net.Listen("tcp", addr)
	if err != nil {
		log.Fatal(err)
	}
	log.Printf("hello worker (go) on %s", l.Addr())
	if err := app.Serve(ctx, l); err != nil {
		log.Fatal(err)
	}
}

func env(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

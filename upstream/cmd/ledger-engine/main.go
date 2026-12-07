//go:build !android

package main

import (
	"io"
	"os"

	"github.com/mayswind/ezbookkeeping/cmd"
)

func main() {
	input, err := io.ReadAll(io.LimitReader(os.Stdin, 32<<20))
	if err != nil {
		os.Exit(1)
	}
	if _, err := os.Stdout.Write(cmd.ExecuteLedger(input)); err != nil {
		os.Exit(1)
	}
}

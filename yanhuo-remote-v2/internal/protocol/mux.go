package protocol

import (
	"io"

	"github.com/hashicorp/yamux"
)

func YamuxConfig() *yamux.Config {
	cfg := yamux.DefaultConfig()
	cfg.LogOutput = io.Discard
	return cfg
}

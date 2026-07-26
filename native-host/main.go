// openvdh-host is the native messaging companion for the openvdh browser
// extension. It exists because MPEG-TS -> MP4 remuxing and audio/video track
// interleaving are not feasible inside the browser sandbox at usable speed.
//
// The extension speaks to it over stdio using 4-byte little-endian length
// prefixed JSON; see docs/protocol.md.
//
// Copyright (C) 2026 the openvdh authors.
// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"fmt"
	"os"
)

// Version is the host version reported in the `ready` message. It must stay in
// step with the protocol version documented in docs/protocol.md.
const Version = "0.0.0"

const usage = `openvdh-host %s

Usage:
  openvdh-host serve       Run the native messaging loop on stdio (invoked by the browser).
  openvdh-host install     Register the native messaging manifest for installed browsers.
  openvdh-host uninstall   Remove the native messaging manifest.
  openvdh-host version     Print the host version.
`

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "openvdh-host:", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	command := "serve"
	if len(args) > 0 {
		command = args[0]
	}

	switch command {
	case "serve":
		// M4 wires up protocol.Loop here.
		return fmt.Errorf("the stdio protocol loop lands in milestone 4")
	case "install", "uninstall":
		// M4 wires up install.Register / install.Unregister here.
		return fmt.Errorf("%s lands in milestone 4", command)
	case "version", "--version", "-v":
		fmt.Println(Version)
		return nil
	case "help", "--help", "-h":
		fmt.Printf(usage, Version)
		return nil
	default:
		return fmt.Errorf("unknown command %q (try `openvdh-host help`)", command)
	}
}

// sluice-host is the native messaging companion for the sluice browser
// extension. It exists because MPEG-TS -> MP4 remuxing and audio/video track
// interleaving are not feasible inside the browser sandbox at usable speed.
//
// The extension speaks to it over stdio using 4-byte little-endian length
// prefixed JSON; see docs/protocol.md.
//
// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"strings"

	"github.com/erivgout/sluice/native-host/ffmpeg"
	"github.com/erivgout/sluice/native-host/install"
	"github.com/erivgout/sluice/native-host/paths"
)

// Version is the host version reported in the `ready` message. It must stay in
// step with the protocol version documented in docs/protocol.md.
const Version = "1.0.0"

const usage = `sluice-host %s — companion for the sluice browser extension

Usage:
  sluice-host serve                Run the native messaging loop on stdio.
                                   The browser invokes this; you should not.
  sluice-host install [flags]      Register the host with installed browsers.
  sluice-host uninstall [flags]    Remove the registration.
  sluice-host probe                Report whether ffmpeg can be found.
  sluice-host version              Print the host version.

Install flags:
  --chrome-id <id>    A Chromium extension id (repeatable). Chromium browsers
                      are skipped without at least one, because a manifest with
                      no allowed origins installs cleanly and never works.
                      Find it at chrome://extensions with Developer mode on.
  --browser <key>     Limit to one browser (repeatable): chrome, chromium,
                      edge, firefox. Defaults to all of them.

Environment:
  %s   Full path to an ffmpeg binary, when PATH is not enough.
  %s   Full path to a yt-dlp binary, when PATH is not enough.
`

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "sluice-host:", err)
		os.Exit(1)
	}
}

// repeatable collects a flag that may be given more than once.
type repeatable []string

func (r *repeatable) String() string { return strings.Join(*r, ",") }
func (r *repeatable) Set(value string) error {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return fmt.Errorf("empty value")
	}
	*r = append(*r, trimmed)
	return nil
}

func run(args []string) error {
	// Browsers pass identification arguments when they launch a native messaging
	// host. Chromium puts the calling extension origin first (and adds
	// --parent-window on Windows); Firefox passes the manifest path and add-on
	// id. Neither is a user-facing CLI command.
	if isNativeMessagingLaunch(args) {
		return serve()
	}

	command := "serve"
	if len(args) > 0 {
		command = args[0]
		args = args[1:]
	}

	switch command {
	case "serve":
		return serve()
	case "install":
		return runInstall(args, true)
	case "uninstall":
		return runInstall(args, false)
	case "probe":
		return runProbe()
	case "version", "--version", "-v":
		fmt.Println(Version)
		return nil
	case "help", "--help", "-h":
		fmt.Printf(usage, Version, ffmpeg.EnvOverride, ytDlpEnv)
		return nil
	default:
		return fmt.Errorf("unknown command %q (try `sluice-host help`)", command)
	}
}

func isNativeMessagingLaunch(args []string) bool {
	if len(args) == 0 {
		return false
	}
	if strings.HasPrefix(args[0], "chrome-extension://") {
		return true
	}
	return len(args) >= 2 &&
		filepath.IsAbs(args[0]) &&
		strings.EqualFold(filepath.Ext(args[0]), ".json") &&
		args[1] != "" &&
		!strings.HasPrefix(args[1], "-")
}

func serve() error {
	// Ctrl-C and SIGTERM should tear down running ffmpeg processes rather than
	// orphaning them.
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()

	roots := paths.DefaultRoots()
	if len(roots) == 0 {
		return fmt.Errorf("could not determine your home directory, so there is nowhere safe to write")
	}

	host := NewHost(os.Stdin, os.Stdout, ffmpeg.NewLocator(), roots)
	return host.Serve(ctx)
}

func runProbe() error {
	info, err := ffmpeg.Probe(context.Background(), ffmpeg.NewLocator())
	if err != nil {
		return err
	}
	fmt.Printf("ffmpeg %s\n%s\n", info.Version, info.Path)
	if path, version, ytErr := locateYtDlp(); ytErr == nil {
		fmt.Printf("yt-dlp %s\n%s\n", version, path)
	} else {
		fmt.Printf("yt-dlp unavailable: %v\n", ytErr)
	}
	fmt.Printf("\nOutput is allowed in:\n")
	for _, root := range paths.DefaultRoots() {
		fmt.Printf("  %s\n", root)
	}
	return nil
}

func runInstall(args []string, installing bool) error {
	name := "uninstall"
	if installing {
		name = "install"
	}

	var chromeIDs, browsers repeatable
	flags := flag.NewFlagSet(name, flag.ContinueOnError)
	flags.Var(&chromeIDs, "chrome-id", "a Chromium extension id (repeatable)")
	flags.Var(&browsers, "browser", "limit to one browser (repeatable)")
	if err := flags.Parse(args); err != nil {
		return err
	}

	self, err := os.Executable()
	if err != nil {
		return fmt.Errorf("locating this executable: %w", err)
	}
	// Resolve symlinks so the manifest points at the real binary; a manifest
	// naming a link that later moves is a support case nobody enjoys.
	if resolved, err := filepath.EvalSymlinks(self); err == nil {
		self = resolved
	}

	options := install.Options{
		HostPath:           self,
		ChromeExtensionIDs: chromeIDs,
		Only:               browsers,
	}

	var results []install.Result
	if installing {
		results, err = install.Install(options)
	} else {
		results, err = install.Uninstall(options)
	}
	if err != nil {
		return err
	}

	done := 0
	for _, result := range results {
		switch {
		case result.Done:
			done++
			fmt.Printf("  ok       %-16s %s\n", result.Browser.Label, result.Path)
		case result.Note != "":
			fmt.Printf("  skipped  %-16s %s\n", result.Browser.Label, result.Note)
		default:
			fmt.Printf("  skipped  %-16s\n", result.Browser.Label)
		}
	}

	if done == 0 {
		if installing {
			return fmt.Errorf(
				"nothing was registered.\n" +
					"If your browser is installed, it most likely needs --chrome-id.\n" +
					"Open chrome://extensions, turn on Developer mode, and copy the id shown for sluice")
		}
		fmt.Println("\nNothing was registered to remove.")
		return nil
	}

	if installing {
		fmt.Printf("\nRegistered with %d browser(s). Restart the browser for it to take effect.\n", done)
		if info, err := ffmpeg.Probe(context.Background(), ffmpeg.NewLocator()); err == nil {
			fmt.Printf("Found ffmpeg %s at %s\n", info.Version, info.Path)
		} else {
			// Registration succeeding while ffmpeg is missing is exactly the
			// state that produces a confusing failure later, so say so now.
			fmt.Printf("\nWarning: %v\nThe host is registered but cannot mux until ffmpeg is available.\n", err)
		}
	} else {
		fmt.Printf("\nRemoved %d registration(s).\n", done)
	}
	return nil
}

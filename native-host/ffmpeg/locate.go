// Package ffmpeg locates and drives a system ffmpeg. We do not bundle a binary
// and we do not link libav — the host shells out to whatever the user already
// has, via exec.Command with an argv slice and never a shell.
//
// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
package ffmpeg

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// EnvOverride lets a user point at a specific binary when PATH is not enough.
const EnvOverride = "SLUICE_FFMPEG"

// probeTimeout bounds `ffmpeg -version`. A hung probe would otherwise hang the
// extension's startup handshake.
const probeTimeout = 10 * time.Second

// Locator finds an ffmpeg executable.
type Locator struct {
	// Override, when set, is used instead of searching. Comes from the
	// SLUICE_FFMPEG environment variable or the host's config.
	Override string
	// LookPath is injected for testing; defaults to exec.LookPath.
	LookPath func(string) (string, error)
}

func NewLocator() *Locator {
	return &Locator{Override: os.Getenv(EnvOverride), LookPath: exec.LookPath}
}

// commonLocations are checked after PATH. GUI applications on macOS and Linux
// frequently launch with a minimal PATH that omits Homebrew and /usr/local,
// which is why "it works in my terminal" is such a common report.
func commonLocations() []string {
	switch runtime.GOOS {
	case "darwin":
		return []string{
			"/opt/homebrew/bin/ffmpeg",
			"/usr/local/bin/ffmpeg",
			"/opt/local/bin/ffmpeg",
		}
	case "windows":
		return []string{
			`C:\Program Files\ffmpeg\bin\ffmpeg.exe`,
			`C:\ffmpeg\bin\ffmpeg.exe`,
		}
	default:
		return []string{
			"/usr/bin/ffmpeg",
			"/usr/local/bin/ffmpeg",
			"/snap/bin/ffmpeg",
			"/var/lib/flatpak/exports/bin/ffmpeg",
		}
	}
}

// Find returns the path to an ffmpeg executable, or an error explaining exactly
// what was tried. The error text is shown to the user, so it says what to do.
func (l *Locator) Find() (string, error) {
	if l.Override != "" {
		if info, err := os.Stat(l.Override); err != nil || info.IsDir() {
			return "", fmt.Errorf(
				"%s is set to %q, but that is not an executable file", EnvOverride, l.Override)
		}
		return l.Override, nil
	}

	lookPath := l.LookPath
	if lookPath == nil {
		lookPath = exec.LookPath
	}
	if found, err := lookPath("ffmpeg"); err == nil {
		return found, nil
	}

	for _, candidate := range commonLocations() {
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			return candidate, nil
		}
	}

	return "", fmt.Errorf(
		"ffmpeg was not found on PATH or in %s. Install ffmpeg, or set %s to its full path",
		strings.Join(commonLocations(), ", "), EnvOverride)
}

// Info describes a located ffmpeg.
type Info struct {
	Path    string
	Version string
}

// Probe finds ffmpeg and reads its version, proving it actually runs rather than
// merely existing on disk.
func Probe(ctx context.Context, locator *Locator) (Info, error) {
	path, err := locator.Find()
	if err != nil {
		return Info{}, err
	}

	ctx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()

	// argv slice, never a shell.
	command := exec.CommandContext(ctx, path, "-hide_banner", "-version")
	var stdout bytes.Buffer
	command.Stdout = &stdout
	command.Stderr = &stdout

	if err := command.Run(); err != nil {
		return Info{}, fmt.Errorf("%s could not be run: %w", path, err)
	}

	return Info{Path: path, Version: parseVersion(stdout.String())}, nil
}

// parseVersion pulls the version out of `ffmpeg version 6.1.1-static ...`.
func parseVersion(output string) string {
	line, _, _ := strings.Cut(output, "\n")
	fields := strings.Fields(line)
	// Expected shape: ["ffmpeg", "version", "6.1.1", ...]
	if len(fields) >= 3 && fields[0] == "ffmpeg" && fields[1] == "version" {
		return fields[2]
	}
	if line == "" {
		return "unknown"
	}
	return strings.TrimSpace(line)
}

// FFprobePath guesses the ffprobe sitting beside a located ffmpeg. Used only for
// verification; the mux path does not need it.
func FFprobePath(ffmpegPath string) string {
	dir := filepath.Dir(ffmpegPath)
	name := "ffprobe"
	if runtime.GOOS == "windows" {
		name = "ffprobe.exe"
	}
	return filepath.Join(dir, name)
}

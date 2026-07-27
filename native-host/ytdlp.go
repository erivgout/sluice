// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/erivgout/sluice/native-host/protocol"
)

const ytDlpEnv = "SLUICE_YTDLP"
const progressPrefix = "__SLUICE_PROGRESS__"
const filePrefix = "__SLUICE_FILE__"
const maxYtDlpDiagnosticBytes = 8 * 1024

func locateYtDlp() (string, string, error) {
	candidates := []string{strings.TrimSpace(os.Getenv(ytDlpEnv))}
	if self, err := os.Executable(); err == nil {
		candidates = append(candidates,
			filepath.Join(filepath.Dir(self), "yt-dlp.exe"),
			filepath.Join(filepath.Dir(self), "yt-dlp"),
		)
	}
	for _, name := range []string{"yt-dlp", "yt-dlp.exe"} {
		if found, err := exec.LookPath(name); err == nil {
			candidates = append(candidates, found)
		}
	}

	for _, candidate := range candidates {
		if candidate == "" {
			continue
		}
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			output, err := exec.Command(candidate, "--version").Output()
			if err == nil {
				return candidate, strings.TrimSpace(string(output)), nil
			}
		}
	}
	return "", "", fmt.Errorf(
		"yt-dlp is not available. Put yt-dlp beside sluice-host or set %s",
		ytDlpEnv,
	)
}

func validYouTubeURL(raw string) bool {
	// Parsing in Go's net/url is intentionally avoided here: the only accepted
	// schemes/hosts are easy to state and this rejects credentials/subdomains
	// that merely contain youtube.com in their path.
	lower := strings.ToLower(strings.TrimSpace(raw))
	return strings.HasPrefix(lower, "https://www.youtube.com/watch?") ||
		strings.HasPrefix(lower, "https://youtube.com/watch?") ||
		strings.HasPrefix(lower, "https://youtu.be/")
}

type ytDlpUpdate struct {
	percent *float64
	speed   string
	file    string
}

type ytDlpExitError struct {
	cause      error
	diagnostic string
}

func (e *ytDlpExitError) Error() string {
	if e.diagnostic == "" {
		return e.cause.Error()
	}
	return e.diagnostic
}

func (e *ytDlpExitError) Unwrap() error {
	return e.cause
}

func shouldRetryYtDlpAnonymously(err error) bool {
	var exitErr *ytDlpExitError
	if !errors.As(err, &exitErr) {
		return false
	}
	lower := strings.ToLower(exitErr.diagnostic)
	return strings.Contains(lower, "http error 403: forbidden") &&
		(strings.Contains(lower, "unable to download video data") ||
			strings.Contains(lower, "unable to download video"))
}

func runYtDlp(
	ctx context.Context,
	binary, ffmpegPath, rawURL, outputPath, cookiePath, userAgent string,
	onUpdate func(ytDlpUpdate),
) error {
	args := []string{
		"--no-playlist",
		"--newline",
		"--no-color",
		"--progress-template", "download:" + progressPrefix + "%(progress._percent_str)s|%(progress._speed_str)s",
		"--print", "after_move:" + filePrefix + "%(filepath)s",
		"-f", "bv*+ba/b",
		"--merge-output-format", "mp4",
		"--remux-video", "mp4",
		"--ffmpeg-location", ffmpegPath,
		"-o", outputPath,
	}
	if cookiePath != "" {
		args = append(args, "--cookies", cookiePath)
	}
	if userAgent = validUserAgent(userAgent); userAgent != "" {
		args = append(args, "--user-agent", userAgent)
	}
	args = append(args, rawURL)
	command := exec.CommandContext(ctx, binary, args...)
	stdout, err := command.StdoutPipe()
	if err != nil {
		return err
	}
	stderr, err := command.StderrPipe()
	if err != nil {
		return err
	}
	if err := command.Start(); err != nil {
		return err
	}

	var wait sync.WaitGroup
	var diagnosticMu sync.Mutex
	diagnosticLines := make([]string, 0, 16)
	diagnosticBytes := 0
	addDiagnostic := func(line string) {
		if line == "" {
			return
		}
		if len(line) > 2_000 {
			line = line[:2_000] + "…"
		}
		diagnosticMu.Lock()
		defer diagnosticMu.Unlock()
		diagnosticLines = append(diagnosticLines, line)
		diagnosticBytes += len(line) + 1
		for diagnosticBytes > maxYtDlpDiagnosticBytes && len(diagnosticLines) > 1 {
			diagnosticBytes -= len(diagnosticLines[0]) + 1
			diagnosticLines = diagnosticLines[1:]
		}
	}
	scan := func(scanner *bufio.Scanner) {
		defer wait.Done()
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			switch {
			case strings.HasPrefix(line, progressPrefix):
				fields := strings.SplitN(strings.TrimPrefix(line, progressPrefix), "|", 2)
				rawPercent := strings.TrimSpace(strings.TrimSuffix(fields[0], "%"))
				if parsed, err := strconv.ParseFloat(rawPercent, 64); err == nil {
					speed := ""
					if len(fields) == 2 {
						speed = strings.TrimSpace(fields[1])
					}
					onUpdate(ytDlpUpdate{percent: &parsed, speed: speed})
				}
			case strings.HasPrefix(line, filePrefix):
				onUpdate(ytDlpUpdate{file: strings.TrimPrefix(line, filePrefix)})
			default:
				addDiagnostic(line)
			}
		}
		if err := scanner.Err(); err != nil {
			addDiagnostic("Could not read yt-dlp output: " + err.Error())
		}
	}
	wait.Add(2)
	go scan(bufio.NewScanner(stdout))
	go scan(bufio.NewScanner(stderr))
	err = command.Wait()
	wait.Wait()
	if err != nil {
		diagnosticMu.Lock()
		diagnostic := strings.Join(diagnosticLines, "\n")
		diagnosticMu.Unlock()
		return &ytDlpExitError{cause: err, diagnostic: diagnostic}
	}
	return err
}

func validUserAgent(value string) string {
	value = strings.TrimSpace(value)
	if value == "" || len(value) > 1_024 || strings.ContainsAny(value, "\r\n") {
		return ""
	}
	return value
}

func writeCookieFile(cookies []protocol.Cookie) (string, error) {
	if len(cookies) == 0 {
		return "", nil
	}
	file, err := os.CreateTemp("", "sluice-youtube-cookies-*.txt")
	if err != nil {
		return "", err
	}
	path := file.Name()
	defer func() {
		if err != nil {
			_ = os.Remove(path)
		}
	}()

	if _, err = file.WriteString("# Netscape HTTP Cookie File\n"); err != nil {
		_ = file.Close()
		return "", err
	}
	for _, cookie := range cookies {
		domain := strings.ToLower(strings.TrimSpace(cookie.Domain))
		if !(domain == "youtube.com" || domain == ".youtube.com" || strings.HasSuffix(domain, ".youtube.com")) {
			continue
		}
		if strings.ContainsAny(cookie.Name+cookie.Value+cookie.Path, "\r\n\t") {
			continue
		}
		expires := int64(cookie.ExpirationDate)
		if expires <= 0 {
			expires = time.Now().Add(24 * time.Hour).Unix()
		}
		includeSubdomains := "FALSE"
		if strings.HasPrefix(domain, ".") {
			includeSubdomains = "TRUE"
		}
		secure := "FALSE"
		if cookie.Secure {
			secure = "TRUE"
		}
		cookiePath := cookie.Path
		if cookiePath == "" {
			cookiePath = "/"
		}
		_, err = fmt.Fprintf(file, "%s\t%s\t%s\t%s\t%d\t%s\t%s\n",
			domain, includeSubdomains, cookiePath, secure, expires, cookie.Name, cookie.Value)
		if err != nil {
			_ = file.Close()
			return "", err
		}
	}
	if err = file.Close(); err != nil {
		return "", err
	}
	return path, nil
}

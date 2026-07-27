// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
package ffmpeg

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
)

// stderrTailBytes is how much of ffmpeg's stderr is kept for the error detail.
// Enough to diagnose, bounded so a pathological run cannot exhaust memory.
const stderrTailBytes = 4096

// Input is one file to feed the muxer.
type Input struct {
	Path string
	Kind string // "video" | "audio" | "muxed"
}

// MuxRequest describes one remux or transcode.
type MuxRequest struct {
	Inputs     []Input
	OutputPath string
	Container  string
	// Transcode is nil for the default `-c copy`.
	Transcode *TranscodeOptions
	// DurationSec enables percentage progress. Zero means unknown.
	DurationSec float64
}

type TranscodeOptions struct {
	VCodec string
	ACodec string
	CRF    *int
}

// Update is a progress report parsed from ffmpeg's `-progress` stream.
type Update struct {
	// Percent is nil when the duration is unknown — an honest absence rather
	// than a fabricated number.
	Percent *float64
	Speed   string
}

// BuildArgs assembles the argv for a mux. Separated from execution so the
// argument construction — the part where a mistake is a security problem or a
// silently wrong output — is directly testable.
func BuildArgs(request MuxRequest) []string {
	args := []string{
		"-hide_banner",
		"-nostdin",
		"-loglevel", "error",
		// Machine-readable progress on stdout. Never scrape stderr: that
		// format is not stable across ffmpeg versions.
		"-progress", "pipe:1",
		"-nostats",
		"-y",
	}

	for _, input := range request.Inputs {
		args = append(args, "-i", input.Path)
	}

	// Map exactly one stream from each input, so a muxed input contributes its
	// video and audio while a track input contributes only its own.
	for index, input := range request.Inputs {
		switch input.Kind {
		case "video":
			args = append(args, "-map", fmt.Sprintf("%d:v:0", index))
		case "audio":
			args = append(args, "-map", fmt.Sprintf("%d:a:0", index))
		default:
			// Take whatever the input has, without failing when it lacks audio.
			args = append(args, "-map", fmt.Sprintf("%d:v:0?", index), "-map", fmt.Sprintf("%d:a:0?", index))
		}
	}

	if request.Transcode == nil {
		args = append(args, "-c", "copy")
	} else {
		if request.Transcode.VCodec != "" {
			args = append(args, "-c:v", request.Transcode.VCodec)
		}
		if request.Transcode.ACodec != "" {
			args = append(args, "-c:a", request.Transcode.ACodec)
		} else {
			args = append(args, "-c:a", "copy")
		}
		if request.Transcode.CRF != nil {
			args = append(args, "-crf", strconv.Itoa(*request.Transcode.CRF))
		}
	}

	if request.Container == "mp4" {
		// MPEG-TS carries AAC in ADTS framing, which MP4 cannot hold directly.
		//
		// Only MPEG-TS. On an input whose AAC is already in ASC form — every
		// fMP4/CMAF stream — this filter is not a harmless no-op: ffmpeg aborts
		// the mux with "Packet header is not contained in global extradata",
		// leaving the staged video and audio behind as two separate files.
		if hasMpegTSInput(request.Inputs) {
			args = append(args, "-bsf:a", "aac_adtstoasc")
		}
		// Put the moov atom at the front so the result is seekable immediately.
		args = append(args, "-movflags", "+faststart")
	}

	args = append(args, request.OutputPath)
	return args
}

// hasMpegTSInput reports whether any input is an MPEG-TS file.
//
// The extension stages a track under an extension derived from its segment
// format, so the name is the format: only an MPEG-TS track is ever staged as
// .ts, and fragmented MP4 is staged as .mp4/.m4a.
func hasMpegTSInput(inputs []Input) bool {
	for _, input := range inputs {
		switch strings.ToLower(filepath.Ext(input.Path)) {
		case ".ts", ".m2ts", ".mts":
			return true
		}
	}
	return false
}

// Run executes a mux, reporting progress until it finishes.
//
// Cancelling ctx terminates ffmpeg and removes the partial output — a truncated
// file left behind looks like a successful download that will not play.
func Run(ctx context.Context, ffmpegPath string, request MuxRequest, onUpdate func(Update)) error {
	args := BuildArgs(request)
	command := exec.CommandContext(ctx, ffmpegPath, args...)

	stdout, err := command.StdoutPipe()
	if err != nil {
		return fmt.Errorf("attaching to ffmpeg stdout: %w", err)
	}
	stderr, err := command.StderrPipe()
	if err != nil {
		return fmt.Errorf("attaching to ffmpeg stderr: %w", err)
	}

	if err := command.Start(); err != nil {
		return fmt.Errorf("starting ffmpeg: %w", err)
	}

	var wait sync.WaitGroup
	tail := &boundedTail{limit: stderrTailBytes}

	wait.Add(2)
	go func() {
		defer wait.Done()
		parseProgress(stdout, request.DurationSec, onUpdate)
	}()
	go func() {
		defer wait.Done()
		_, _ = io.Copy(tail, stderr)
	}()

	wait.Wait()
	runErr := command.Wait()

	if runErr != nil {
		// Leave nothing half-written behind.
		_ = os.Remove(request.OutputPath)

		if ctx.Err() != nil {
			return fmt.Errorf("cancelled: %w", ctx.Err())
		}
		var exitErr *exec.ExitError
		if errors.As(runErr, &exitErr) {
			return &ExitError{Code: exitErr.ExitCode(), Stderr: tail.String()}
		}
		return fmt.Errorf("running ffmpeg: %w", runErr)
	}

	return nil
}

// ExitError carries ffmpeg's exit status and the tail of its stderr.
type ExitError struct {
	Code   int
	Stderr string
}

func (e *ExitError) Error() string {
	return fmt.Sprintf("ffmpeg exited with status %d", e.Code)
}

// parseProgress reads the key=value stream produced by `-progress pipe:1`.
//
// Each block ends with a `progress=` line. `out_time_us` is microseconds of
// output written, which is what percentage is derived from.
func parseProgress(source io.Reader, durationSec float64, onUpdate func(Update)) {
	if onUpdate == nil {
		_, _ = io.Copy(io.Discard, source)
		return
	}

	scanner := bufio.NewScanner(source)
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)

	var current Update
	for scanner.Scan() {
		key, value, found := strings.Cut(strings.TrimSpace(scanner.Text()), "=")
		if !found {
			continue
		}

		switch key {
		case "out_time_us", "out_time_ms":
			// Despite the name, ffmpeg emits out_time_ms in microseconds too.
			if micros, err := strconv.ParseFloat(value, 64); err == nil && durationSec > 0 {
				percent := (micros / 1_000_000) / durationSec * 100
				percent = min(max(percent, 0), 100)
				current.Percent = &percent
			}
		case "speed":
			current.Speed = strings.TrimSpace(value)
		case "progress":
			onUpdate(current)
			current = Update{}
		}
	}
}

// boundedTail keeps only the last `limit` bytes written to it.
type boundedTail struct {
	mu     sync.Mutex
	buffer []byte
	limit  int
}

func (t *boundedTail) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()

	t.buffer = append(t.buffer, p...)
	if len(t.buffer) > t.limit {
		t.buffer = t.buffer[len(t.buffer)-t.limit:]
	}
	return len(p), nil
}

func (t *boundedTail) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return strings.TrimSpace(string(t.buffer))
}

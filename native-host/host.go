// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"

	"github.com/erivgout/sluice/native-host/ffmpeg"
	"github.com/erivgout/sluice/native-host/paths"
	"github.com/erivgout/sluice/native-host/protocol"
)

// Host runs the stdio message loop.
type Host struct {
	reader  *protocol.Reader
	writer  *protocol.Writer
	locator *ffmpeg.Locator
	// roots is the write allow-list. Everything that reaches the filesystem is
	// checked against it.
	roots []string

	mu      sync.Mutex
	running map[string]context.CancelFunc
	wait    sync.WaitGroup
}

func NewHost(in io.Reader, out io.Writer, locator *ffmpeg.Locator, roots []string) *Host {
	return &Host{
		reader:  protocol.NewReader(in),
		writer:  protocol.NewWriter(out),
		locator: locator,
		roots:   roots,
		running: map[string]context.CancelFunc{},
	}
}

// Serve reads messages until the stream closes, which is how the browser signals
// that the port is gone.
//
// A clean EOF does **not** cancel work in flight. MV3 evicts a service worker
// after about thirty seconds idle, and a long mux will routinely outlive the
// worker that started it. Killing a nearly-finished remux because the browser
// went to sleep would throw away the whole download for no reason; finishing it
// costs nothing and leaves the file where the user asked for it. The `done`
// message may fail to send, which is fine — the file is the deliverable.
//
// An explicit `cancel` message still cancels, and so does a corrupt stream.
func (h *Host) Serve(ctx context.Context) error {
	defer h.wait.Wait()

	for {
		payload, err := h.reader.ReadRaw()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			// A malformed frame means the stream is no longer trustworthy: the
			// next length prefix would be read from the middle of a message.
			// Unlike a clean close, this is a reason to stop everything.
			h.cancelAll()
			return err
		}

		if err := h.dispatch(ctx, payload); err != nil {
			return err
		}
	}
}

func (h *Host) dispatch(ctx context.Context, payload []byte) error {
	var envelope protocol.Envelope
	if err := json.Unmarshal(payload, &envelope); err != nil {
		return h.writer.Write(protocol.NewError("", protocol.CodeBadRequest,
			"The host could not read that message.", err.Error()))
	}

	switch envelope.Type {
	case "hello", "probe":
		return h.handleProbe(ctx)

	case "mux":
		var request protocol.Mux
		if err := json.Unmarshal(payload, &request); err != nil {
			return h.writer.Write(protocol.NewError("", protocol.CodeBadRequest,
				"The mux request was malformed.", err.Error()))
		}
		return h.handleMux(ctx, request)

	case "download-url":
		var request protocol.DownloadURL
		if err := json.Unmarshal(payload, &request); err != nil {
			return h.writer.Write(protocol.NewError("", protocol.CodeBadRequest,
				"The URL download request was malformed.", err.Error()))
		}
		return h.handleURLDownload(ctx, request)

	case "cancel":
		var request protocol.Cancel
		if err := json.Unmarshal(payload, &request); err != nil {
			return h.writer.Write(protocol.NewError("", protocol.CodeBadRequest,
				"The cancel request was malformed.", err.Error()))
		}
		h.cancel(request.JobID)
		return nil

	default:
		return h.writer.Write(protocol.NewError("", protocol.CodeBadRequest,
			fmt.Sprintf("Unknown message type %q.", envelope.Type), ""))
	}
}

func (h *Host) handleProbe(ctx context.Context) error {
	info, err := ffmpeg.Probe(ctx, h.locator)
	if err != nil {
		// Not an error message: the extension needs a `ready` to know the host
		// itself is alive, with the ffmpeg problem described inside it. The
		// reason is shown verbatim, so it says what to install.
		return h.writer.Write(protocol.NewReady(Version, protocol.FFmpegInfo{
			Found:  false,
			Reason: err.Error(),
		}, probeYtDlp(), h.roots))
	}

	return h.writer.Write(protocol.NewReady(Version, protocol.FFmpegInfo{
		Found:   true,
		Version: info.Version,
		Path:    info.Path,
	}, probeYtDlp(), h.roots))
}

func probeYtDlp() protocol.FFmpegInfo {
	path, version, err := locateYtDlp()
	if err != nil {
		return protocol.FFmpegInfo{Found: false, Reason: err.Error()}
	}
	return protocol.FFmpegInfo{Found: true, Version: version, Path: path}
}

func (h *Host) handleURLDownload(ctx context.Context, request protocol.DownloadURL) error {
	if request.JobID == "" || !validYouTubeURL(request.URL) {
		return h.writer.Write(protocol.NewError(request.JobID, protocol.CodeBadRequest,
			"Only a valid YouTube watch URL can be downloaded.", ""))
	}
	outputPath, err := paths.Sanitize(request.OutputPath, h.roots)
	if err != nil {
		return h.writer.Write(protocol.NewError(request.JobID, protocol.CodePathRejected,
			"The output location is not allowed.", err.Error()))
	}
	ytDlpPath, _, err := locateYtDlp()
	if err != nil {
		return h.writer.Write(protocol.NewError(request.JobID, protocol.CodeYtDlpMissing,
			"yt-dlp is not available.", err.Error()))
	}
	ffmpegInfo, err := ffmpeg.Probe(ctx, h.locator)
	if err != nil {
		return h.writer.Write(protocol.NewError(request.JobID, protocol.CodeFFmpegMissing,
			"ffmpeg is not available.", err.Error()))
	}

	jobCtx, cancel := context.WithCancel(ctx)
	h.mu.Lock()
	h.running[request.JobID] = cancel
	h.mu.Unlock()
	h.wait.Add(1)
	go func() {
		defer h.wait.Done()
		defer func() {
			cancel()
			h.mu.Lock()
			delete(h.running, request.JobID)
			h.mu.Unlock()
		}()

		cookiePath, cookieErr := writeCookieFile(request.Cookies)
		if cookieErr != nil {
			_ = h.writer.Write(protocol.NewError(request.JobID, protocol.CodeBadRequest,
				"The browser cookies could not be prepared.", cookieErr.Error()))
			return
		}
		if cookiePath != "" {
			defer os.Remove(cookiePath)
		}

		actualPath := outputPath
		err := runYtDlp(jobCtx, ytDlpPath, ffmpegInfo.Path, request.URL, outputPath, cookiePath, request.UserAgent, func(update ytDlpUpdate) {
			if update.file != "" {
				actualPath = update.file
			}
			if update.percent != nil {
				_ = h.writer.Write(protocol.Progress{
					Type: "progress", JobID: request.JobID, Percent: update.percent, Speed: update.speed,
				})
			}
		})
		// Some public YouTube formats are signed for yt-dlp's extractor client
		// and return 403 when a browser cookie jar or browser UA is forced onto
		// the media request. Preserve authenticated access as the first choice,
		// then retry with yt-dlp's clean client identity only for that precise
		// media-data failure.
		if err != nil && (cookiePath != "" || request.UserAgent != "") && shouldRetryYtDlpAnonymously(err) {
			actualPath = outputPath
			err = runYtDlp(jobCtx, ytDlpPath, ffmpegInfo.Path, request.URL, outputPath, "", "", func(update ytDlpUpdate) {
				if update.file != "" {
					actualPath = update.file
				}
				if update.percent != nil {
					_ = h.writer.Write(protocol.Progress{
						Type: "progress", JobID: request.JobID, Percent: update.percent, Speed: update.speed,
					})
				}
			})
		}
		if err != nil {
			if jobCtx.Err() != nil {
				_ = h.writer.Write(protocol.NewError(request.JobID, protocol.CodeCancelled,
					"The download was cancelled.", ""))
			} else {
				_ = h.writer.Write(protocol.NewError(request.JobID, protocol.CodeYtDlpExit,
					"yt-dlp could not download this video.", err.Error()))
			}
			return
		}
		var size int64
		if info, statErr := os.Stat(actualPath); statErr == nil {
			size = info.Size()
		}
		_ = h.writer.Write(protocol.NewDone(request.JobID, actualPath, size))
	}()
	return nil
}

func (h *Host) handleMux(ctx context.Context, request protocol.Mux) error {
	if request.JobID == "" {
		return h.writer.Write(protocol.NewError("", protocol.CodeBadRequest, "The mux request has no jobId.", ""))
	}
	if len(request.Inputs) == 0 {
		return h.writer.Write(protocol.NewError(request.JobID, protocol.CodeBadRequest,
			"The mux request has no inputs.", ""))
	}

	// Every path is validated before anything touches the filesystem.
	outputPath, err := paths.Sanitize(request.OutputPath, h.roots)
	if err != nil {
		return h.writer.Write(protocol.NewError(request.JobID, protocol.CodePathRejected,
			"The output location is not allowed.", err.Error()))
	}

	inputs := make([]ffmpeg.Input, 0, len(request.Inputs))
	for _, input := range request.Inputs {
		resolved, err := paths.SanitizeInput(input.Path)
		if err != nil {
			return h.writer.Write(protocol.NewError(request.JobID, protocol.CodeInputMissing,
				fmt.Sprintf("Input %q could not be read.", filepath.Base(input.Path)), err.Error()))
		}
		inputs = append(inputs, ffmpeg.Input{Path: resolved, Kind: string(input.Kind)})
	}

	info, err := ffmpeg.Probe(ctx, h.locator)
	if err != nil {
		return h.writer.Write(protocol.NewError(request.JobID, protocol.CodeFFmpegMissing,
			"ffmpeg is not available.", err.Error()))
	}

	jobCtx, cancel := context.WithCancel(ctx)
	h.mu.Lock()
	h.running[request.JobID] = cancel
	h.mu.Unlock()

	h.wait.Add(1)
	go func() {
		defer h.wait.Done()
		defer func() {
			cancel()
			h.mu.Lock()
			delete(h.running, request.JobID)
			h.mu.Unlock()
		}()

		h.runMux(jobCtx, info.Path, request, inputs, outputPath)
	}()

	return nil
}

func (h *Host) runMux(
	ctx context.Context,
	ffmpegPath string,
	request protocol.Mux,
	inputs []ffmpeg.Input,
	outputPath string,
) {
	muxRequest := ffmpeg.MuxRequest{
		Inputs:      inputs,
		OutputPath:  outputPath,
		Container:   containerOf(request.Container, outputPath),
		DurationSec: request.DurationSec,
	}
	if request.Transcode != nil {
		muxRequest.Transcode = &ffmpeg.TranscodeOptions{
			VCodec: request.Transcode.VCodec,
			ACodec: request.Transcode.ACodec,
			CRF:    request.Transcode.CRF,
		}
	}

	err := ffmpeg.Run(ctx, ffmpegPath, muxRequest, func(update ffmpeg.Update) {
		_ = h.writer.Write(protocol.Progress{
			Type:    "progress",
			JobID:   request.JobID,
			Percent: update.Percent,
			Speed:   update.Speed,
		})
	})

	if err != nil {
		if ctx.Err() != nil {
			_ = h.writer.Write(protocol.NewError(request.JobID, protocol.CodeCancelled,
				"The mux was cancelled.", ""))
			return
		}

		var exitErr *ffmpeg.ExitError
		if errors.As(err, &exitErr) {
			// Staged inputs are deliberately left in place on failure, so the
			// job can be diagnosed or retried without downloading again.
			_ = h.writer.Write(protocol.NewError(request.JobID, protocol.CodeFFmpegExit,
				exitErr.Error(), exitErr.Stderr))
			return
		}
		_ = h.writer.Write(protocol.NewError(request.JobID, protocol.CodeFFmpegExit,
			"The mux failed.", err.Error()))
		return
	}

	var size int64
	if info, statErr := os.Stat(outputPath); statErr == nil {
		size = info.Size()
	}

	// Clean up only on success — see above.
	if request.DeleteInputs {
		for _, input := range inputs {
			_ = os.Remove(input.Path)
		}
	}

	_ = h.writer.Write(protocol.NewDone(request.JobID, outputPath, size))
}

func (h *Host) cancel(jobID string) {
	h.mu.Lock()
	cancel, found := h.running[jobID]
	h.mu.Unlock()
	if found {
		cancel()
	}
}

func (h *Host) cancelAll() {
	h.mu.Lock()
	cancels := make([]context.CancelFunc, 0, len(h.running))
	for _, cancel := range h.running {
		cancels = append(cancels, cancel)
	}
	h.mu.Unlock()

	for _, cancel := range cancels {
		cancel()
	}
}

// containerOf prefers the declared container, falling back to the output
// extension so a caller that omits it still gets the mp4 fixups.
func containerOf(declared, outputPath string) string {
	if declared != "" {
		return declared
	}
	switch filepath.Ext(outputPath) {
	case ".mp4", ".m4v":
		return "mp4"
	case ".mkv":
		return "mkv"
	default:
		return ""
	}
}

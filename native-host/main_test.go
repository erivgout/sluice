// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/erivgout/sluice/native-host/ffmpeg"
	"github.com/erivgout/sluice/native-host/protocol"
)

// frame encodes a message the way the browser would.
func frame(t *testing.T, v any) []byte {
	t.Helper()
	payload, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var prefix [4]byte
	binary.LittleEndian.PutUint32(prefix[:], uint32(len(payload)))
	return append(prefix[:], payload...)
}

// readFrames decodes every message the host wrote.
func readFrames(t *testing.T, raw []byte) []map[string]any {
	t.Helper()
	reader := protocol.NewReader(bytes.NewReader(raw))

	var messages []map[string]any
	for {
		payload, err := reader.ReadRaw()
		if err == io.EOF {
			return messages
		}
		if err != nil {
			t.Fatalf("decoding host output: %v", err)
		}
		var message map[string]any
		if err := json.Unmarshal(payload, &message); err != nil {
			t.Fatalf("host wrote invalid JSON: %v", err)
		}
		messages = append(messages, message)
	}
}

func TestRunVersion(t *testing.T) {
	if err := run([]string{"version"}); err != nil {
		t.Fatalf("version: unexpected error: %v", err)
	}
}

func TestRunHelp(t *testing.T) {
	if err := run([]string{"help"}); err != nil {
		t.Fatalf("help: unexpected error: %v", err)
	}
}

func TestRunUnknownCommand(t *testing.T) {
	if err := run([]string{"definitely-not-a-command"}); err == nil {
		t.Fatal("expected an error for an unknown command")
	}
}

func TestRecognizesChromiumNativeMessagingLaunch(t *testing.T) {
	if !isNativeMessagingLaunch([]string{
		"chrome-extension://clgmcnjidcemagmfggcmghiehhchappo/",
		"--parent-window=0",
	}) {
		t.Fatal("expected Chromium's origin and parent-window arguments to select serve mode")
	}
}

func TestRecognizesFirefoxNativeMessagingLaunch(t *testing.T) {
	manifest := filepath.Join(t.TempDir(), "dev.sluice.host.json")
	if !isNativeMessagingLaunch([]string{manifest, "sluice@sluice.invalid"}) {
		t.Fatal("expected Firefox's manifest path and add-on id to select serve mode")
	}
}

func TestDoesNotMistakeCliArgumentsForBrowserLaunch(t *testing.T) {
	for _, args := range [][]string{
		{"install", "--chrome-id", "clgmcnjidcemagmfggcmghiehhchappo"},
		{"probe"},
		{"relative.json", "sluice@sluice.invalid"},
		{filepath.Join(t.TempDir(), "manifest.txt"), "sluice@sluice.invalid"},
	} {
		if isNativeMessagingLaunch(args) {
			t.Fatalf("mistook CLI arguments for a browser launch: %v", args)
		}
	}
}

// --- Framing ---------------------------------------------------------------

func TestFramingRoundTrip(t *testing.T) {
	var buffer bytes.Buffer
	writer := protocol.NewWriter(&buffer)

	sent := []any{
		protocol.Hello{Type: "hello", Version: "1.0.0"},
		protocol.Probe{Type: "probe"},
		protocol.Cancel{Type: "cancel", JobID: "abc"},
	}
	for _, message := range sent {
		if err := writer.Write(message); err != nil {
			t.Fatal(err)
		}
	}

	reader := protocol.NewReader(&buffer)
	for index := range sent {
		payload, err := reader.ReadRaw()
		if err != nil {
			t.Fatalf("message %d: %v", index, err)
		}
		var envelope protocol.Envelope
		if err := json.Unmarshal(payload, &envelope); err != nil {
			t.Fatal(err)
		}
		if envelope.Type == "" {
			t.Fatalf("message %d lost its type", index)
		}
	}
	if _, err := reader.ReadRaw(); err != io.EOF {
		t.Fatalf("expected EOF after the last message, got %v", err)
	}
}

// The length prefix is little-endian regardless of host architecture.
func TestFramingIsLittleEndian(t *testing.T) {
	var buffer bytes.Buffer
	if err := protocol.NewWriter(&buffer).Write(map[string]string{"type": "probe"}); err != nil {
		t.Fatal(err)
	}

	raw := buffer.Bytes()
	length := binary.LittleEndian.Uint32(raw[:4])
	if int(length) != len(raw)-4 {
		t.Fatalf("prefix says %d bytes, payload is %d", length, len(raw)-4)
	}
}

// A hostile or corrupt prefix must not make the host allocate gigabytes.
func TestFramingRefusesOversizedPrefix(t *testing.T) {
	var prefix [4]byte
	binary.LittleEndian.PutUint32(prefix[:], protocol.MaxMessageBytes+1)

	_, err := protocol.NewReader(bytes.NewReader(prefix[:])).ReadRaw()
	if err == nil || !strings.Contains(err.Error(), "1 MiB") {
		t.Fatalf("expected an over-limit error, got %v", err)
	}
}

func TestFramingRefusesOversizedWrite(t *testing.T) {
	huge := map[string]string{"type": "x", "pad": strings.Repeat("a", protocol.MaxMessageBytes)}
	if err := protocol.NewWriter(io.Discard).Write(huge); err == nil {
		t.Fatal("expected an over-limit write to be refused")
	}
}

// A truncated payload is distinct from a clean close between messages.
func TestFramingDetectsTruncation(t *testing.T) {
	var prefix [4]byte
	binary.LittleEndian.PutUint32(prefix[:], 100)
	stream := append(prefix[:], []byte("only a few bytes")...)

	_, err := protocol.NewReader(bytes.NewReader(stream)).ReadRaw()
	if err == nil || err == io.EOF {
		t.Fatalf("expected a truncation error distinct from EOF, got %v", err)
	}
}

// --- Message loop ----------------------------------------------------------

func serveWith(t *testing.T, input []byte, locator *ffmpeg.Locator, roots []string) []map[string]any {
	t.Helper()

	var output bytes.Buffer
	host := NewHost(bytes.NewReader(input), &output, locator, roots)

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	if err := host.Serve(ctx); err != nil {
		t.Fatalf("Serve: %v", err)
	}
	return readFrames(t, output.Bytes())
}

func TestHelloAnswersWithReady(t *testing.T) {
	messages := serveWith(t,
		frame(t, protocol.Hello{Type: "hello", Version: "1.0.0"}),
		ffmpeg.NewLocator(),
		[]string{t.TempDir()},
	)

	if len(messages) != 1 || messages[0]["type"] != "ready" {
		t.Fatalf("expected one ready message, got %v", messages)
	}
	if messages[0]["hostVersion"] != Version {
		t.Errorf("hostVersion = %v, want %q", messages[0]["hostVersion"], Version)
	}
	// The extension needs to know where it may ask for output.
	if _, present := messages[0]["outputRoots"]; !present {
		t.Error("expected ready to carry outputRoots")
	}
}

// The extension must still learn the host is alive, with the ffmpeg problem
// described inside — not a bare error that looks like the host is broken.
func TestProbeReportsMissingFFmpegInsideReady(t *testing.T) {
	locator := &ffmpeg.Locator{LookPath: func(string) (string, error) { return "", exec.ErrNotFound }}
	// Point the override at nothing so the common-locations scan cannot find a
	// real ffmpeg on the machine running the tests.
	locator.Override = filepath.Join(t.TempDir(), "definitely-not-ffmpeg")

	messages := serveWith(t, frame(t, protocol.Probe{Type: "probe"}), locator, []string{t.TempDir()})

	if len(messages) != 1 || messages[0]["type"] != "ready" {
		t.Fatalf("expected a ready message, got %v", messages)
	}
	info, ok := messages[0]["ffmpeg"].(map[string]any)
	if !ok {
		t.Fatalf("ready has no ffmpeg block: %v", messages[0])
	}
	if info["found"] != false {
		t.Errorf("expected found=false, got %v", info["found"])
	}
	reason, _ := info["reason"].(string)
	if reason == "" {
		t.Error("expected a reason the user can act on")
	}
}

func TestUnknownMessageTypeIsRejected(t *testing.T) {
	messages := serveWith(t,
		frame(t, map[string]string{"type": "nonsense"}),
		ffmpeg.NewLocator(),
		[]string{t.TempDir()},
	)

	if len(messages) != 1 || messages[0]["type"] != "error" {
		t.Fatalf("expected an error message, got %v", messages)
	}
	if messages[0]["code"] != protocol.CodeBadRequest {
		t.Errorf("code = %v, want %s", messages[0]["code"], protocol.CodeBadRequest)
	}
}

func TestMalformedJsonIsRejected(t *testing.T) {
	var prefix [4]byte
	body := []byte("{not json")
	binary.LittleEndian.PutUint32(prefix[:], uint32(len(body)))

	messages := serveWith(t, append(prefix[:], body...), ffmpeg.NewLocator(), []string{t.TempDir()})

	if len(messages) != 1 || messages[0]["code"] != protocol.CodeBadRequest {
		t.Fatalf("expected a BAD_REQUEST, got %v", messages)
	}
}

// The path guard has to hold at the protocol boundary, not just in the paths
// package — this is the layer a compromised extension actually reaches.
func TestMuxRefusesOutputOutsideTheRoots(t *testing.T) {
	roots := t.TempDir()
	input := filepath.Join(roots, "in.ts")
	if err := os.WriteFile(input, []byte("data"), 0o600); err != nil {
		t.Fatal(err)
	}

	for _, outputPath := range []string{
		filepath.Join(t.TempDir(), "escape.mp4"),
		filepath.Join(roots, "..", "escape.mp4"),
		"relative.mp4",
		"",
	} {
		messages := serveWith(t, frame(t, protocol.Mux{
			Type:       "mux",
			JobID:      "job-1",
			Inputs:     []protocol.Input{{Path: input, Kind: protocol.KindMuxed}},
			Container:  "mp4",
			OutputPath: outputPath,
		}), ffmpeg.NewLocator(), []string{roots})

		if len(messages) != 1 || messages[0]["type"] != "error" {
			t.Fatalf("output %q: expected an error, got %v", outputPath, messages)
		}
		if messages[0]["code"] != protocol.CodePathRejected {
			t.Errorf("output %q: code = %v, want %s", outputPath, messages[0]["code"], protocol.CodePathRejected)
		}
	}
}

func TestMuxRefusesMissingInput(t *testing.T) {
	roots := t.TempDir()
	messages := serveWith(t, frame(t, protocol.Mux{
		Type:       "mux",
		JobID:      "job-1",
		Inputs:     []protocol.Input{{Path: filepath.Join(roots, "missing.ts"), Kind: protocol.KindMuxed}},
		Container:  "mp4",
		OutputPath: filepath.Join(roots, "out.mp4"),
	}), ffmpeg.NewLocator(), []string{roots})

	if len(messages) != 1 || messages[0]["code"] != protocol.CodeInputMissing {
		t.Fatalf("expected INPUT_MISSING, got %v", messages)
	}
}

func TestMuxRequiresJobIDAndInputs(t *testing.T) {
	roots := t.TempDir()

	for _, request := range []protocol.Mux{
		{Type: "mux", JobID: "", OutputPath: filepath.Join(roots, "out.mp4")},
		{Type: "mux", JobID: "job-1", Inputs: nil, OutputPath: filepath.Join(roots, "out.mp4")},
	} {
		messages := serveWith(t, frame(t, request), ffmpeg.NewLocator(), []string{roots})
		if len(messages) != 1 || messages[0]["code"] != protocol.CodeBadRequest {
			t.Fatalf("expected BAD_REQUEST, got %v", messages)
		}
	}
}

// The full path a real download takes: two staged tracks in, one file out.
func TestMuxEndToEnd(t *testing.T) {
	locator := ffmpeg.NewLocator()
	info, err := ffmpeg.Probe(context.Background(), locator)
	if err != nil {
		t.Skipf("ffmpeg unavailable: %v", err)
	}

	roots := t.TempDir()
	videoOnly := filepath.Join(roots, "video.mp4")
	audioOnly := filepath.Join(roots, "audio.m4a")
	mustRunFFmpeg(t, info.Path, "-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "testsrc=duration=1:size=160x120:rate=10",
		"-c:v", "libx264", "-preset", "ultrafast", videoOnly)
	mustRunFFmpeg(t, info.Path, "-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "aac", audioOnly)

	output := filepath.Join(roots, "final.mp4")
	messages := serveWith(t, frame(t, protocol.Mux{
		Type:  "mux",
		JobID: "job-1",
		Inputs: []protocol.Input{
			{Path: videoOnly, Kind: protocol.KindVideo},
			{Path: audioOnly, Kind: protocol.KindAudio},
		},
		Container:    "mp4",
		OutputPath:   output,
		DurationSec:  1,
		DeleteInputs: true,
	}), locator, []string{roots})

	var done map[string]any
	for _, message := range messages {
		if message["type"] == "error" {
			t.Fatalf("unexpected error message: %v", message)
		}
		if message["type"] == "done" {
			done = message
		}
	}
	if done == nil {
		t.Fatalf("expected a done message, got %v", messages)
	}
	if done["outputPath"] != output {
		t.Errorf("outputPath = %v, want %q", done["outputPath"], output)
	}
	if bytes, ok := done["bytes"].(float64); !ok || bytes <= 0 {
		t.Errorf("expected a non-zero byte count, got %v", done["bytes"])
	}

	if info, err := os.Stat(output); err != nil || info.Size() == 0 {
		t.Fatalf("expected a real output file: %v", err)
	}
	// DeleteInputs was set, and the mux succeeded.
	for _, staged := range []string{videoOnly, audioOnly} {
		if _, err := os.Stat(staged); !os.IsNotExist(err) {
			t.Errorf("expected %s to be cleaned up after a successful mux", staged)
		}
	}
}

// Failures leave the staged inputs alone, so the job can be diagnosed or retried
// without downloading everything again.
func TestMuxKeepsInputsOnFailure(t *testing.T) {
	locator := ffmpeg.NewLocator()
	if _, err := ffmpeg.Probe(context.Background(), locator); err != nil {
		t.Skipf("ffmpeg unavailable: %v", err)
	}

	roots := t.TempDir()
	notMedia := filepath.Join(roots, "in.ts")
	if err := os.WriteFile(notMedia, []byte("not media at all"), 0o600); err != nil {
		t.Fatal(err)
	}

	messages := serveWith(t, frame(t, protocol.Mux{
		Type:         "mux",
		JobID:        "job-1",
		Inputs:       []protocol.Input{{Path: notMedia, Kind: protocol.KindMuxed}},
		Container:    "mp4",
		OutputPath:   filepath.Join(roots, "out.mp4"),
		DeleteInputs: true,
	}), locator, []string{roots})

	var failed bool
	for _, message := range messages {
		if message["type"] == "error" && message["code"] == protocol.CodeFFmpegExit {
			failed = true
			if message["detail"] == "" {
				t.Error("expected ffmpeg's stderr in the error detail")
			}
		}
	}
	if !failed {
		t.Fatalf("expected an FFMPEG_EXIT error, got %v", messages)
	}
	if _, err := os.Stat(notMedia); err != nil {
		t.Error("expected the staged input to survive a failed mux")
	}
}

func mustRunFFmpeg(t *testing.T, name string, args ...string) {
	t.Helper()
	if output, err := exec.Command(name, args...).CombinedOutput(); err != nil {
		t.Fatalf("%s failed: %v\n%s", name, err, output)
	}
}

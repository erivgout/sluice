// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
package ffmpeg

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseVersion(t *testing.T) {
	cases := []struct{ output, want string }{
		{"ffmpeg version 6.1.1-static https://johnvansickle.com/ffmpeg/\nbuilt with gcc", "6.1.1-static"},
		{"ffmpeg version 7.1.1-full_build-www.gyan.dev Copyright (c)", "7.1.1-full_build-www.gyan.dev"},
		{"ffmpeg version n4.4", "n4.4"},
		{"", "unknown"},
		{"something unexpected entirely", "something unexpected entirely"},
	}
	for _, tc := range cases {
		if got := parseVersion(tc.output); got != tc.want {
			t.Errorf("parseVersion(%q) = %q, want %q", tc.output, got, tc.want)
		}
	}
}

func TestLocatorOverrideMustExist(t *testing.T) {
	locator := &Locator{Override: filepath.Join(t.TempDir(), "nope")}
	if _, err := locator.Find(); err == nil {
		t.Fatal("expected a missing override to be refused")
	}
	// The message has to tell the user which variable to fix.
	if _, err := locator.Find(); !strings.Contains(err.Error(), EnvOverride) {
		t.Errorf("expected the error to name %s, got %v", EnvOverride, err)
	}
}

func TestLocatorPrefersOverride(t *testing.T) {
	fake := filepath.Join(t.TempDir(), "my-ffmpeg")
	if err := os.WriteFile(fake, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	locator := &Locator{
		Override: fake,
		LookPath: func(string) (string, error) { t.Fatal("PATH must not be searched when overridden"); return "", nil },
	}
	got, err := locator.Find()
	if err != nil || got != fake {
		t.Fatalf("Find() = %q, %v; want %q", got, err, fake)
	}
}

func TestLocatorReportsWhatItTried(t *testing.T) {
	locator := &Locator{LookPath: func(string) (string, error) { return "", exec.ErrNotFound }}
	_, err := locator.Find()
	if err == nil {
		t.Fatal("expected an error when ffmpeg is nowhere")
	}
	// An actionable message names the fallback and the escape hatch.
	for _, want := range []string{"PATH", EnvOverride} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("expected the error to mention %q, got %v", want, err)
		}
	}
}

func TestBuildArgsDefaultsToStreamCopy(t *testing.T) {
	args := BuildArgs(MuxRequest{
		Inputs:     []Input{{Path: "/tmp/v.ts", Kind: "video"}, {Path: "/tmp/a.m4a", Kind: "audio"}},
		OutputPath: "/out/final.mp4",
		Container:  "mp4",
	})

	joined := strings.Join(args, " ")
	if !strings.Contains(joined, "-c copy") {
		t.Errorf("expected a stream copy by default, got %v", args)
	}
	if strings.Contains(joined, "libx264") {
		t.Errorf("must not transcode unless asked, got %v", args)
	}
	// Progress must come from the machine-readable stream, not stderr.
	if !strings.Contains(joined, "-progress pipe:1") || !strings.Contains(joined, "-nostats") {
		t.Errorf("expected -progress pipe:1 -nostats, got %v", args)
	}
	// The output path is last, as ffmpeg requires.
	if args[len(args)-1] != "/out/final.mp4" {
		t.Errorf("expected the output path last, got %v", args)
	}
}

func TestBuildArgsMapsEachInputStream(t *testing.T) {
	args := BuildArgs(MuxRequest{
		Inputs:     []Input{{Path: "/tmp/v.mp4", Kind: "video"}, {Path: "/tmp/a.mp4", Kind: "audio"}},
		OutputPath: "/out/final.mp4",
		Container:  "mp4",
	})
	joined := strings.Join(args, " ")

	// Without explicit maps, ffmpeg picks one stream per type across all inputs
	// and the second file is silently dropped.
	if !strings.Contains(joined, "-map 0:v:0") || !strings.Contains(joined, "-map 1:a:0") {
		t.Errorf("expected explicit per-input maps, got %v", args)
	}
}

func TestBuildArgsMuxedInputTakesBothStreamsOptionally(t *testing.T) {
	args := BuildArgs(MuxRequest{
		Inputs:     []Input{{Path: "/tmp/both.ts", Kind: "muxed"}},
		OutputPath: "/out/final.mp4",
		Container:  "mp4",
	})
	joined := strings.Join(args, " ")

	// The '?' suffix keeps a video-only source from failing the whole mux.
	if !strings.Contains(joined, "-map 0:v:0?") || !strings.Contains(joined, "-map 0:a:0?") {
		t.Errorf("expected optional stream maps for a muxed input, got %v", args)
	}
}

func TestBuildArgsMp4Fixups(t *testing.T) {
	args := strings.Join(BuildArgs(MuxRequest{
		Inputs:     []Input{{Path: "/tmp/v.ts", Kind: "muxed"}},
		OutputPath: "/out/final.mp4",
		Container:  "mp4",
	}), " ")

	// MPEG-TS carries AAC in ADTS framing, which MP4 cannot hold.
	if !strings.Contains(args, "aac_adtstoasc") {
		t.Error("expected the ADTS-to-ASC bitstream filter for an mp4 container")
	}
	if !strings.Contains(args, "+faststart") {
		t.Error("expected +faststart so the result is seekable immediately")
	}
}

func TestBuildArgsFragmentedMp4SkipsTheADTSFilter(t *testing.T) {
	args := strings.Join(BuildArgs(MuxRequest{
		Inputs: []Input{
			{Path: "/tmp/staging/job-video-0.mp4", Kind: "video"},
			{Path: "/tmp/staging/job-audio-0.m4a", Kind: "audio"},
		},
		OutputPath: "/out/final.mp4",
		Container:  "mp4",
	}), " ")

	// fMP4 audio is already in ASC form. Filtering it fails the entire mux and
	// leaves the user with a separate video file and audio file.
	if strings.Contains(args, "aac_adtstoasc") {
		t.Error("the ADTS-to-ASC filter must not be applied to fragmented MP4 input")
	}
	if !strings.Contains(args, "+faststart") {
		t.Error("expected +faststart so the result is seekable immediately")
	}
}

func TestBuildArgsMkvSkipsMp4Fixups(t *testing.T) {
	args := strings.Join(BuildArgs(MuxRequest{
		Inputs:     []Input{{Path: "/tmp/v.ts", Kind: "muxed"}},
		OutputPath: "/out/final.mkv",
		Container:  "mkv",
	}), " ")

	if strings.Contains(args, "aac_adtstoasc") || strings.Contains(args, "faststart") {
		t.Error("mp4-specific options must not leak into other containers")
	}
}

func TestBuildArgsTranscodeIsOptIn(t *testing.T) {
	crf := 23
	args := strings.Join(BuildArgs(MuxRequest{
		Inputs:     []Input{{Path: "/tmp/v.ts", Kind: "muxed"}},
		OutputPath: "/out/final.mp4",
		Container:  "mp4",
		Transcode:  &TranscodeOptions{VCodec: "libx264", CRF: &crf},
	}), " ")

	if !strings.Contains(args, "-c:v libx264") || !strings.Contains(args, "-crf 23") {
		t.Errorf("expected the requested transcode options, got %s", args)
	}
	if strings.Contains(args, "-c copy") {
		t.Errorf("must not also pass -c copy when transcoding, got %s", args)
	}
}

// The whole point of an argv slice is that a path cannot become more arguments.
func TestBuildArgsKeepsHostilePathsAsSingleArguments(t *testing.T) {
	hostile := "/tmp/a b; rm -rf ~ && echo pwned.mp4"
	args := BuildArgs(MuxRequest{
		Inputs:     []Input{{Path: hostile, Kind: "muxed"}},
		OutputPath: hostile,
		Container:  "mp4",
	})

	count := 0
	for _, arg := range args {
		if arg == hostile {
			count++
		}
	}
	if count != 2 {
		t.Fatalf("expected the path to survive as exactly two whole arguments, got %v", args)
	}
}

func TestWriteConcatList(t *testing.T) {
	dir := t.TempDir()
	listPath, err := WriteConcatList(dir, []string{
		filepath.Join(dir, "a.ts"),
		filepath.Join(dir, "b.ts"),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer os.Remove(listPath)

	content, err := os.ReadFile(listPath)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(content)), "\n")
	if len(lines) != 2 {
		t.Fatalf("expected one line per segment, got %q", content)
	}
	for _, line := range lines {
		if !strings.HasPrefix(line, "file '") || !strings.HasSuffix(line, "'") {
			t.Errorf("malformed concat line: %q", line)
		}
	}
}

func TestWriteConcatListRejectsEmpty(t *testing.T) {
	if _, err := WriteConcatList(t.TempDir(), nil); err == nil {
		t.Fatal("expected an empty segment list to be refused")
	}
}

func TestEscapeConcatPath(t *testing.T) {
	cases := []struct{ in, want string }{
		{"/tmp/plain.ts", "/tmp/plain.ts"},
		// A quote must be closed, escaped and reopened.
		{"/tmp/it's.ts", `/tmp/it'\''s.ts`},
		// Backslashes are the demuxer's escape character, so Windows paths are
		// normalised rather than left to be misread.
		{`C:\Users\me\a.ts`, "C:/Users/me/a.ts"},
	}
	for _, tc := range cases {
		if got := escapeConcatPath(tc.in); got != tc.want {
			t.Errorf("escapeConcatPath(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestConcatArgsAllowsAbsolutePaths(t *testing.T) {
	args := strings.Join(ConcatArgs("/tmp/list.txt", "/out/x.mp4", false), " ")
	// Without -safe 0 the demuxer refuses absolute paths outside its own dir.
	if !strings.Contains(args, "-f concat") || !strings.Contains(args, "-safe 0") {
		t.Errorf("expected the concat demuxer with -safe 0, got %s", args)
	}
}

func TestParseProgress(t *testing.T) {
	stream := strings.NewReader(strings.Join([]string{
		"frame=30",
		"out_time_us=5000000",
		"speed=1.8x",
		"progress=continue",
		"out_time_us=10000000",
		"speed=2.0x",
		"progress=end",
	}, "\n"))

	var updates []Update
	parseProgress(stream, 10, func(u Update) { updates = append(updates, u) })

	if len(updates) != 2 {
		t.Fatalf("expected one update per progress block, got %d", len(updates))
	}
	if updates[0].Percent == nil || *updates[0].Percent != 50 {
		t.Errorf("expected 50%%, got %v", updates[0].Percent)
	}
	if updates[0].Speed != "1.8x" {
		t.Errorf("expected the speed to be carried, got %q", updates[0].Speed)
	}
	if updates[1].Percent == nil || *updates[1].Percent != 100 {
		t.Errorf("expected 100%%, got %v", updates[1].Percent)
	}
}

// An invented percentage is worse than none.
func TestParseProgressOmitsPercentWithoutDuration(t *testing.T) {
	stream := strings.NewReader("out_time_us=5000000\nspeed=1.0x\nprogress=end\n")

	var updates []Update
	parseProgress(stream, 0, func(u Update) { updates = append(updates, u) })

	if len(updates) != 1 {
		t.Fatalf("expected one update, got %d", len(updates))
	}
	if updates[0].Percent != nil {
		t.Errorf("expected no percentage without a duration, got %v", *updates[0].Percent)
	}
	if updates[0].Speed != "1.0x" {
		t.Errorf("expected the speed to still be reported, got %q", updates[0].Speed)
	}
}

func TestParseProgressClampsOvershoot(t *testing.T) {
	stream := strings.NewReader("out_time_us=99000000\nprogress=end\n")
	var updates []Update
	parseProgress(stream, 10, func(u Update) { updates = append(updates, u) })

	if updates[0].Percent == nil || *updates[0].Percent != 100 {
		t.Fatalf("expected the percentage clamped to 100, got %v", updates[0].Percent)
	}
}

func TestBoundedTailKeepsTheEnd(t *testing.T) {
	tail := &boundedTail{limit: 10}
	_, _ = tail.Write([]byte("0123456789ABCDEF"))
	if got := tail.String(); got != "6789ABCDEF" {
		t.Fatalf("expected the last 10 bytes, got %q", got)
	}
}

// --- Integration: a real mux, verified with ffprobe -------------------------

// ffprobeStreams returns the codec_type of every stream in a file.
func ffprobeStreams(t *testing.T, ffprobePath, file string) []string {
	t.Helper()

	output, err := exec.Command(ffprobePath,
		"-v", "error",
		"-show_entries", "stream=codec_type",
		"-of", "json",
		file,
	).Output()
	if err != nil {
		t.Fatalf("ffprobe failed on %s: %v", file, err)
	}

	var parsed struct {
		Streams []struct {
			CodecType string `json:"codec_type"`
		} `json:"streams"`
	}
	if err := json.Unmarshal(output, &parsed); err != nil {
		t.Fatalf("parsing ffprobe output: %v", err)
	}

	kinds := make([]string, 0, len(parsed.Streams))
	for _, stream := range parsed.Streams {
		kinds = append(kinds, stream.CodecType)
	}
	return kinds
}

// M5 acceptance, proven at the layer that does the work: separate audio and
// video in, one file with both streams out, verified with ffprobe rather than
// by trusting ffmpeg's exit code.
func TestMuxesSeparateTracksIntoOnePlayableFile(t *testing.T) {
	locator := NewLocator()
	info, err := Probe(context.Background(), locator)
	if err != nil {
		t.Skipf("ffmpeg unavailable: %v", err)
	}
	ffprobePath := FFprobePath(info.Path)
	if _, err := os.Stat(ffprobePath); err != nil {
		t.Skipf("ffprobe unavailable beside ffmpeg: %v", err)
	}

	dir := t.TempDir()
	videoOnly := filepath.Join(dir, "video.mp4")
	audioOnly := filepath.Join(dir, "audio.m4a")

	// Synthetic sources, same as the project's test corpus. No third-party media.
	mustRun(t, info.Path, "-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=15",
		"-c:v", "libx264", "-preset", "ultrafast", videoOnly)
	mustRun(t, info.Path, "-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "sine=frequency=440:duration=2",
		"-c:a", "aac", audioOnly)

	if kinds := ffprobeStreams(t, ffprobePath, videoOnly); len(kinds) != 1 || kinds[0] != "video" {
		t.Fatalf("fixture should be video-only, got %v", kinds)
	}
	if kinds := ffprobeStreams(t, ffprobePath, audioOnly); len(kinds) != 1 || kinds[0] != "audio" {
		t.Fatalf("fixture should be audio-only, got %v", kinds)
	}

	output := filepath.Join(dir, "final.mp4")
	var updates []Update
	err = Run(context.Background(), info.Path, MuxRequest{
		Inputs: []Input{
			{Path: videoOnly, Kind: "video"},
			{Path: audioOnly, Kind: "audio"},
		},
		OutputPath:  output,
		Container:   "mp4",
		DurationSec: 2,
	}, func(u Update) { updates = append(updates, u) })
	if err != nil {
		t.Fatalf("mux failed: %v", err)
	}

	kinds := ffprobeStreams(t, ffprobePath, output)
	if len(kinds) != 2 {
		t.Fatalf("expected exactly two streams in the muxed output, got %v", kinds)
	}
	hasVideo, hasAudio := false, false
	for _, kind := range kinds {
		hasVideo = hasVideo || kind == "video"
		hasAudio = hasAudio || kind == "audio"
	}
	if !hasVideo || !hasAudio {
		t.Fatalf("expected both a video and an audio stream, got %v", kinds)
	}

	if info, err := os.Stat(output); err != nil || info.Size() == 0 {
		t.Fatalf("expected a non-empty output file: %v", err)
	}
	if len(updates) == 0 {
		t.Error("expected at least one progress update from -progress pipe:1")
	}
}

func TestMuxRemovesPartialOutputOnFailure(t *testing.T) {
	info, err := Probe(context.Background(), NewLocator())
	if err != nil {
		t.Skipf("ffmpeg unavailable: %v", err)
	}

	dir := t.TempDir()
	notMedia := filepath.Join(dir, "input.mp4")
	if err := os.WriteFile(notMedia, []byte("this is not a media file"), 0o600); err != nil {
		t.Fatal(err)
	}
	output := filepath.Join(dir, "final.mp4")

	err = Run(context.Background(), info.Path, MuxRequest{
		Inputs:     []Input{{Path: notMedia, Kind: "muxed"}},
		OutputPath: output,
		Container:  "mp4",
	}, nil)
	if err == nil {
		t.Fatal("expected the mux to fail on a non-media input")
	}

	var exitErr *ExitError
	if !asExitError(err, &exitErr) {
		t.Fatalf("expected an ExitError carrying ffmpeg's stderr, got %T: %v", err, err)
	}
	if exitErr.Stderr == "" {
		t.Error("expected ffmpeg's stderr to be captured for diagnosis")
	}

	// A truncated file left behind looks like a download that will not play.
	if _, err := os.Stat(output); !os.IsNotExist(err) {
		t.Errorf("expected the partial output to be removed, stat gave %v", err)
	}
}

func TestConcatProducesOneFile(t *testing.T) {
	info, err := Probe(context.Background(), NewLocator())
	if err != nil {
		t.Skipf("ffmpeg unavailable: %v", err)
	}

	dir := t.TempDir()
	var segments []string
	for i := range 3 {
		segment := filepath.Join(dir, "seg"+string(rune('0'+i))+".ts")
		mustRun(t, info.Path, "-hide_banner", "-loglevel", "error", "-y",
			"-f", "lavfi", "-i", "testsrc=duration=1:size=160x120:rate=10",
			"-c:v", "libx264", "-preset", "ultrafast", "-f", "mpegts", segment)
		segments = append(segments, segment)
	}

	listPath, err := WriteConcatList(dir, segments)
	if err != nil {
		t.Fatal(err)
	}
	defer os.Remove(listPath)

	output := filepath.Join(dir, "joined.ts")
	mustRun(t, info.Path, ConcatArgs(listPath, output, false)...)

	joined, err := os.Stat(output)
	if err != nil {
		t.Fatalf("expected a concatenated file: %v", err)
	}
	// The result must be bigger than any single input, i.e. really joined.
	first, err := os.Stat(segments[0])
	if err != nil {
		t.Fatal(err)
	}
	if joined.Size() <= first.Size() {
		t.Errorf("expected the concatenation to exceed one segment: %d vs %d", joined.Size(), first.Size())
	}
}

func mustRun(t *testing.T, name string, args ...string) {
	t.Helper()
	if output, err := exec.Command(name, args...).CombinedOutput(); err != nil {
		t.Fatalf("%s %v failed: %v\n%s", name, args, err, output)
	}
}

func asExitError(err error, target **ExitError) bool {
	for err != nil {
		if exitErr, ok := err.(*ExitError); ok {
			*target = exitErr
			return true
		}
		unwrapper, ok := err.(interface{ Unwrap() error })
		if !ok {
			return false
		}
		err = unwrapper.Unwrap()
	}
	return false
}

// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
package ffmpeg

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// WriteConcatList writes an ffmpeg concat-demuxer list file and returns its path.
//
// This exists instead of a `concat:a|b|c` protocol string because that string
// grows with the segment count and blows past the platform argv limit on a long
// video — around 32k on Windows, 128k–2MB on Unix. A thousand segments with
// long CDN paths clears it easily, and the failure mode is an opaque "argument
// list too long" a long way from the cause.
//
// The caller is responsible for removing the returned file.
func WriteConcatList(directory string, segmentPaths []string) (string, error) {
	if len(segmentPaths) == 0 {
		return "", fmt.Errorf("a concat list needs at least one segment")
	}

	file, err := os.CreateTemp(directory, "sluice-concat-*.txt")
	if err != nil {
		return "", fmt.Errorf("creating the concat list: %w", err)
	}
	defer file.Close()

	var builder strings.Builder
	for _, path := range segmentPaths {
		absolute, err := filepath.Abs(path)
		if err != nil {
			_ = os.Remove(file.Name())
			return "", fmt.Errorf("resolving %q: %w", path, err)
		}
		builder.WriteString("file '")
		builder.WriteString(escapeConcatPath(absolute))
		builder.WriteString("'\n")
	}

	if _, err := file.WriteString(builder.String()); err != nil {
		_ = os.Remove(file.Name())
		return "", fmt.Errorf("writing the concat list: %w", err)
	}
	return file.Name(), nil
}

// escapeConcatPath quotes a path for the concat demuxer's `file '...'` syntax.
//
// The format is its own little language: a single quote inside a path has to be
// closed, escaped and reopened. Backslashes are normalised to forward slashes
// because the demuxer treats a backslash as an escape character, which makes
// every Windows path a source of silent breakage.
func escapeConcatPath(path string) string {
	normalised := strings.ReplaceAll(path, `\`, "/")
	return strings.ReplaceAll(normalised, "'", `'\''`)
}

// ConcatArgs builds the argv for concatenating a list file into one output.
func ConcatArgs(listPath, outputPath string, durationKnown bool) []string {
	args := []string{
		"-hide_banner",
		"-nostdin",
		"-loglevel", "error",
		"-progress", "pipe:1",
		"-nostats",
		"-y",
		"-f", "concat",
		// The list references absolute paths outside the list's own directory,
		// which the demuxer refuses without this.
		"-safe", "0",
		"-i", listPath,
		"-c", "copy",
	}
	_ = durationKnown
	return append(args, outputPath)
}

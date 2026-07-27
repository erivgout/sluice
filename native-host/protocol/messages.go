// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
package protocol

import "encoding/json"

// Error codes, mirroring the table in docs/protocol.md. `Code` is stable and
// machine-readable; `Message` is what the user sees.
const (
	CodeFFmpegMissing = "FFMPEG_MISSING"
	CodeFFmpegExit    = "FFMPEG_EXIT"
	CodeBadRequest    = "BAD_REQUEST"
	CodePathRejected  = "PATH_REJECTED"
	CodeInputMissing  = "INPUT_MISSING"
	CodeCancelled     = "CANCELLED"
	CodeYtDlpMissing  = "YTDLP_MISSING"
	CodeYtDlpExit     = "YTDLP_EXIT"
)

// Envelope is enough of any inbound message to dispatch on.
type Envelope struct {
	Type string `json:"type"`
}

// --- Extension -> host ---

type Hello struct {
	Type    string `json:"type"`
	Version string `json:"version"`
}

type Probe struct {
	Type string `json:"type"`
}

// InputKind is the role a muxer input plays.
type InputKind string

const (
	KindVideo InputKind = "video"
	KindAudio InputKind = "audio"
	KindMuxed InputKind = "muxed"
)

type Input struct {
	Path string    `json:"path"`
	Kind InputKind `json:"kind"`
}

// Transcode is opt-in and never inferred; nil means the default `-c copy`.
type Transcode struct {
	VCodec string `json:"vcodec,omitempty"`
	ACodec string `json:"acodec,omitempty"`
	CRF    *int   `json:"crf,omitempty"`
}

type Mux struct {
	Type       string     `json:"type"`
	JobID      string     `json:"jobId"`
	Inputs     []Input    `json:"inputs"`
	Container  string     `json:"container"`
	Transcode  *Transcode `json:"transcode"`
	OutputPath string     `json:"outputPath"`
	// DurationSec lets the host report percentage progress. Optional: without
	// it, progress carries elapsed time but no percentage, which is honest
	// rather than invented.
	DurationSec float64 `json:"durationSec,omitempty"`
	// DeleteInputs asks the host to remove the staged inputs after a successful
	// mux. Failures always leave them, for debugging.
	DeleteInputs bool `json:"deleteInputs,omitempty"`
}

type Cancel struct {
	Type  string `json:"type"`
	JobID string `json:"jobId"`
}

type DownloadURL struct {
	Type       string   `json:"type"`
	JobID      string   `json:"jobId"`
	URL        string   `json:"url"`
	OutputPath string   `json:"outputPath"`
	UserAgent  string   `json:"userAgent,omitempty"`
	Cookies    []Cookie `json:"cookies,omitempty"`
}

type Cookie struct {
	Domain         string  `json:"domain"`
	Path           string  `json:"path"`
	Name           string  `json:"name"`
	Value          string  `json:"value"`
	Secure         bool    `json:"secure"`
	ExpirationDate float64 `json:"expirationDate,omitempty"`
}

// --- Host -> extension ---

type FFmpegInfo struct {
	Found   bool   `json:"found"`
	Version string `json:"version,omitempty"`
	Path    string `json:"path,omitempty"`
	// Reason is shown to the user verbatim when Found is false. "Install the
	// companion app" is not an acceptable message when the real problem is
	// "ffmpeg is not on PATH".
	Reason string `json:"reason,omitempty"`
}

type Ready struct {
	Type        string     `json:"type"`
	HostVersion string     `json:"hostVersion"`
	FFmpeg      FFmpegInfo `json:"ffmpeg"`
	YtDlp       FFmpegInfo `json:"ytDlp"`
	// OutputRoots are the directories the host will accept writes into, so the
	// extension can propose a valid path instead of guessing and being refused.
	OutputRoots []string `json:"outputRoots,omitempty"`
}

type Progress struct {
	Type    string   `json:"type"`
	JobID   string   `json:"jobId"`
	Percent *float64 `json:"percent,omitempty"`
	Speed   string   `json:"speed,omitempty"`
}

type Done struct {
	Type       string `json:"type"`
	JobID      string `json:"jobId"`
	OutputPath string `json:"outputPath"`
	Bytes      int64  `json:"bytes"`
}

type Error struct {
	Type    string `json:"type"`
	JobID   string `json:"jobId,omitempty"`
	Code    string `json:"code"`
	Message string `json:"message"`
	Detail  string `json:"detail,omitempty"`
}

func NewReady(hostVersion string, info, ytDlp FFmpegInfo, roots []string) Ready {
	return Ready{Type: "ready", HostVersion: hostVersion, FFmpeg: info, YtDlp: ytDlp, OutputRoots: roots}
}

func NewError(jobID, code, message, detail string) Error {
	return Error{Type: "error", JobID: jobID, Code: code, Message: message, Detail: detail}
}

func NewDone(jobID, outputPath string, bytes int64) Done {
	return Done{Type: "done", JobID: jobID, OutputPath: outputPath, Bytes: bytes}
}

// Decode unmarshals a payload into v.
func Decode(payload []byte, v any) error {
	return json.Unmarshal(payload, v)
}

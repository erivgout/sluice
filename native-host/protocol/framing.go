// Package protocol implements the native messaging wire format described in
// docs/protocol.md: a 4-byte little-endian length prefix followed by that many
// bytes of UTF-8 JSON, in both directions.
//
// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
package protocol

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sync"
)

// MaxMessageBytes is the cap Chrome enforces on a single native message. We
// enforce it on both directions: reading, so a hostile or corrupt length prefix
// cannot make us allocate gigabytes; writing, so an oversized message fails here
// with a clear error rather than being silently dropped by the browser.
const MaxMessageBytes = 1 << 20 // 1 MiB

// ErrMessageTooLarge is returned when a frame exceeds MaxMessageBytes.
var ErrMessageTooLarge = errors.New("message exceeds the 1 MiB native messaging limit")

// Reader decodes length-prefixed messages from a stream.
type Reader struct {
	source io.Reader
}

func NewReader(source io.Reader) *Reader {
	return &Reader{source: source}
}

// ReadRaw returns the next message's JSON payload. It returns io.EOF when the
// stream ends cleanly between messages, which is how the browser signals that
// the port has closed.
func (r *Reader) ReadRaw() ([]byte, error) {
	var length uint32
	if err := binary.Read(r.source, binary.LittleEndian, &length); err != nil {
		// io.EOF here means a clean close; anything else is a truncated prefix.
		if errors.Is(err, io.EOF) {
			return nil, io.EOF
		}
		return nil, fmt.Errorf("reading length prefix: %w", err)
	}

	if length > MaxMessageBytes {
		return nil, fmt.Errorf("%w: %d bytes", ErrMessageTooLarge, length)
	}

	payload := make([]byte, length)
	// ReadFull turns a short read into ErrUnexpectedEOF, which is what a
	// truncated message is — distinct from the clean EOF above.
	if _, err := io.ReadFull(r.source, payload); err != nil {
		return nil, fmt.Errorf("reading %d byte payload: %w", length, err)
	}
	return payload, nil
}

// Writer encodes length-prefixed messages to a stream. It is safe for
// concurrent use: progress updates are emitted from the ffmpeg goroutine while
// the main loop may be replying to another message, and interleaving two frames
// on the same pipe would corrupt both.
type Writer struct {
	mu   sync.Mutex
	sink io.Writer
}

func NewWriter(sink io.Writer) *Writer {
	return &Writer{sink: sink}
}

// Write marshals v and emits it as one frame.
func (w *Writer) Write(v any) error {
	payload, err := json.Marshal(v)
	if err != nil {
		return fmt.Errorf("encoding message: %w", err)
	}
	if len(payload) > MaxMessageBytes {
		return fmt.Errorf("%w: %d bytes", ErrMessageTooLarge, len(payload))
	}

	w.mu.Lock()
	defer w.mu.Unlock()

	var prefix [4]byte
	binary.LittleEndian.PutUint32(prefix[:], uint32(len(payload)))
	if _, err := w.sink.Write(prefix[:]); err != nil {
		return fmt.Errorf("writing length prefix: %w", err)
	}
	if _, err := w.sink.Write(payload); err != nil {
		return fmt.Errorf("writing payload: %w", err)
	}
	if flusher, ok := w.sink.(interface{ Flush() error }); ok {
		return flusher.Flush()
	}
	return nil
}

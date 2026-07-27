// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/erivgout/sluice/native-host/protocol"
)

func TestValidYouTubeURL(t *testing.T) {
	for _, raw := range []string{
		"https://www.youtube.com/watch?v=abc",
		"https://youtube.com/watch?v=abc",
		"https://youtu.be/abc",
	} {
		if !validYouTubeURL(raw) {
			t.Fatalf("expected valid URL: %s", raw)
		}
	}
	for _, raw := range []string{
		"http://youtube.com/watch?v=abc",
		"https://youtube.example/watch?v=abc",
		"https://example.com/?next=youtube.com/watch?v=abc",
	} {
		if validYouTubeURL(raw) {
			t.Fatalf("expected rejected URL: %s", raw)
		}
	}
}

func TestWriteCookieFileRestrictsDomainsAndNewlines(t *testing.T) {
	path, err := writeCookieFile([]protocol.Cookie{
		{Domain: ".youtube.com", Path: "/", Name: "SID", Value: "safe", Secure: true},
		{Domain: ".example.com", Path: "/", Name: "secret", Value: "must-not-leak"},
		{Domain: ".youtube.com", Path: "/", Name: "bad\nname", Value: "injected"},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer os.Remove(path)
	payload, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	text := string(payload)
	if !strings.Contains(text, "\tSID\tsafe\n") {
		t.Fatalf("expected YouTube cookie, got %q", text)
	}
	if strings.Contains(text, "must-not-leak") || strings.Contains(text, "injected") {
		t.Fatalf("unsafe cookie reached file: %q", text)
	}
}

func TestValidUserAgent(t *testing.T) {
	if got := validUserAgent("  Mozilla/5.0 Test  "); got != "Mozilla/5.0 Test" {
		t.Fatalf("unexpected normalized user agent %q", got)
	}
	for _, raw := range []string{"", "bad\nheader", strings.Repeat("x", 1025)} {
		if got := validUserAgent(raw); got != "" {
			t.Fatalf("expected rejected user agent, got %q", got)
		}
	}
}

func TestShouldRetryYtDlpAnonymously(t *testing.T) {
	retryable := &ytDlpExitError{
		cause:      errors.New("exit status 1"),
		diagnostic: "ERROR: unable to download video data: HTTP Error 403: Forbidden",
	}
	if !shouldRetryYtDlpAnonymously(retryable) {
		t.Fatal("expected media-data 403 to retry anonymously")
	}
	for _, err := range []error{
		errors.New("HTTP Error 403: Forbidden"),
		&ytDlpExitError{cause: errors.New("exit status 1"), diagnostic: "Video unavailable"},
		&ytDlpExitError{cause: errors.New("exit status 1"), diagnostic: "HTTP Error 404: Not Found"},
	} {
		if shouldRetryYtDlpAnonymously(err) {
			t.Fatalf("unexpected anonymous retry for %v", err)
		}
	}
}

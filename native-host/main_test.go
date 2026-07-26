// Copyright (C) 2026 the openvdh authors.
// SPDX-License-Identifier: GPL-3.0-or-later
package main

import "testing"

func TestRunVersion(t *testing.T) {
	if err := run([]string{"version"}); err != nil {
		t.Fatalf("version: unexpected error: %v", err)
	}
}

func TestRunUnknownCommand(t *testing.T) {
	err := run([]string{"definitely-not-a-command"})
	if err == nil {
		t.Fatal("expected an error for an unknown command")
	}
}

// The milestone-4 surfaces must fail loudly rather than silently no-op, so the
// extension's probe can distinguish "not implemented" from "worked".
func TestUnimplementedCommandsError(t *testing.T) {
	for _, command := range []string{"serve", "install", "uninstall"} {
		if err := run([]string{command}); err == nil {
			t.Errorf("%s: expected an error until milestone 4 implements it", command)
		}
	}
}

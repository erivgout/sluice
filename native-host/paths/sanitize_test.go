// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
package paths

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// The bias here matches the guard in packages/manifests: prove that things get
// REFUSED. A false negative writes a file somewhere it should not be.
func TestSanitizeRejects(t *testing.T) {
	root := t.TempDir()

	cases := []struct {
		name string
		path string
	}{
		{"empty", ""},
		{"whitespace only", "   "},
		{"relative", "output.mp4"},
		{"relative with subdirectory", "sub/output.mp4"},
		{"traversal in the middle", filepath.Join(root, "..", "escape.mp4")},
		{"traversal that cleans away", filepath.Join(root, "a", "..", "..", "escape.mp4")},
		{"bare parent", ".."},
		{"windows-style traversal", root + `\..\escape.mp4`},
		{"outside the roots", filepath.Join(os.TempDir(), "elsewhere-"+t.Name()+".mp4")},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got, err := Sanitize(tc.path, []string{root}); err == nil {
				t.Fatalf("expected %q to be refused, got %q", tc.path, got)
			}
		})
	}
}

// A prefix test would say "/x/Downloads-evil" is inside "/x/Downloads".
func TestSanitizeRejectsSiblingWithSharedPrefix(t *testing.T) {
	parent := t.TempDir()
	allowed := filepath.Join(parent, "Downloads")
	sibling := filepath.Join(parent, "Downloads-evil")
	for _, dir := range []string{allowed, sibling} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	if _, err := Sanitize(filepath.Join(sibling, "out.mp4"), []string{allowed}); err == nil {
		t.Fatal("expected a sibling directory sharing a name prefix to be refused")
	}
}

func TestSanitizeAccepts(t *testing.T) {
	root := t.TempDir()
	nested := filepath.Join(root, "sub")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}

	for _, path := range []string{
		filepath.Join(root, "out.mp4"),
		filepath.Join(nested, "out.mp4"),
		filepath.Join(root, "my..movie.mp4"), // ".." inside a name, not an element
	} {
		got, err := Sanitize(path, []string{root})
		if err != nil {
			t.Fatalf("expected %q to be accepted: %v", path, err)
		}
		if !filepath.IsAbs(got) {
			t.Fatalf("expected an absolute result, got %q", got)
		}
	}
}

func TestSanitizeRequiresConfiguredRoots(t *testing.T) {
	if _, err := Sanitize(filepath.Join(t.TempDir(), "a.mp4"), nil); err != ErrNoRootsConfig {
		t.Fatalf("expected ErrNoRootsConfig, got %v", err)
	}
}

// The exploit the symlink rule exists for: every other check passes, and the
// write lands on the link's target.
func TestSanitizeResolvesSymlinkedParent(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("creating symlinks on Windows needs elevation")
	}

	root := t.TempDir()
	outside := t.TempDir()
	link := filepath.Join(root, "escape")
	if err := os.Symlink(outside, link); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	if got, err := Sanitize(filepath.Join(link, "out.mp4"), []string{root}); err == nil {
		t.Fatalf("expected a symlinked parent pointing outside the roots to be refused, got %q", got)
	}
}

func TestSanitizeResolvesSymlinkedTarget(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("creating symlinks on Windows needs elevation")
	}

	root := t.TempDir()
	outside := filepath.Join(t.TempDir(), "secret.txt")
	if err := os.WriteFile(outside, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(root, "out.mp4")
	if err := os.Symlink(outside, link); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	if got, err := Sanitize(link, []string{root}); err == nil {
		t.Fatalf("expected a symlinked destination outside the roots to be refused, got %q", got)
	}
}

// A symlink that stays inside the allow-list is fine; the point is where it
// lands, not that a link was involved.
func TestSanitizeAcceptsSymlinkWithinRoots(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("creating symlinks on Windows needs elevation")
	}

	root := t.TempDir()
	real := filepath.Join(root, "real")
	if err := os.MkdirAll(real, 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(root, "link")
	if err := os.Symlink(real, link); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	got, err := Sanitize(filepath.Join(link, "out.mp4"), []string{root})
	if err != nil {
		t.Fatalf("expected a symlink staying inside the roots to be accepted: %v", err)
	}
	if !strings.HasSuffix(got, filepath.Join("real", "out.mp4")) {
		t.Fatalf("expected the resolved path, got %q", got)
	}
}

func TestSanitizeRefusesNonRegularTarget(t *testing.T) {
	root := t.TempDir()
	directory := filepath.Join(root, "adirectory")
	if err := os.MkdirAll(directory, 0o755); err != nil {
		t.Fatal(err)
	}

	if _, err := Sanitize(directory, []string{root}); err == nil {
		t.Fatal("expected writing over a directory to be refused")
	}
}

func TestSanitizeRefusesMissingParent(t *testing.T) {
	root := t.TempDir()
	if _, err := Sanitize(filepath.Join(root, "nope", "out.mp4"), []string{root}); err == nil {
		t.Fatal("expected a missing output directory to be refused")
	}
}

func TestSanitizeAcceptsMultipleRoots(t *testing.T) {
	first, second := t.TempDir(), t.TempDir()
	if _, err := Sanitize(filepath.Join(second, "out.mp4"), []string{first, second}); err != nil {
		t.Fatalf("expected the second root to be honoured: %v", err)
	}
}

func TestSanitizeIgnoresNonexistentRoots(t *testing.T) {
	root := t.TempDir()
	roots := []string{filepath.Join(root, "missing"), root, ""}
	if _, err := Sanitize(filepath.Join(root, "out.mp4"), roots); err != nil {
		t.Fatalf("expected a nonexistent root to be skipped rather than fatal: %v", err)
	}
}

func TestReservedWindowsNames(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("device names are only special on Windows")
	}
	root := t.TempDir()
	for _, name := range []string{"CON", "con.mp4", "NUL.mp4", "lpt1.mkv"} {
		if _, err := Sanitize(filepath.Join(root, name), []string{root}); err == nil {
			t.Errorf("expected %q to be refused as a reserved device name", name)
		}
	}
}

func TestSanitizeInput(t *testing.T) {
	root := t.TempDir()
	file := filepath.Join(root, "video.ts")
	if err := os.WriteFile(file, []byte("data"), 0o600); err != nil {
		t.Fatal(err)
	}

	got, err := SanitizeInput(file)
	if err != nil {
		t.Fatalf("expected an existing regular file to be accepted: %v", err)
	}
	if got == "" {
		t.Fatal("expected a resolved path")
	}

	for _, bad := range []string{"", "relative.ts", filepath.Join(root, "..", "x.ts"), filepath.Join(root, "missing.ts"), root} {
		if _, err := SanitizeInput(bad); err == nil {
			t.Errorf("expected %q to be refused as an input", bad)
		}
	}
}

func TestSafeFilename(t *testing.T) {
	cases := []struct{ title, want string }{
		{"Episode 1", "Episode 1.mp4"},
		{"a/b\\c:d*e?f", "a-b-c-d-e-f.mp4"},
		{"", "download.mp4"},
		{"   ", "download.mp4"},
		{"trailing...", "trailing.mp4"},
		{"trailing   ", "trailing.mp4"},
		{"CON", "_CON.mp4"},
	}

	for _, tc := range cases {
		if got := SafeFilename(tc.title, "mp4"); got != tc.want {
			t.Errorf("SafeFilename(%q) = %q, want %q", tc.title, got, tc.want)
		}
	}
}

// The result is joined to a directory, so a separator surviving would let a
// title escape it.
func TestSafeFilenameNeverProducesAPath(t *testing.T) {
	for _, title := range []string{
		"../../etc/passwd",
		`..\..\windows\system32`,
		"a/b/c",
		"nul\x00byte",
	} {
		got := SafeFilename(title, "mp4")
		if strings.ContainsAny(got, `/\`) {
			t.Errorf("SafeFilename(%q) = %q, which contains a separator", title, got)
		}
		if strings.Contains(got, "\x00") {
			t.Errorf("SafeFilename(%q) kept a NUL byte", title)
		}
		// And the joined result must stay put.
		joined := filepath.Join("/base", got)
		if !strings.HasPrefix(filepath.Clean(joined), filepath.Clean("/base")) {
			t.Errorf("SafeFilename(%q) escaped its directory: %q", title, joined)
		}
	}
}

func TestSafeFilenameTruncatesLongTitles(t *testing.T) {
	got := SafeFilename(strings.Repeat("x", 500), "mp4")
	if len(got) > 130 {
		t.Fatalf("expected truncation, got %d characters", len(got))
	}
	if !strings.HasSuffix(got, ".mp4") {
		t.Fatalf("expected the extension to survive truncation, got %q", got)
	}
}

func TestDefaultRootsAreAbsolute(t *testing.T) {
	for _, root := range DefaultRoots() {
		if !filepath.IsAbs(root) {
			t.Errorf("DefaultRoots returned a relative path: %q", root)
		}
	}
}

func TestEnvRootsOverride(t *testing.T) {
	custom := t.TempDir()
	t.Setenv(EnvRoots, custom)

	roots := DefaultRoots()
	if len(roots) != 1 || roots[0] != custom {
		t.Fatalf("DefaultRoots() = %v, want [%s]", roots, custom)
	}
}

// A relative or missing entry would silently widen or void the allow-list.
func TestEnvRootsIgnoresUnusableEntries(t *testing.T) {
	real := t.TempDir()
	t.Setenv(EnvRoots, strings.Join(
		[]string{"relative/path", filepath.Join(real, "does-not-exist"), real},
		string(filepath.ListSeparator),
	))

	roots := DefaultRoots()
	if len(roots) != 1 || roots[0] != real {
		t.Fatalf("DefaultRoots() = %v, want only the usable entry [%s]", roots, real)
	}
}

func TestEnvRootsFallsBackWhenNothingUsable(t *testing.T) {
	t.Setenv(EnvRoots, "relative/only")
	roots := DefaultRoots()
	// Falls back to the default rather than leaving an empty allow-list, which
	// Sanitize would treat as "refuse everything".
	if len(roots) == 0 {
		t.Fatal("expected a fallback to the default roots")
	}
}

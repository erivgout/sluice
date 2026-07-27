// Package paths validates where the host is willing to write.
//
// SECURITY CRITICAL. The host is launched by the browser and takes instructions
// over stdio. A compromised extension, a malicious page that has found a way to
// talk to it, or a second extension registered under the same host name, all
// arrive here as "please write this file". Everything that reaches the
// filesystem goes through Sanitize first.
//
// The rules, from docs/protocol.md:
//   - reject any path containing ".."
//   - reject relative paths
//   - resolve symlinks before deciding
//   - require the result to sit inside an allow-list of roots
//
// The symlink step is the one that is easy to omit and easy to exploit: without
// it, `~/Downloads/evil` can be a symlink to `~/.ssh/authorized_keys` and every
// other check still passes.
//
// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
package paths

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

var (
	ErrNotAbsolute   = errors.New("the output path must be absolute")
	ErrTraversal     = errors.New("the output path must not contain '..'")
	ErrOutsideRoots  = errors.New("the output path is outside the allowed directories")
	ErrEmpty         = errors.New("the output path is empty")
	ErrNotRegular    = errors.New("the output path names something that is not a regular file")
	ErrReservedName  = errors.New("the output path uses a reserved filename")
	ErrNoRootsConfig = errors.New("no allowed output directories are configured")
)

// Windows device names are special at every level of the filesystem: opening
// `CON` or `LPT1` talks to a device rather than creating a file, whatever
// directory you are in.
var windowsReserved = map[string]bool{
	"con": true, "prn": true, "aux": true, "nul": true,
	"com1": true, "com2": true, "com3": true, "com4": true, "com5": true,
	"com6": true, "com7": true, "com8": true, "com9": true,
	"lpt1": true, "lpt2": true, "lpt3": true, "lpt4": true, "lpt5": true,
	"lpt6": true, "lpt7": true, "lpt8": true, "lpt9": true,
}

// EnvRoots overrides the write allow-list with an OS-separated path list. This
// is how a user relocates output, and how the integration tests point the host
// at a temporary directory. Widening the allow-list is a decision the user makes
// explicitly; nothing in the protocol can do it.
const EnvRoots = "SLUICE_OUTPUT_ROOTS"

// DefaultRoots is the allow-list when none is configured: the user's Downloads
// directory. Deliberately narrow — widening it is a decision the user makes.
func DefaultRoots() []string {
	if configured := os.Getenv(EnvRoots); configured != "" {
		var roots []string
		for _, root := range filepath.SplitList(configured) {
			trimmed := strings.TrimSpace(root)
			// Only absolute, existing directories. A relative or missing entry
			// would silently widen or void the allow-list.
			if trimmed == "" || !filepath.IsAbs(trimmed) {
				continue
			}
			if info, err := os.Stat(trimmed); err == nil && info.IsDir() {
				roots = append(roots, trimmed)
			}
		}
		if len(roots) > 0 {
			return roots
		}
	}

	home, err := os.UserHomeDir()
	if err != nil {
		return nil
	}
	candidates := []string{filepath.Join(home, "Downloads")}
	// Some locales and setups do not have a Downloads directory; fall back to
	// the home directory only if Downloads genuinely does not exist, so the
	// common case stays narrow.
	if info, err := os.Stat(candidates[0]); err != nil || !info.IsDir() {
		return []string{home}
	}
	return candidates
}

// Sanitize validates outputPath against roots and returns the cleaned, absolute,
// symlink-resolved path to write to.
//
// The returned path is what callers must use — never the input. Resolving
// symlinks can change the path, and writing to the unresolved one would defeat
// the check that was just performed.
func Sanitize(outputPath string, roots []string) (string, error) {
	if strings.TrimSpace(outputPath) == "" {
		return "", ErrEmpty
	}
	if len(roots) == 0 {
		return "", ErrNoRootsConfig
	}

	// Check for traversal on the raw input, before Clean would collapse it away.
	// `/home/u/Downloads/../../etc/passwd` cleans to a path with no ".." left,
	// so a check after cleaning would see nothing wrong.
	if containsDotDot(outputPath) {
		return "", ErrTraversal
	}

	if !filepath.IsAbs(outputPath) {
		return "", ErrNotAbsolute
	}

	cleaned := filepath.Clean(outputPath)

	if runtime.GOOS == "windows" && isReservedWindowsName(cleaned) {
		return "", ErrReservedName
	}

	// If the target already exists it must be a regular file. Refusing to
	// overwrite a directory, a device or a socket costs nothing and closes a
	// whole class of surprise.
	if info, err := os.Lstat(cleaned); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			// A symlink at the destination would redirect the write. Resolve it
			// and judge the real target rather than following it blindly.
			resolved, err := filepath.EvalSymlinks(cleaned)
			if err != nil {
				return "", fmt.Errorf("resolving the output path: %w", err)
			}
			cleaned = resolved
		} else if !info.Mode().IsRegular() {
			return "", ErrNotRegular
		}
	}

	// The parent must exist and is resolved through symlinks, because that is
	// where the write actually lands.
	parent := filepath.Dir(cleaned)
	resolvedParent, err := filepath.EvalSymlinks(parent)
	if err != nil {
		return "", fmt.Errorf("the output directory does not exist: %w", err)
	}

	final := filepath.Join(resolvedParent, filepath.Base(cleaned))

	if !withinAny(final, roots) {
		return "", fmt.Errorf("%w: %s", ErrOutsideRoots, final)
	}
	return final, nil
}

// SanitizeInput validates a path the host will *read*. The rules are looser than
// for writes — reading cannot destroy anything — but traversal and non-absolute
// paths are still refused, and the file has to exist and be a regular file.
func SanitizeInput(inputPath string) (string, error) {
	if strings.TrimSpace(inputPath) == "" {
		return "", ErrEmpty
	}
	if containsDotDot(inputPath) {
		return "", ErrTraversal
	}
	if !filepath.IsAbs(inputPath) {
		return "", ErrNotAbsolute
	}

	resolved, err := filepath.EvalSymlinks(filepath.Clean(inputPath))
	if err != nil {
		return "", fmt.Errorf("input file not found: %w", err)
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return "", fmt.Errorf("input file not readable: %w", err)
	}
	if !info.Mode().IsRegular() {
		return "", ErrNotRegular
	}
	return resolved, nil
}

// containsDotDot reports whether any path element is exactly "..".
//
// It checks elements rather than substrings so that a legitimate filename like
// "my..movie.mp4" is not refused, and it normalises separators first so that a
// Windows-style "..\\" is caught on every platform — the host must not be more
// permissive when handed a path in the other platform's spelling.
func containsDotDot(path string) bool {
	normalised := strings.ReplaceAll(path, "\\", "/")
	for _, element := range strings.Split(normalised, "/") {
		if element == ".." {
			return true
		}
	}
	return false
}

func isReservedWindowsName(path string) bool {
	base := filepath.Base(path)
	// `CON.mp4` is just as reserved as `CON`.
	if index := strings.IndexByte(base, '.'); index >= 0 {
		base = base[:index]
	}
	return windowsReserved[strings.ToLower(strings.TrimSpace(base))]
}

// withinAny reports whether path is inside one of the roots.
func withinAny(path string, roots []string) bool {
	for _, root := range roots {
		if root == "" {
			continue
		}
		resolvedRoot, err := filepath.EvalSymlinks(filepath.Clean(root))
		if err != nil {
			// A root that does not exist cannot contain anything.
			continue
		}
		if within(path, resolvedRoot) {
			return true
		}
	}
	return false
}

// within reports whether path is root itself or below it.
//
// filepath.Rel is used rather than a string prefix test, because a prefix test
// says `/home/user/Downloads-evil` is inside `/home/user/Downloads`.
func within(path, root string) bool {
	relative, err := filepath.Rel(root, path)
	if err != nil {
		return false
	}
	if relative == "." {
		return true
	}
	return !containsDotDot(relative) && !filepath.IsAbs(relative)
}

// SafeFilename turns an arbitrary title into something writable on every
// platform, without ever producing a path — the result has no separators, so it
// cannot escape the directory it is joined to.
func SafeFilename(title, extension string) string {
	const maxBase = 120

	replaced := strings.Map(func(r rune) rune {
		switch {
		case r < 32 || r == 127:
			return -1
		// Reserved on Windows, and '/' would make this a path on Unix.
		case strings.ContainsRune(`<>:"/\|?*`, r):
			return '-'
		default:
			return r
		}
	}, title)

	base := strings.TrimSpace(replaced)
	// Trailing dots and spaces are silently stripped by Windows, which turns
	// "a." and "a" into the same file.
	base = strings.TrimRight(base, ". ")
	if base == "" {
		base = "download"
	}
	if len(base) > maxBase {
		base = strings.TrimRight(base[:maxBase], ". ")
	}
	if windowsReserved[strings.ToLower(base)] {
		base = "_" + base
	}

	extension = strings.TrimPrefix(extension, ".")
	if extension == "" {
		return base
	}
	return base + "." + extension
}

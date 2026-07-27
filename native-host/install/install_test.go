// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
package install

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func fakeHost(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "sluice-host")
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestBrowsersAreDistinctAndComplete(t *testing.T) {
	browsers := Browsers()
	if len(browsers) == 0 {
		t.Fatal("expected at least one browser target for this platform")
	}

	seen := map[string]bool{}
	firefox := false
	for _, browser := range browsers {
		if seen[browser.Key] {
			t.Errorf("duplicate browser key %q", browser.Key)
		}
		seen[browser.Key] = true
		firefox = firefox || browser.Firefox

		// Every target must say where it goes, one way or the other.
		if len(browser.ManifestDir) == 0 && browser.RegistryKey == "" {
			t.Errorf("%s has neither a manifest directory nor a registry key", browser.Key)
		}
	}
	if !firefox {
		t.Error("expected a Firefox target on every platform")
	}
}

func TestFirefoxManifestUsesAllowedExtensions(t *testing.T) {
	browser := Browser{Key: "firefox", Firefox: true}
	document, err := ManifestFor(browser, Options{HostPath: "/opt/sluice-host"})
	if err != nil {
		t.Fatal(err)
	}

	var parsed map[string]any
	if err := json.Unmarshal(document, &parsed); err != nil {
		t.Fatal(err)
	}

	if parsed["name"] != HostName {
		t.Errorf("name = %v, want %q", parsed["name"], HostName)
	}
	if parsed["type"] != "stdio" {
		t.Errorf("type = %v, want stdio", parsed["type"])
	}
	extensions, ok := parsed["allowed_extensions"].([]any)
	if !ok || len(extensions) != 1 || extensions[0] != FirefoxExtensionID {
		t.Fatalf("allowed_extensions = %v, want [%s]", parsed["allowed_extensions"], FirefoxExtensionID)
	}
	// Firefox rejects a manifest carrying the Chromium key.
	if _, present := parsed["allowed_origins"]; present {
		t.Error("a Firefox manifest must not carry allowed_origins")
	}
}

func TestChromeManifestUsesAllowedOrigins(t *testing.T) {
	browser := Browser{Key: "chrome"}
	document, err := ManifestFor(browser, Options{
		HostPath:           "/opt/sluice-host",
		ChromeExtensionIDs: []string{"abcdefghijklmnopabcdefghijklmnop"},
	})
	if err != nil {
		t.Fatal(err)
	}

	var parsed map[string]any
	if err := json.Unmarshal(document, &parsed); err != nil {
		t.Fatal(err)
	}

	origins, ok := parsed["allowed_origins"].([]any)
	if !ok || len(origins) != 1 {
		t.Fatalf("allowed_origins = %v", parsed["allowed_origins"])
	}
	// Chrome silently rejects the manifest without the trailing slash.
	want := "chrome-extension://abcdefghijklmnopabcdefghijklmnop/"
	if origins[0] != want {
		t.Errorf("origin = %v, want %q", origins[0], want)
	}
	if _, present := parsed["allowed_extensions"]; present {
		t.Error("a Chromium manifest must not carry allowed_extensions")
	}
}

// A drift between these two is invisible: Firefox just never launches the host.
func TestFirefoxExtensionIDMatchesTheExtension(t *testing.T) {
	source, err := os.ReadFile(filepath.Join("..", "..", "extension", "wxt.config.ts"))
	if err != nil {
		t.Skipf("extension config unavailable: %v", err)
	}
	if !strings.Contains(string(source), FirefoxExtensionID) {
		t.Fatalf("wxt.config.ts does not contain %q; Firefox would silently refuse to launch the host",
			FirefoxExtensionID)
	}
}

func TestInstallRequiresAnAbsoluteExistingHost(t *testing.T) {
	for _, path := range []string{"", "relative/sluice-host", filepath.Join(t.TempDir(), "missing")} {
		if _, err := Install(Options{HostPath: path}); err == nil {
			t.Errorf("expected %q to be refused as a host path", path)
		}
	}
}

// A Chromium manifest with no allowed origins installs cleanly and then never
// works, which is a worse outcome than not installing it.
func TestInstallSkipsChromiumWithoutAnExtensionID(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("covered by the registry test on Windows")
	}

	home := t.TempDir()
	// Make Chrome look installed so the skip is attributable to the missing id.
	if err := os.MkdirAll(filepath.Join(home, ".config", "google-chrome"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(home, "Library", "Application Support", "Google", "Chrome"), 0o755); err != nil {
		t.Fatal(err)
	}

	results, err := Install(Options{HostPath: fakeHost(t), HomeDir: home, Only: []string{"chrome"}})
	if err != nil {
		t.Fatal(err)
	}
	if len(results) != 1 {
		t.Fatalf("expected one result, got %d", len(results))
	}
	if results[0].Done {
		t.Error("expected Chrome to be skipped without an extension id")
	}
	if !strings.Contains(results[0].Note, "--chrome-id") {
		t.Errorf("expected the note to name the missing flag, got %q", results[0].Note)
	}
}

func TestInstallAndUninstallFirefox(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows registers through the registry, covered separately")
	}

	home := t.TempDir()
	options := Options{HostPath: fakeHost(t), HomeDir: home, Only: []string{"firefox"}}

	// Firefox must look installed, or registration is correctly skipped.
	path, err := ManifestPath(Browser{Key: "firefox", Firefox: true, ManifestDir: firefoxDir()}, options)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(filepath.Dir(path)), 0o755); err != nil {
		t.Fatal(err)
	}

	results, err := Install(options)
	if err != nil {
		t.Fatal(err)
	}
	if len(results) != 1 || !results[0].Done {
		t.Fatalf("expected Firefox to be registered, got %+v", results)
	}

	written, err := os.ReadFile(results[0].Path)
	if err != nil {
		t.Fatalf("expected a manifest at %s: %v", results[0].Path, err)
	}
	var parsed manifest
	if err := json.Unmarshal(written, &parsed); err != nil {
		t.Fatal(err)
	}
	if parsed.Path != options.HostPath {
		t.Errorf("manifest path = %q, want %q", parsed.Path, options.HostPath)
	}

	uninstalled, err := Uninstall(options)
	if err != nil {
		t.Fatal(err)
	}
	if len(uninstalled) != 1 || !uninstalled[0].Done {
		t.Fatalf("expected Firefox to be unregistered, got %+v", uninstalled)
	}
	if _, err := os.Stat(results[0].Path); !os.IsNotExist(err) {
		t.Error("expected the manifest to be gone")
	}
}

// Registering for a browser the user does not have is not a failure.
func TestInstallSkipsBrowsersThatAreNotInstalled(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the installed-check is filesystem based")
	}

	results, err := Install(Options{
		HostPath:           fakeHost(t),
		HomeDir:            t.TempDir(), // nothing in it
		ChromeExtensionIDs: []string{"abcdefghijklmnopabcdefghijklmnop"},
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, result := range results {
		if result.Done {
			t.Errorf("%s was registered despite not being installed", result.Browser.Key)
		}
		if !strings.Contains(result.Note, "does not appear to be installed") {
			t.Errorf("%s: expected a skip note, got %q", result.Browser.Key, result.Note)
		}
	}
}

func TestUninstallIsIdempotent(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("covered by the registry test on Windows")
	}
	options := Options{HostPath: fakeHost(t), HomeDir: t.TempDir(), Only: []string{"firefox"}}

	results, err := Uninstall(options)
	if err != nil {
		t.Fatalf("uninstalling something never installed must not error: %v", err)
	}
	if len(results) != 1 || results[0].Done {
		t.Fatalf("expected a not-registered result, got %+v", results)
	}
	if results[0].Note != "not registered" {
		t.Errorf("note = %q, want %q", results[0].Note, "not registered")
	}
}

func TestWindowsRegistryRoundTrip(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("registry targets only exist on Windows")
	}

	written := map[string]string{}
	options := Options{
		HostPath:           fakeHost(t),
		ChromeExtensionIDs: []string{"abcdefghijklmnopabcdefghijklmnop"},
		Only:               []string{"chrome", "firefox"},
		RegistrySet: func(key, value string) error {
			written[key] = value
			return nil
		},
		RegistryDelete: func(key string) error {
			delete(written, key)
			return nil
		},
	}

	results, err := Install(options)
	if err != nil {
		t.Fatal(err)
	}
	for _, result := range results {
		if !result.Done {
			t.Fatalf("%s was not registered: %s", result.Browser.Key, result.Note)
		}
	}
	if len(written) != 2 {
		t.Fatalf("expected two registry values, got %v", written)
	}
	for key, value := range written {
		if !strings.Contains(key, HostName) {
			t.Errorf("registry key %q does not name the host", key)
		}
		// The value must point at a manifest that actually exists.
		if _, err := os.Stat(value); err != nil {
			t.Errorf("registry value %q does not point at a readable manifest: %v", value, err)
		}
	}

	if _, err := Uninstall(options); err != nil {
		t.Fatal(err)
	}
	if len(written) != 0 {
		t.Errorf("expected the registry values to be removed, got %v", written)
	}
}

func firefoxDir() []string {
	for _, browser := range Browsers() {
		if browser.Firefox {
			return browser.ManifestDir
		}
	}
	return nil
}

// Chromium forks each keep their own profile directory, so registering for
// "Chromium" covers none of them. A missing fork is invisible: install reports
// success and the browser simply never launches the host.
func TestChromiumForksHaveTheirOwnTargets(t *testing.T) {
	byKey := map[string]Browser{}
	for _, browser := range Browsers() {
		byKey[browser.Key] = browser
	}

	for _, key := range []string{"chrome", "chromium", "brave", "vivaldi", "edge"} {
		browser, found := byKey[key]
		if !found {
			t.Errorf("no registration target for %q", key)
			continue
		}
		if browser.Firefox {
			t.Errorf("%q must use the Chromium manifest shape", key)
		}
	}

	// Each fork must resolve somewhere distinct, or one would clobber another.
	seen := map[string]string{}
	for _, browser := range Browsers() {
		location := browser.RegistryKey
		if location == "" {
			location = strings.Join(browser.ManifestDir, "/")
		}
		if previous, clash := seen[location]; clash {
			t.Errorf("%q and %q both register at %q", previous, browser.Key, location)
		}
		seen[location] = browser.Key
	}
}

func TestBraveIsNotUnderChromesDirectory(t *testing.T) {
	for _, browser := range Browsers() {
		if browser.Key != "brave" {
			continue
		}
		location := browser.RegistryKey + strings.Join(browser.ManifestDir, "/")
		if !strings.Contains(strings.ToLower(location), "brave") {
			t.Fatalf("the Brave target does not point at a Brave directory: %q", location)
		}
		return
	}
	t.Fatal("no Brave target on this platform")
}

// Package install registers the native messaging manifest that lets a browser
// launch this host.
//
// This is the single biggest support burden for a project of this kind, so it
// is a first-class command with specific error messages rather than a shell
// snippet in a README. Every failure says which browser, which path, and what
// to do.
//
// Copyright (C) 2026 the sluice authors.
// SPDX-License-Identifier: GPL-3.0-or-later
package install

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

// HostName is the native messaging host id. It is also the manifest filename
// and, on Windows, the registry value name.
const HostName = "dev.sluice.host"

// FirefoxExtensionID must match browser_specific_settings.gecko.id in
// extension/wxt.config.ts. If these drift, Firefox silently refuses to launch
// the host — with no error anywhere the user would think to look.
const FirefoxExtensionID = "sluice@sluice.invalid"

const description = "sluice companion: remuxes downloaded media with ffmpeg."

// Browser identifies one registration target.
type Browser struct {
	// Key is the value accepted by --browser.
	Key string
	// Label is what appears in messages.
	Label string
	// Firefox uses allowed_extensions; Chromium uses allowed_origins.
	Firefox bool
	// ManifestDir is where the JSON goes, relative to the home directory.
	// Empty on Windows, where the registry points at the file instead.
	ManifestDir []string
	// RegistryKey is the HKCU subkey on Windows.
	RegistryKey string
}

// manifest is the JSON the browser reads.
type manifest struct {
	Name              string   `json:"name"`
	Description       string   `json:"description"`
	Path              string   `json:"path"`
	Type              string   `json:"type"`
	AllowedOrigins    []string `json:"allowed_origins,omitempty"`
	AllowedExtensions []string `json:"allowed_extensions,omitempty"`
}

// Browsers returns every registration target for the current OS.
//
// Chromium forks do not share a manifest location: Brave keeps its profile under
// BraveSoftware/Brave-Browser, Edge under its own name, and so on. Registering
// for "Chromium" therefore covers none of them, and each needs its own entry.
// Adding another fork is one line per platform.
func Browsers() []Browser {
	switch runtime.GOOS {
	case "darwin":
		support := func(parts ...string) []string {
			return append([]string{"Library", "Application Support"}, append(parts, "NativeMessagingHosts")...)
		}
		return []Browser{
			{Key: "chrome", Label: "Google Chrome", ManifestDir: support("Google", "Chrome")},
			{Key: "chrome-beta", Label: "Chrome Beta", ManifestDir: support("Google", "Chrome Beta")},
			{Key: "chromium", Label: "Chromium", ManifestDir: support("Chromium")},
			{Key: "brave", Label: "Brave", ManifestDir: support("BraveSoftware", "Brave-Browser")},
			{Key: "vivaldi", Label: "Vivaldi", ManifestDir: support("Vivaldi")},
			{Key: "edge", Label: "Microsoft Edge", ManifestDir: support("Microsoft Edge")},
			{Key: "firefox", Label: "Firefox", Firefox: true, ManifestDir: support("Mozilla")},
		}
	case "windows":
		return []Browser{
			{Key: "chrome", Label: "Google Chrome", RegistryKey: `Software\Google\Chrome\NativeMessagingHosts\` + HostName},
			{Key: "chromium", Label: "Chromium", RegistryKey: `Software\Chromium\NativeMessagingHosts\` + HostName},
			{Key: "brave", Label: "Brave", RegistryKey: `Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\` + HostName},
			{Key: "vivaldi", Label: "Vivaldi", RegistryKey: `Software\Vivaldi\NativeMessagingHosts\` + HostName},
			{Key: "edge", Label: "Microsoft Edge", RegistryKey: `Software\Microsoft\Edge\NativeMessagingHosts\` + HostName},
			{Key: "firefox", Label: "Firefox", Firefox: true, RegistryKey: `Software\Mozilla\NativeMessagingHosts\` + HostName},
		}
	default:
		return []Browser{
			{Key: "chrome", Label: "Google Chrome", ManifestDir: []string{".config", "google-chrome", "NativeMessagingHosts"}},
			{Key: "chromium", Label: "Chromium", ManifestDir: []string{".config", "chromium", "NativeMessagingHosts"}},
			{Key: "brave", Label: "Brave", ManifestDir: []string{".config", "BraveSoftware", "Brave-Browser", "NativeMessagingHosts"}},
			{Key: "vivaldi", Label: "Vivaldi", ManifestDir: []string{".config", "vivaldi", "NativeMessagingHosts"}},
			{Key: "edge", Label: "Microsoft Edge", ManifestDir: []string{".config", "microsoft-edge", "NativeMessagingHosts"}},
			{Key: "firefox", Label: "Firefox", Firefox: true, ManifestDir: []string{".mozilla", "native-messaging-hosts"}},
		}
	}
}

// Options configures a registration.
type Options struct {
	// HostPath is the absolute path to this executable.
	HostPath string
	// ChromeExtensionIDs are the 32-character ids Chromium assigns. Without at
	// least one, Chromium targets are skipped: a manifest with no allowed
	// origins would install cleanly and then never work, which is worse than
	// not installing it.
	ChromeExtensionIDs []string
	// HomeDir overrides the user's home directory. Injected for testing.
	HomeDir string
	// Only restricts the operation to these browser keys.
	Only []string
	// RegistrySet and RegistryDelete are injected on Windows for testing.
	RegistrySet    func(key, value string) error
	RegistryDelete func(key string) error
}

// Result reports what happened for one browser.
type Result struct {
	Browser Browser
	// Path is the manifest file, or the registry key on Windows.
	Path string
	Done bool
	// Note explains a skip or a failure, in terms the user can act on.
	Note string
}

func (o Options) home() (string, error) {
	if o.HomeDir != "" {
		return o.HomeDir, nil
	}
	return os.UserHomeDir()
}

func (o Options) selected(browser Browser) bool {
	if len(o.Only) == 0 {
		return true
	}
	for _, key := range o.Only {
		if strings.EqualFold(key, browser.Key) {
			return true
		}
	}
	return false
}

// ManifestFor builds the JSON document for one browser.
func ManifestFor(browser Browser, options Options) ([]byte, error) {
	document := manifest{
		Name:        HostName,
		Description: description,
		Path:        options.HostPath,
		Type:        "stdio",
	}

	if browser.Firefox {
		document.AllowedExtensions = []string{FirefoxExtensionID}
	} else {
		origins := make([]string, 0, len(options.ChromeExtensionIDs))
		for _, id := range options.ChromeExtensionIDs {
			// The trailing slash is required; Chrome silently rejects the
			// manifest without it.
			origins = append(origins, fmt.Sprintf("chrome-extension://%s/", id))
		}
		document.AllowedOrigins = origins
	}

	return json.MarshalIndent(document, "", "  ")
}

// ManifestPath returns where a browser's manifest file belongs.
func ManifestPath(browser Browser, options Options) (string, error) {
	if len(browser.ManifestDir) == 0 {
		return "", fmt.Errorf("%s uses the registry on this platform, not a manifest path", browser.Label)
	}
	home, err := options.home()
	if err != nil {
		return "", fmt.Errorf("locating your home directory: %w", err)
	}
	parts := append([]string{home}, browser.ManifestDir...)
	return filepath.Join(append(parts, HostName+".json")...), nil
}

// Install registers the host with every selected browser.
//
// Browsers that are not installed are skipped rather than treated as failures:
// registering for a browser the user does not have is not an error, and a
// blanket failure would obscure the ones that did work.
func Install(options Options) ([]Result, error) {
	if options.HostPath == "" {
		return nil, fmt.Errorf("the host path is required")
	}
	if !filepath.IsAbs(options.HostPath) {
		return nil, fmt.Errorf("the host path must be absolute, got %q", options.HostPath)
	}
	if info, err := os.Stat(options.HostPath); err != nil || info.IsDir() {
		return nil, fmt.Errorf("no executable at %q", options.HostPath)
	}

	var results []Result
	for _, browser := range Browsers() {
		if !options.selected(browser) {
			continue
		}

		if !browser.Firefox && len(options.ChromeExtensionIDs) == 0 {
			results = append(results, Result{
				Browser: browser,
				Note:    "skipped: no --chrome-id given, and a manifest with no allowed origins would install but never work",
			})
			continue
		}

		result, err := installOne(browser, options)
		if err != nil {
			result.Note = err.Error()
		}
		results = append(results, result)
	}
	return results, nil
}

func installOne(browser Browser, options Options) (Result, error) {
	document, err := ManifestFor(browser, options)
	if err != nil {
		return Result{Browser: browser}, err
	}

	if browser.RegistryKey != "" {
		return installWindows(browser, options, document)
	}

	path, err := ManifestPath(browser, options)
	if err != nil {
		return Result{Browser: browser}, err
	}

	// Only register for browsers that look installed. The parent of the
	// NativeMessagingHosts directory is the browser's own config directory.
	profileDir := filepath.Dir(filepath.Dir(path))
	if _, err := os.Stat(profileDir); err != nil {
		return Result{Browser: browser, Path: path, Note: "skipped: " + browser.Label + " does not appear to be installed"}, nil
	}

	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return Result{Browser: browser, Path: path}, fmt.Errorf("creating %s: %w", filepath.Dir(path), err)
	}
	if err := os.WriteFile(path, append(document, '\n'), 0o644); err != nil {
		return Result{Browser: browser, Path: path}, fmt.Errorf("writing %s: %w", path, err)
	}
	return Result{Browser: browser, Path: path, Done: true}, nil
}

// installWindows writes the manifest beside the executable and points a registry
// value at it, which is how Chromium and Firefox find a host on Windows.
func installWindows(browser Browser, options Options, document []byte) (Result, error) {
	manifestPath := filepath.Join(filepath.Dir(options.HostPath), browser.Key+"-"+HostName+".json")
	if err := os.WriteFile(manifestPath, append(document, '\n'), 0o644); err != nil {
		return Result{Browser: browser}, fmt.Errorf("writing %s: %w", manifestPath, err)
	}

	set := options.RegistrySet
	if set == nil {
		set = registrySet
	}
	if err := set(browser.RegistryKey, manifestPath); err != nil {
		return Result{Browser: browser, Path: browser.RegistryKey}, fmt.Errorf("setting HKCU\\%s: %w", browser.RegistryKey, err)
	}
	return Result{Browser: browser, Path: `HKCU\` + browser.RegistryKey, Done: true}, nil
}

// Uninstall removes the registration from every selected browser.
func Uninstall(options Options) ([]Result, error) {
	var results []Result

	for _, browser := range Browsers() {
		if !options.selected(browser) {
			continue
		}

		if browser.RegistryKey != "" {
			del := options.RegistryDelete
			if del == nil {
				del = registryDelete
			}
			result := Result{Browser: browser, Path: `HKCU\` + browser.RegistryKey}
			if err := del(browser.RegistryKey); err != nil {
				result.Note = "not registered"
			} else {
				result.Done = true
			}
			results = append(results, result)
			continue
		}

		path, err := ManifestPath(browser, options)
		if err != nil {
			results = append(results, Result{Browser: browser, Note: err.Error()})
			continue
		}

		result := Result{Browser: browser, Path: path}
		switch err := os.Remove(path); {
		case err == nil:
			result.Done = true
		case os.IsNotExist(err):
			result.Note = "not registered"
		default:
			result.Note = err.Error()
		}
		results = append(results, result)
	}
	return results, nil
}

// registrySet writes an HKCU value using reg.exe.
//
// reg.exe rather than golang.org/x/sys/windows/registry so the host stays
// dependency-free and cross-compiles to a single static binary with no build
// tags. It is invoked through exec.Command with an argv slice — never a shell —
// so the arguments cannot be reinterpreted.
func registrySet(key, value string) error {
	command := exec.Command("reg", "add", `HKCU\`+key, "/ve", "/t", "REG_SZ", "/d", value, "/f")
	if output, err := command.CombinedOutput(); err != nil {
		return fmt.Errorf("%w: %s", err, strings.TrimSpace(string(output)))
	}
	return nil
}

func registryDelete(key string) error {
	command := exec.Command("reg", "delete", `HKCU\`+key, "/f")
	if output, err := command.CombinedOutput(); err != nil {
		return fmt.Errorf("%w: %s", err, strings.TrimSpace(string(output)))
	}
	return nil
}

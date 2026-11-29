// Command pi-notify turns a Pendant hook event into a gotify push.
//
// Pendant runs it with PENDANT_EVENT, PENDANT_TITLE, PENDANT_SESSION_NAME and
// PENDANT_SESSION_PATH in the environment. The notification title comes from
// PENDANT_SESSION_NAME; the workspace cwd is read from the pi session JSONL
// file for the project name in the notification body.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const (
	defaultTitle   = "Pendant"
	requestTimeout = 8 * time.Second
	maxLineSize    = 4 << 20
)

type hookPayload struct {
	Event       string
	Title       string
	SessionName string
	SessionPath string
}

type sessionRecord struct {
	Type string `json:"type"`
	CWD  string `json:"cwd"`
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintf(os.Stderr, "pi-notify: %v\n", err)
		os.Exit(1)
	}
}

func run() error {
	baseURL := flag.String("url", "", "gotify base URL, for example https://gotify.example.com")
	token := flag.String("token", "", "gotify application token")
	appID := flag.Int64("appid", 0, "gotify application id, required when -token is a client token")
	noProxy := flag.Bool("no-proxy", false, "ignore HTTP_PROXY, HTTPS_PROXY and NO_PROXY")
	flag.Parse()

	endpoint, err := messageEndpoint(*baseURL)
	if err != nil {
		return err
	}
	if strings.TrimSpace(*token) == "" {
		return errors.New("-token is required")
	}
	if *appID < 0 {
		return fmt.Errorf("invalid -appid %d: must not be negative", *appID)
	}

	payload := readPayload()
	if payload.Event == "" && payload.SessionPath == "" {
		return errors.New("no PENDANT_* environment variables set, refusing to send an empty notification")
	}

	// A missing or unreadable session file only costs us the project name in
	// the notification body, so report it and keep going instead of dropping
	// the event.
	cwd, sessionErr := scanSessionCwd(payload.SessionPath)
	if sessionErr != nil {
		fmt.Fprintf(os.Stderr, "pi-notify: session metadata unavailable: %v\n", sessionErr)
	}

	title := firstNonEmpty(payload.SessionName, payload.Title, defaultTitle)
	body := notificationBody(payload.Event, cwd)

	client := newClient(*noProxy)
	if err := postGotify(client, endpoint, *token, *appID, title, body); err != nil {
		return err
	}

	return nil
}

// newClient builds the gotify client. Proxy settings come from the environment
// by default, exactly like http.DefaultClient; noProxy drops them so that a
// stale HTTP_PROXY inherited from the editor cannot swallow the notification.
func newClient(noProxy bool) *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	if noProxy {
		transport.Proxy = nil
	}
	return &http.Client{Timeout: requestTimeout, Transport: transport}
}

func readPayload() hookPayload {
	return hookPayload{
		Event:       strings.TrimSpace(os.Getenv("PENDANT_EVENT")),
		Title:       strings.TrimSpace(os.Getenv("PENDANT_TITLE")),
		SessionName: strings.TrimSpace(os.Getenv("PENDANT_SESSION_NAME")),
		SessionPath: strings.TrimSpace(os.Getenv("PENDANT_SESSION_PATH")),
	}
}

func messageEndpoint(baseURL string) (string, error) {
	trimmed := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if trimmed == "" {
		return "", errors.New("-url is required")
	}

	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("invalid -url %q: %w", trimmed, err)
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return "", fmt.Errorf("invalid -url %q: scheme must be http or https", trimmed)
	}
	if parsed.Host == "" {
		return "", fmt.Errorf("invalid -url %q: missing host", trimmed)
	}

	return trimmed + "/message", nil
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if trimmed := strings.TrimSpace(value); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func notificationBody(event, cwd string) string {
	project := ""
	if cwd != "" {
		project = filepath.Base(cwd)
	}

	switch {
	case event != "" && project != "":
		return event + " · " + project
	case event != "":
		return event
	case project != "":
		return project
	default:
		return defaultTitle + " notification"
	}
}

// scanSessionCwd collects the workspace cwd from the pi session JSONL file.
// The returned value is still usable when err is set.
func scanSessionCwd(path string) (string, error) {
	if path == "" {
		return "", nil
	}

	file, err := os.Open(path)
	if err != nil {
		return "", fmt.Errorf("open session file: %w", err)
	}
	defer file.Close()

	var cwd string
	var malformed int
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 0, 64<<10), maxLineSize)
	for scanner.Scan() {
		var record sessionRecord
		if err := json.Unmarshal(scanner.Bytes(), &record); err != nil {
			malformed++
			continue
		}

		if record.Type == "session" && strings.TrimSpace(record.CWD) != "" {
			cwd = strings.TrimSpace(record.CWD)
			break
		}
	}
	if err := scanner.Err(); err != nil {
		return cwd, fmt.Errorf("read session file %s: %w", path, err)
	}
	if cwd == "" && malformed > 0 {
		return "", fmt.Errorf("no session metadata in %s (%d malformed lines)", path, malformed)
	}

	return cwd, nil
}

func postGotify(client *http.Client, endpoint, token string, appID int64, title, message string) error {
	form := url.Values{"title": {title}, "message": {message}}
	if appID > 0 {
		form.Set("appid", strconv.FormatInt(appID, 10))
	}

	request, err := http.NewRequest(http.MethodPost, endpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return fmt.Errorf("build gotify request for %s: %w", endpoint, err)
	}
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	request.Header.Set("X-Gotify-Key", token)

	response, err := client.Do(request)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return fmt.Errorf("POST %s: timed out after %s", endpoint, requestTimeout)
		}
		return fmt.Errorf("POST %s: %w", endpoint, err)
	}
	defer response.Body.Close()

	if response.StatusCode < 200 || response.StatusCode > 299 {
		detail, readErr := io.ReadAll(io.LimitReader(response.Body, 512))
		reason := strings.TrimSpace(string(detail))
		if readErr != nil {
			reason = fmt.Sprintf("could not read response body: %v", readErr)
		}
		return fmt.Errorf("POST %s: unexpected status %s: %s", endpoint, response.Status, reason)
	}

	return nil
}

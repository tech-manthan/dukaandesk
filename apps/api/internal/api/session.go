package api

import (
	"context"
	"crypto/subtle"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/dukaandesk/api/internal/adapters"
	"github.com/dukaandesk/api/internal/auth"
)

// Web sign-in uses an httpOnly cookie, so page scripts never see the session token.
// Desktop and mobile keep using a bearer token held in the OS keychain / secure storage.
//
// CSRF: a request that is signed in only by cookie and changes something must send
// X-CSRF-Token equal to the readable dd_csrf cookie (double submit), and its Origin, if
// sent, must be on the CORS allow-list. Cookies are SameSite=Lax as a second line.

const (
	sessionCookie = "dd_session"
	supportCookie = "dd_support" // a super-admin's support session, separate from their own
	csrfCookie    = "dd_csrf"
	sessionTTL    = 30 * 24 * time.Hour
	shortTTL      = 12 * time.Hour
)

func (s *Server) secureCookies() bool {
	u, err := url.Parse(s.Cfg.APIBaseURL)
	return err == nil && u.Scheme == "https"
}

func (s *Server) setCookie(w http.ResponseWriter, name, value string, maxAge int, httpOnly bool) {
	http.SetCookie(w, &http.Cookie{Name: name, Value: value, Path: "/api", MaxAge: maxAge, HttpOnly: httpOnly,
		Secure: s.secureCookies(), SameSite: http.SameSiteLaxMode})
}

// startCookieSession sets the session and CSRF cookies. remember keeps them for 30 days,
// otherwise they end when the browser closes (and the token itself after 12 hours).
func (s *Server) startCookieSession(w http.ResponseWriter, token string, remember bool) string {
	age := 0
	if remember {
		age = int(sessionTTL.Seconds())
	}
	csrf := adapters.RandToken(16)
	s.setCookie(w, sessionCookie, token, age, true)
	s.setCookie(w, csrfCookie, csrf, age, false)
	return csrf
}

func (s *Server) clearCookies(w http.ResponseWriter, names ...string) {
	for _, n := range names {
		s.setCookie(w, n, "", -1, n != csrfCookie)
	}
}

func unsafeMethod(m string) bool {
	return m != http.MethodGet && m != http.MethodHead && m != http.MethodOptions
}

// credential finds the caller's token: Authorization header first, then the support
// cookie (when the page asks for it with X-DD-Support: 1), then the session cookie.
func (s *Server) credential(r *http.Request) (string, *HTTPError) {
	if t := bearer(r); t != "" {
		return t, nil
	}
	name := sessionCookie
	if r.Header.Get("X-DD-Support") == "1" {
		name = supportCookie
	}
	ck, err := r.Cookie(name)
	if err != nil || ck.Value == "" {
		return "", nil
	}
	if unsafeMethod(r.Method) {
		if o := r.Header.Get("Origin"); o != "" && !s.originAllowed(o) {
			return "", &HTTPError{Status: 403, Code: "csrf", Message: "This request came from another site"}
		}
		cs, err := r.Cookie(csrfCookie)
		h := r.Header.Get("X-CSRF-Token")
		if err != nil || cs.Value == "" || subtle.ConstantTimeCompare([]byte(cs.Value), []byte(h)) != 1 {
			return "", &HTTPError{Status: 403, Code: "csrf", Message: "Please reload the page and try again"}
		}
	}
	return ck.Value, nil
}

func (s *Server) originAllowed(o string) bool {
	for _, a := range s.corsOrigins() {
		if a == o {
			return true
		}
	}
	return false
}

// issueSession hands out a session after a full sign-in: a cookie for the web
// (mode "cookie"), or a bearer token in the body for desktop and mobile.
func (s *Server) issueSession(ctx context.Context, w http.ResponseWriter, u *User, mode string, remember bool) (map[string]any, error) {
	tid := ""
	if u.TenantID != nil {
		tid = *u.TenantID
	}
	ttl := sessionTTL
	if mode == "cookie" && !remember {
		ttl = shortTTL
	}
	tok, err := s.tokenTTL(u, tid, "", ttl)
	if err != nil {
		return nil, err
	}
	out := map[string]any{"user": u}
	if mode == "cookie" {
		out["csrf_token"] = s.startCookieSession(w, tok, remember)
		out["session"] = "cookie"
	} else {
		out["token"] = tok
	}
	return out, nil
}

func (s *Server) tokenTTL(u *User, tid, imp string, ttl time.Duration) (string, error) {
	var ver int
	s.DB.QueryRow(context.Background(), `select token_version from users where id=$1`, u.ID).Scan(&ver)
	return auth.Sign(s.Cfg.JWTSecret, auth.Claims{UserID: u.ID, TenantID: tid, Role: u.Role, ImpersonatedBy: imp, Ver: ver}, ttl)
}

// mfaToken is a 5-minute ticket that only lets its holder finish two-factor sign-in.
func (s *Server) mfaToken(u *User) (string, error) {
	var ver int
	s.DB.QueryRow(context.Background(), `select token_version from users where id=$1`, u.ID).Scan(&ver)
	return auth.Sign(s.Cfg.JWTSecret, auth.Claims{UserID: u.ID, Role: u.Role, Ver: ver, Purpose: "mfa"}, 5*time.Minute)
}

func sessionMode(v string) string {
	if strings.EqualFold(v, "cookie") {
		return "cookie"
	}
	return "token"
}

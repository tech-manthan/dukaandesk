// Package auth signs and checks login tokens and passwords, and holds role permissions.
package auth

import (
	"errors"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"golang.org/x/crypto/bcrypt"
)

type Claims struct {
	UserID   string `json:"uid"`
	TenantID string `json:"tid,omitempty"`
	Role     string `json:"role"`
	// ImpersonatedBy is set when a super-admin opens a business for support.
	ImpersonatedBy string `json:"imp,omitempty"`
	// Ver must match users.token_version; changing the password or signing out everywhere bumps it.
	Ver int `json:"ver"`
	// Purpose is empty for a session. "mfa" marks a short-lived token that only lets the
	// holder finish two-factor sign-in (or set it up); it is never a session.
	Purpose string `json:"pur,omitempty"`
	jwt.RegisteredClaims
}

func Sign(secret []byte, c Claims, ttl time.Duration) (string, error) {
	c.RegisteredClaims = jwt.RegisteredClaims{IssuedAt: jwt.NewNumericDate(time.Now()), ExpiresAt: jwt.NewNumericDate(time.Now().Add(ttl)), Issuer: "dukaandesk"}
	return jwt.NewWithClaims(jwt.SigningMethodHS256, c).SignedString(secret)
}

func Parse(secret []byte, tok string) (*Claims, error) {
	c := &Claims{}
	t, err := jwt.ParseWithClaims(tok, c, func(t *jwt.Token) (any, error) {
		if _, ok := t.Method.(*jwt.SigningMethodHMAC); !ok {
			return nil, errors.New("bad signing method")
		}
		return secret, nil
	})
	if err != nil || !t.Valid {
		return nil, errors.New("invalid token")
	}
	return c, nil
}

func HashPassword(pw string) (string, error) {
	b, err := bcrypt.GenerateFromPassword([]byte(pw), 10)
	return string(b), err
}

func CheckPassword(hash, pw string) bool {
	return bcrypt.CompareHashAndPassword([]byte(hash), []byte(pw)) == nil
}

// Actions that are limited by role. Everything else is open to any signed-in user of the business,
// subject to the module being on and to owner scoping (sales staff see their own records).
const (
	ActSettings = "settings" // business settings, branding, flags, templates, integrations
	ActStaff    = "staff"    // add or change staff
	ActDelete   = "delete"   // delete records
	ActViewAll  = "view_all" // see every salesperson's records
	ActReports  = "reports"  // business-wide reports and cash
	ActExport   = "export"   // backups, exports, audit log
)

var rolePerms = map[string]map[string]bool{
	"owner":   {ActSettings: true, ActStaff: true, ActDelete: true, ActViewAll: true, ActReports: true, ActExport: true},
	"admin":   {ActSettings: true, ActStaff: true, ActDelete: true, ActViewAll: true, ActReports: true, ActExport: true},
	"manager": {ActDelete: true, ActViewAll: true, ActReports: true},
	"sales":   {},
	"staff":   {},
}

// Can checks the role table, then per-user overrides such as {"view_all": true}.
func Can(role string, overrides map[string]bool, action string) bool {
	if v, ok := overrides[action]; ok {
		return v
	}
	return rolePerms[role][action]
}

func ValidRole(r string) bool { _, ok := rolePerms[r]; return ok }

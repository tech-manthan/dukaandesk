package auth

import (
	"testing"
	"time"
)

func TestTOTPRFC6238(t *testing.T) {
	// RFC 6238 appendix B, SHA-1 secret "12345678901234567890"
	secret := b32.EncodeToString([]byte("12345678901234567890"))
	for ts, want := range map[int64]string{59: "287082", 1111111109: "081804", 1234567890: "005924", 2000000000: "279037"} {
		if got := TOTPCode(secret, time.Unix(ts, 0)); got != want {
			t.Errorf("t=%d got %s want %s", ts, got, want)
		}
	}
}

func TestTOTPNoReuseAndDrift(t *testing.T) {
	s := NewTOTPSecret()
	now := time.Unix(1_800_000_000, 0)
	code := TOTPCode(s, now)
	st, ok := VerifyTOTP(s, code, now, 0)
	if !ok {
		t.Fatal("valid code refused")
	}
	if _, ok := VerifyTOTP(s, code, now, st); ok {
		t.Fatal("code reused")
	}
	if _, ok := VerifyTOTP(s, TOTPCode(s, now.Add(-30*time.Second)), now, 0); !ok {
		t.Fatal("30 s drift refused")
	}
	if _, ok := VerifyTOTP(s, TOTPCode(s, now.Add(-120*time.Second)), now, 0); ok {
		t.Fatal("2 minute old code accepted")
	}
}

func TestSealOpen(t *testing.T) {
	sealed, _ := Seal([]byte("k"), "SECRET")
	if got, err := Open([]byte("k"), sealed); err != nil || got != "SECRET" {
		t.Fatal(got, err)
	}
	if _, err := Open([]byte("other"), sealed); err == nil {
		t.Fatal("wrong key opened it")
	}
}

func TestRecoveryCodes(t *testing.T) {
	codes, hashes := RecoveryCodes(10)
	if len(codes) != 10 || HashRecoveryCode(codes[3]) != hashes[3] {
		t.Fatal("hash mismatch")
	}
	if HashRecoveryCode(" "+codes[0][:4]+codes[0][5:]+" ") != hashes[0] {
		t.Fatal("code without dash should still match")
	}
}

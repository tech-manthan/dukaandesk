package adapters

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// LocalStorage keeps files on disk. In production point it at a disk in an Indian region,
// or swap in an S3-compatible store (AWS Mumbai, etc.) with the same interface.
type LocalStorage struct{ Dir string }

func (l LocalStorage) Put(ctx context.Context, key string, data []byte) (string, error) {
	key = filepath.Clean("/" + key)[1:]
	p := filepath.Join(l.Dir, key)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return "", err
	}
	if err := os.WriteFile(p, data, 0o640); err != nil {
		return "", err
	}
	return "file://" + key, nil
}

func (l LocalStorage) Get(ctx context.Context, loc string) ([]byte, error) {
	key := strings.TrimPrefix(loc, "file://")
	if strings.Contains(key, "..") {
		return nil, fmt.Errorf("bad location")
	}
	return os.ReadFile(filepath.Join(l.Dir, key))
}

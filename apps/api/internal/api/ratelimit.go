package api

import (
	"context"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

// RateLimiter counts hits per key in a time window. With REDIS_URL set, every API
// instance shares the same counts; without it each instance counts on its own.
type RateLimiter interface {
	Allow(ctx context.Context, key string, n int, window time.Duration) bool
}

type memoryLimiter struct{ byWindow map[string]*limiter }

func (m *memoryLimiter) Allow(_ context.Context, key string, n int, window time.Duration) bool {
	id := window.String() + "/" + itoa(n)
	l, ok := m.byWindow[id]
	if !ok {
		l = newLimiter(n, window)
		m.byWindow[id] = l
	}
	return l.allow(key, time.Now())
}

func itoa(n int) string {
	b := []byte{}
	if n == 0 {
		return "0"
	}
	for n > 0 {
		b = append([]byte{byte('0' + n%10)}, b...)
		n /= 10
	}
	return string(b)
}

// Sliding window in a sorted set: drop old hits, count, add this one, all in one script.
var slidingScript = redis.NewScript(`
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', key, 0, now - window)
local count = redis.call('ZCARD', key)
if count >= limit then
  redis.call('PEXPIRE', key, window)
  return 0
end
redis.call('ZADD', key, now, ARGV[4])
redis.call('PEXPIRE', key, window)
return 1
`)

type redisLimiter struct {
	rdb      *redis.Client
	fallback RateLimiter
}

func (l *redisLimiter) Allow(ctx context.Context, key string, n int, window time.Duration) bool {
	now := time.Now().UnixMilli()
	member := itoa(int(now)) + "-" + randSuffix()
	res, err := slidingScript.Run(ctx, l.rdb, []string{"dd:rl:" + key}, now, window.Milliseconds(), n, member).Int()
	if err != nil {
		// Redis is down: keep limiting, per instance, rather than letting everything through.
		return l.fallback.Allow(ctx, key, n, window)
	}
	return res == 1
}

var (
	sfx   uint64
	sfxMu sync.Mutex
)

func randSuffix() string {
	sfxMu.Lock()
	sfx++
	v := sfx
	sfxMu.Unlock()
	return itoa(int(v % 1_000_000_000))
}

// NewRateLimiter returns a Redis limiter when url is set, otherwise an in-memory one.
func NewRateLimiter(url string) (RateLimiter, error) {
	mem := &memoryLimiter{byWindow: map[string]*limiter{}}
	if url == "" {
		return mem, nil
	}
	opt, err := redis.ParseURL(url)
	if err != nil {
		return nil, err
	}
	return &redisLimiter{rdb: redis.NewClient(opt), fallback: mem}, nil
}

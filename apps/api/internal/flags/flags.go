// Package flags holds the 30-module catalog and resolves which modules are on for a business.
// catalog.json is a copy of packages/shared/src/catalog.json; a test keeps them identical.
package flags

import (
	_ "embed"
	"encoding/json"
	"hash/fnv"
	"slices"
)

//go:embed catalog.json
var catalogJSON []byte

type Feature struct {
	No          int      `json:"no"`
	Key         string   `json:"key"`
	Name        string   `json:"name"`
	NameHi      string   `json:"nameHi"`
	Description string   `json:"description"`
	DependsOn   []string `json:"dependsOn"`
	Platform    bool     `json:"platform"`
	V1          bool     `json:"v1"`
}

type Plan struct {
	Code        string   `json:"code"`
	Name        string   `json:"name"`
	PricePaise  int64    `json:"pricePaise"`
	MaxUsers    int      `json:"maxUsers"`
	MaxContacts int      `json:"maxContacts"`
	Features    []string `json:"features"`
}

type Catalog struct {
	Features []Feature `json:"features"`
	Plans    []Plan    `json:"plans"`
}

var catalog Catalog

func init() {
	if err := json.Unmarshal(catalogJSON, &catalog); err != nil {
		panic("flags: bad catalog.json: " + err.Error())
	}
}

func All() []Feature      { return catalog.Features }
func Plans() []Plan       { return catalog.Plans }
func CatalogJSON() []byte { return catalogJSON }

func Get(key string) (Feature, bool) {
	for _, f := range catalog.Features {
		if f.Key == key {
			return f, true
		}
	}
	return Feature{}, false
}

func IsKey(key string) bool { _, ok := Get(key); return ok }

type Global struct {
	Enabled        bool
	RolloutPercent int
}

type Inputs struct {
	TenantID     string
	PlanFeatures []string
	Overrides    map[string]bool
	Global       map[string]Global
}

// RolloutBucket gives a stable 0..99 bucket. Same algorithm (FNV-1a 32) as the TS package.
func RolloutBucket(tenantID, key string) int {
	h := fnv.New32a()
	h.Write([]byte(tenantID + ":" + key))
	return int(h.Sum32() % 100)
}

// Resolve returns the effective flag map: plan or override, platform switch and rollout,
// then dependencies (a module is off when anything it needs is off).
func Resolve(in Inputs) map[string]bool {
	raw := map[string]bool{}
	for _, f := range catalog.Features {
		if f.Platform {
			continue
		}
		on := slices.Contains(in.PlanFeatures, f.Key)
		if v, ok := in.Overrides[f.Key]; ok {
			on = v
		}
		if g, ok := in.Global[f.Key]; ok {
			if !g.Enabled {
				on = false
			} else if g.RolloutPercent < 100 && in.TenantID != "" && RolloutBucket(in.TenantID, f.Key) >= g.RolloutPercent {
				on = false
			}
		}
		raw[f.Key] = on
	}
	memo := map[string]bool{}
	var eff func(k string, seen map[string]bool) bool
	eff = func(k string, seen map[string]bool) bool {
		if v, ok := memo[k]; ok {
			return v
		}
		if seen[k] {
			return false
		}
		seen[k] = true
		f, _ := Get(k)
		ok := raw[k]
		for _, d := range f.DependsOn {
			if !eff(d, seen) {
				ok = false
			}
		}
		memo[k] = ok
		return ok
	}
	out := map[string]bool{}
	for _, f := range catalog.Features {
		if f.Platform {
			out[f.Key] = false
			continue
		}
		out[f.Key] = eff(f.Key, map[string]bool{})
	}
	return out
}

// Dependents lists modules that switch off when key is off.
func Dependents(key string) []string {
	var out []string
	var walk func(k string)
	walk = func(k string) {
		for _, f := range catalog.Features {
			if slices.Contains(f.DependsOn, k) && !slices.Contains(out, f.Key) {
				out = append(out, f.Key)
				walk(f.Key)
			}
		}
	}
	walk(key)
	return out
}

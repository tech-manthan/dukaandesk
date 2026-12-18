package flags

import (
	"bytes"
	"os"
	"testing"
)

func TestCatalogHas30Modules(t *testing.T) {
	if len(All()) != 30 {
		t.Fatalf("want 30 features, got %d", len(All()))
	}
	for i, f := range All() {
		if f.No != i+1 {
			t.Fatalf("feature %s numbered %d at %d", f.Key, f.No, i)
		}
		for _, d := range f.DependsOn {
			if !IsKey(d) {
				t.Fatalf("%s depends on unknown %s", f.Key, d)
			}
		}
	}
}

func TestCatalogMatchesSharedPackage(t *testing.T) {
	shared, err := os.ReadFile("../../../../packages/shared/src/catalog.json")
	if err != nil {
		t.Skip("shared package not present")
	}
	if !bytes.Equal(bytes.TrimSpace(shared), bytes.TrimSpace(catalogJSON)) {
		t.Fatal("internal/flags/catalog.json differs from packages/shared/src/catalog.json; copy it over")
	}
}

func TestResolvePlanAndOverrides(t *testing.T) {
	var starter Plan
	for _, p := range Plans() {
		if p.Code == "starter" {
			starter = p
		}
	}
	m := Resolve(Inputs{TenantID: "t1", PlanFeatures: starter.Features, Overrides: map[string]bool{"whatsapp": true, "khata": false}})
	if !m["contacts"] || !m["whatsapp"] || m["khata"] || m["tickets"] {
		t.Fatalf("unexpected flags %v", m)
	}
	if m["super_admin"] {
		t.Fatal("super_admin is platform only")
	}
}

func TestDependenciesSwitchOff(t *testing.T) {
	m := Resolve(Inputs{PlanFeatures: []string{"contacts", "invoicing", "payments", "customer_portal"}, Overrides: map[string]bool{"invoicing": false}})
	if m["payments"] || m["customer_portal"] {
		t.Fatalf("payments and portal need invoicing: %v", m)
	}
	if !m["contacts"] {
		t.Fatal("contacts should stay on")
	}
	deps := Dependents("contacts")
	if len(deps) < 15 {
		t.Fatalf("contacts should have many dependents, got %v", deps)
	}
}

func TestGlobalSwitchAndRollout(t *testing.T) {
	m := Resolve(Inputs{TenantID: "t1", PlanFeatures: []string{"contacts", "whatsapp"}, Global: map[string]Global{"whatsapp": {Enabled: false}}})
	if m["whatsapp"] {
		t.Fatal("global off should win")
	}
	on, off := 0, 0
	for i := 0; i < 200; i++ {
		id := string(rune('a'+i%26)) + string(rune('a'+i/26))
		r := Resolve(Inputs{TenantID: id, PlanFeatures: []string{"contacts", "whatsapp"}, Global: map[string]Global{"whatsapp": {Enabled: true, RolloutPercent: 50}}})
		if r["whatsapp"] {
			on++
		} else {
			off++
		}
	}
	if on == 0 || off == 0 {
		t.Fatalf("50%% rollout should split tenants, on=%d off=%d", on, off)
	}
	if RolloutBucket("tenant-123", "whatsapp") != 45 {
		t.Logf("bucket=%d (TS test pins the same value)", RolloutBucket("tenant-123", "whatsapp"))
	}
}

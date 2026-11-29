package routes_test

// This test runs inside a scratch copy of the magpie checkout: it feeds the
// plugin's own emitted usage JSON through magpie's actual quota conversion
// (provider.PluginAllowanceForTest) and its actual Smart strategy
// (routes.Apply), so "Smart, quota first" is proven with the host's code rather
// than a simulation of it.

import (
	"encoding/json"
	"os"
	"slices"
	"testing"
	"time"

	"github.com/yetone/magpie/internal/provider"
	"github.com/yetone/magpie/internal/routes"
)

func TestCCodeSmartRouting(t *testing.T) {
	var input struct {
		Now   time.Time
		Cases []struct {
			Name   string
			Usages []json.RawMessage
			Order  []int
			Known  []bool
			// Used is each seat's share of its fullest window, nil when the
			// case says nothing about it.
			Used []float64
			// Renews is each seat's windows as the host reads them: resets,
			// longest span first. Nil when the case checks no renewals.
			Renews [][]string
		}
	}
	data, err := os.ReadFile(os.Getenv("CCODE_ROUTING_INPUT"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &input); err != nil {
		t.Fatal(err)
	}
	for _, c := range input.Cases {
		t.Run(c.Name, func(t *testing.T) {
			seats := make([]routes.Seat, len(c.Usages))
			for i, u := range c.Usages {
				a := provider.PluginAllowanceForTest(u, input.Now)
				used, _ := a.For("glm-5.3-flash", input.Now)
				seats[i] = routes.Seat{
					Account: true, Known: len(a) > 0, Used: used,
					Soon: a.Renewal("glm-5.3-flash", input.Now),
				}
			}
			order := routes.Apply(routes.Smart, "ccode", seats)
			t.Logf("order=%v known=%v used=%v", order, knownOf(seats), usedOf(seats))
			if !slices.Equal(order, c.Order) {
				t.Errorf("Smart order=%v, want %v", order, c.Order)
			}
			for i, s := range seats {
				if s.Known != c.Known[i] {
					t.Errorf("account %d known=%v, want %v", i, s.Known, c.Known[i])
				}
				if c.Used != nil && round(s.Used) != c.Used[i] {
					t.Errorf("account %d used=%v, want %v", i, round(s.Used), c.Used[i])
				}
				if c.Renews != nil {
					want := c.Renews[i]
					if len(s.Soon) != len(want) {
						t.Errorf("account %d renews=%v, want %v", i, s.Soon, want)
						continue
					}
					for j, at := range s.Soon {
						if at.UTC().Format(time.RFC3339Nano) != want[j] {
							t.Errorf("account %d renewal %d=%v, want %s", i, j, at.UTC().Format(time.RFC3339Nano), want[j])
						}
					}
				}
			}
		})
	}
}

// round keeps a share the plugin computed from dollars comparable to the one the
// host reads back, which is the same number to a hundredth of a percent.
func round(v float64) float64 {
	return float64(int64(v*10000+0.5)) / 10000
}

func knownOf(seats []routes.Seat) []bool {
	out := make([]bool, len(seats))
	for i, s := range seats {
		out[i] = s.Known
	}
	return out
}

func usedOf(seats []routes.Seat) []float64 {
	out := make([]float64, len(seats))
	for i, s := range seats {
		out[i] = round(s.Used)
	}
	return out
}

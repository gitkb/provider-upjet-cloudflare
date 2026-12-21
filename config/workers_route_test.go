package config_test

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/crossplane/crossplane-runtime/v2/pkg/logging"
	"github.com/crossplane/crossplane-runtime/v2/pkg/meta"
	tfjson "github.com/crossplane/upjet/v2/pkg/resource/json"
	"github.com/crossplane/upjet/v2/pkg/terraform"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	workers "github.com/wildbitca/provider-upjet-cloudflare/apis/namespaced/workers/v1alpha1"
	"github.com/wildbitca/provider-upjet-cloudflare/config"
)

// Cloudflare Read builds /zones/{zone_id}/workers/routes/{id} from the
// synthetic state Upjet writes before refreshing an adopted Route.
func TestWorkersRouteRefreshState(t *testing.T) {
	zone, route, pattern := "zone-1", "route-1", "example.org/*"
	cr := &workers.Route{ObjectMeta: metav1.ObjectMeta{Name: "gateway", Namespace: "test", UID: "gateway-uid"}}
	cr.Spec.ForProvider.ZoneID = &zone
	cr.Spec.ForProvider.Pattern = &pattern
	meta.SetExternalName(cr, route)

	t.Setenv("TMPDIR", t.TempDir())
	ws := terraform.NewWorkspaceStore(logging.NewNopLogger(), terraform.WithDisableInit(true))
	cfg := config.GetProviderNamespaced().Resources["cloudflare_workers_route"]
	if cfg == nil {
		t.Fatal("missing Workers Route configuration")
	}
	if _, err := ws.Workspace(context.Background(), nil, cr, terraform.Setup{}, cfg); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(os.TempDir(), string(cr.GetUID()), "terraform.tfstate"))
	if err != nil {
		t.Fatal(err)
	}
	var state tfjson.StateV4
	if err := tfjson.JSParser.Unmarshal(raw, &state); err != nil {
		t.Fatal(err)
	}
	var attrs map[string]any
	if err := tfjson.JSParser.Unmarshal(state.GetAttributes(), &attrs); err != nil {
		t.Fatal(err)
	}
	if attrs["zone_id"] != zone || attrs["id"] != route {
		t.Fatalf("observed zone_id=%v id=%v, want %s and %s", attrs["zone_id"], attrs["id"], zone, route)
	}
}

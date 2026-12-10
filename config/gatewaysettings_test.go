package config

import (
	"testing"

	"github.com/crossplane/upjet/v2/pkg/resource"

	clusterzero "github.com/wildbitca/provider-upjet-cloudflare/apis/cluster/zero/v1alpha1"
	zero "github.com/wildbitca/provider-upjet-cloudflare/apis/namespaced/zero/v1alpha1"
)

// Upjet's late initializer cannot copy a map of objects; an observed
// settings.regions must not fail the observe.
func TestGatewaySettingsRegionsAreNotLateInitialized(t *testing.T) {
	observed := []byte(`{"account_id":"a","settings":{"activity_log":{"enabled":true},"regions":{"wnam":{"tls_decrypt":{"enabled":true}}}}}`)
	for name, tr := range map[string]resource.Terraformed{
		"namespaced": &zero.TrustGatewaySettings{},
		"cluster":    &clusterzero.TrustGatewaySettings{},
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := tr.LateInitialize(observed); err != nil {
				t.Fatalf("LateInitialize() = %v", err)
			}
			params, err := tr.GetParameters()
			if err != nil {
				t.Fatal(err)
			}
			settings, _ := params["settings"].(map[string]any)
			if settings["activity_log"] == nil {
				t.Fatal("other settings were not late-initialized")
			}
			if settings["regions"] != nil {
				t.Fatalf("regions late-initialized into the spec: %v", settings["regions"])
			}
		})
	}
}

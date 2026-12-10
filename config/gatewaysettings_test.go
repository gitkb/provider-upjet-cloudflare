package config

import (
	"reflect"
	"testing"

	"github.com/crossplane/upjet/v2/pkg/resource"

	clusterzero "github.com/wildbitca/provider-upjet-cloudflare/apis/cluster/zero/v1alpha1"
	zero "github.com/wildbitca/provider-upjet-cloudflare/apis/namespaced/zero/v1alpha1"
)

// Fails unless patches/upjet-lateinit-map-of-struct.patch is applied, i.e.
// unless the tests run after `make vendor`.
//
// settings.regions is a map of objects. An omitted map would otherwise plan
// as a removal of the live regions; late initialization copies them into the
// spec, so an unchanged manifest plans nothing. A declared map stays as is.
func TestGatewaySettingsRegionsAreLateInitialized(t *testing.T) {
	observed := []byte(`{"account_id":"a","settings":{"activity_log":{"enabled":true},"regions":{"wnam":{"certificate":{"id":"c"},"tls_decrypt":{"enabled":true}}}}}`)
	want := map[string]any{"wnam": map[string]any{"certificate": map[string]any{"id": "c"}, "tls_decrypt": map[string]any{"enabled": true}}}
	declared := map[string]any{"enam": map[string]any{"tls_decrypt": map[string]any{"enabled": false}}}
	for name, tc := range map[string]struct {
		tr   resource.Terraformed
		spec map[string]any
		want map[string]any
	}{
		"namespaced omitted":  {&zero.TrustGatewaySettings{}, nil, want},
		"cluster omitted":     {&clusterzero.TrustGatewaySettings{}, nil, want},
		"namespaced declared": {&zero.TrustGatewaySettings{}, declared, declared},
	} {
		t.Run(name, func(t *testing.T) {
			if tc.spec != nil {
				if err := tc.tr.SetParameters(map[string]any{"settings": map[string]any{"regions": tc.spec}}); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := tc.tr.LateInitialize(observed); err != nil {
				t.Fatalf("LateInitialize() = %v (is the vendored upjet patched? run `make vendor`)", err)
			}
			params, err := tc.tr.GetParameters()
			if err != nil {
				t.Fatal(err)
			}
			settings, _ := params["settings"].(map[string]any)
			if !reflect.DeepEqual(settings["regions"], tc.want) {
				t.Fatalf("settings.regions = %v, want %v", settings["regions"], tc.want)
			}
		})
	}
}

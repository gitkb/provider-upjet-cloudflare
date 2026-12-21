package config

import (
	"context"
	"testing"

	"github.com/crossplane/upjet/v2/pkg/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

func TestWorkersRouteExternalName(t *testing.T) {
	const zone = "d9b8169cf1a3c5cc37fe5040cc7b0db7"
	const route = "394ecb2c6017461c868c101d64ded9af"
	cfg := ExternalNameConfigs["cloudflare_workers_route"]
	for name, tc := range map[string]struct {
		external, zoneID string
		wantErr          bool
	}{
		"existing route":   {route, zone, false},
		"same zone import": {zone + "/" + route, zone, false},
		"missing zone":     {route, "", true},
		"missing route":    {"", zone, true},
		"empty leaf":       {zone + "/", zone, true},
		"wrong zone":       {"other/" + route, zone, true},
		"extra segment":    {zone + "/" + zone + "/" + route, zone, true},
	} {
		t.Run(name, func(t *testing.T) {
			params := map[string]interface{}{}
			if tc.zoneID != "" {
				params["zone_id"] = tc.zoneID
			}
			id, err := cfg.GetIDFn(context.Background(), tc.external, params, nil)
			if (err != nil) != tc.wantErr || (!tc.wantErr && id != route) {
				t.Fatalf("refresh ID = %q, err = %v, expected leaf %q or wantErr=%t", id, err, route, tc.wantErr)
			}
			if cfg.GetImportIDFn == nil {
				t.Fatal("missing separate Terraform import ID function")
			}
			imp, err := cfg.GetImportIDFn(context.Background(), tc.external, params, nil)
			if (err != nil) != tc.wantErr || (!tc.wantErr && imp != zone+"/"+route) {
				t.Fatalf("import ID = %q, err = %v, wantErr=%t", imp, err, tc.wantErr)
			}
		})
	}
}

func TestMonetizationRulesExternalName(t *testing.T) {
	cfg, ok := ExternalNameConfigs["cloudflare_monetization_rules"]
	if !ok {
		t.Fatal("cloudflare_monetization_rules is not configured")
	}
	got, err := cfg.GetExternalNameFn(map[string]interface{}{"zone_id": "d9b8169cf1a3c5cc37fe5040cc7b0db7"})
	if err != nil {
		t.Fatalf("GetExternalNameFn() error = %v", err)
	}
	if want := "d9b8169cf1a3c5cc37fe5040cc7b0db7"; got != want {
		t.Fatalf("GetExternalNameFn() = %q, want %q", got, want)
	}
}

func TestR2DomainExternalNames(t *testing.T) {
	// Terraform state for these resources carries no `id`.
	tests := map[string]struct {
		resource string
		tfstate  map[string]interface{}
		want     string
		wantErr  bool
	}{
		"custom domain uses domain": {
			resource: "cloudflare_r2_custom_domain",
			tfstate: map[string]interface{}{
				"account_id":  "023e105f4ecef8ad9ca31a8372d0c353",
				"bucket_name": "example-bucket",
				"domain":      "prefix.example-domain.com",
			},
			want: "prefix.example-domain.com",
		},
		"custom domain requires domain": {
			resource: "cloudflare_r2_custom_domain",
			tfstate:  map[string]interface{}{"bucket_name": "example-bucket"},
			wantErr:  true,
		},
		"managed domain uses bucket name": {
			resource: "cloudflare_r2_managed_domain",
			tfstate: map[string]interface{}{
				"account_id":  "023e105f4ecef8ad9ca31a8372d0c353",
				"bucket_name": "example-bucket",
				"domain":      "pub-0123456789abcdef.r2.dev",
			},
			want: "example-bucket",
		},
	}

	for name, tc := range tests {
		t.Run(name, func(t *testing.T) {
			cfg, ok := ExternalNameConfigs[tc.resource]
			if !ok {
				t.Fatalf("%s is not configured", tc.resource)
			}
			got, err := cfg.GetExternalNameFn(tc.tfstate)
			if (err != nil) != tc.wantErr {
				t.Fatalf("GetExternalNameFn() error = %v, wantErr %t", err, tc.wantErr)
			}
			if got != tc.want {
				t.Fatalf("GetExternalNameFn() = %q, want %q", got, tc.want)
			}

			params := map[string]interface{}{"domain": "prefix.example-domain.com", "bucket_name": "example-bucket"}
			cfg.SetIdentifierArgumentFn(params, "")
			if params["domain"] != "prefix.example-domain.com" || params["bucket_name"] != "example-bucket" {
				t.Fatalf("SetIdentifierArgumentFn() overwrote spec arguments: %v", params)
			}
		})
	}
}

func TestR2DomainsAreIDLessAndYieldExternalName(t *testing.T) {
	p := GetProvider()
	for res, attr := range map[string]string{
		"cloudflare_r2_custom_domain":  "domain",
		"cloudflare_r2_managed_domain": "bucket_name",
	} {
		cfg := p.Resources[res]
		if cfg == nil {
			t.Fatalf("%s not in provider", res)
		}
		if _, ok := cfg.TerraformResource.Schema["id"]; ok {
			t.Fatalf("%s now has an id attribute; drop the custom external name", res)
		}
		state := map[string]any{"account_id": "a", "bucket_name": "bkt", "domain": "cdn.example.com", attr: "want-" + attr}
		cd := &metav1.ObjectMeta{}
		if _, err := resource.SetCriticalAnnotations(cd, cfg, state, ""); err != nil {
			t.Fatalf("%s: SetCriticalAnnotations() = %v", res, err)
		}
		if got := cd.GetAnnotations()["crossplane.io/external-name"]; got != "want-"+attr {
			t.Fatalf("%s: external-name = %q", res, got)
		}
	}
}

func TestRemovedResourcesAreNotConfigured(t *testing.T) {
	// cloudflare_registrar_domain was removed in Terraform provider v5.28.0.
	if _, ok := ExternalNameConfigs["cloudflare_registrar_domain"]; ok {
		t.Fatal("cloudflare_registrar_domain must not be configured")
	}
}

package workerplacement

import (
	"reflect"
	"testing"
)

func TestClearRemoved(t *testing.T) {
	smart := "smart"
	cases := []struct {
		name           string
		params         map[string]any
		declaredAtInit bool
		observed       *string
		want           map[string]any
	}{
		{"declared mode is kept", map[string]any{"placement": map[string]any{"mode": "smart"}}, false, &smart, map[string]any{"placement": map[string]any{"mode": "smart"}}},
		{"removed while observed is turned off", map[string]any{}, false, &smart, map[string]any{"placement": map[string]any{}}},
		{"empty while observed is turned off", map[string]any{"placement": map[string]any{}}, false, &smart, map[string]any{"placement": map[string]any{}}},
		{"removed and not observed stays out", map[string]any{}, false, nil, map[string]any{}},
		{"empty and not observed is left out", map[string]any{"placement": map[string]any{}}, false, nil, map[string]any{}},
		{"declared only at init is left to init", map[string]any{}, true, &smart, map[string]any{}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ClearRemoved(tc.params, tc.declaredAtInit, tc.observed)
			if !reflect.DeepEqual(tc.params, tc.want) {
				t.Fatalf("parameters = %v, want %v", tc.params, tc.want)
			}
		})
	}
}

package proxy

import (
	"errors"
	"strings"
	"testing"
)

func TestTCPStartPortEnvironmentSelectsOnlyExactNativeListeners(t *testing.T) {
	for value, want := range map[string]uint16{"": 0, "80": 80, "443": 443, "21047": 21047, "8080": 8080, "8000": 8000} {
		t.Setenv("TELESCOPE_CLOUD_TCP_START_PORT", value)
		got, err := configuredTCPStartPort(true, false)
		if err != nil || got != want {
			t.Fatalf("native listener configuration was not retained: got=%d want=%d", got, want)
		}
	}
}

func TestTCPStartPortEnvironmentRejectsWrongModesWithoutChangingDefaults(t *testing.T) {
	for _, mode := range [][2]bool{{false, false}, {false, true}, {true, true}} {
		for _, value := range []string{"80", "443", "21047", "8080", "8000"} {
			t.Setenv("TELESCOPE_CLOUD_TCP_START_PORT", value)
			if port, err := configuredTCPStartPort(mode[0], mode[1]); port != 0 || !errors.Is(err, errTCPStartPort) {
				t.Fatal("explicit listener was admitted outside an exclusive TCP-only policy")
			}
		}
	}
	// An absent override retains both ordinary automatic and UDP-relay-only
	// operation. Existing contradictory route policies still fail closed.
	t.Setenv("TELESCOPE_CLOUD_TCP_START_PORT", "")
	for _, mode := range [][2]bool{{false, false}, {false, true}, {true, false}} {
		if port, err := configuredTCPStartPort(mode[0], mode[1]); port != 0 || err != nil {
			t.Fatal("empty override changed the existing route configuration")
		}
	}
	if _, err := configuredTCPStartPort(true, true); !errors.Is(err, errTCPStartPort) {
		t.Fatal("contradictory route policies were accepted")
	}
}

func TestTCPStartPortEnvironmentRejectsMalformedInputWithoutExposingIt(t *testing.T) {
	for _, value := range []string{"0", "0443", "+443", "443 ", " 443", "443\n", "443.0", "65536", "1", "https", "private-provider-value", strings.Repeat("x", 4096)} {
		t.Setenv("TELESCOPE_CLOUD_TCP_START_PORT", value)
		port, err := configuredTCPStartPort(true, false)
		if port != 0 || !errors.Is(err, errTCPStartPort) || err.Error() != "proxy: invalid cloud TCP start port configuration" {
			t.Fatal("malformed listener did not produce the fixed configuration error")
		}
		if strings.Contains(err.Error(), value) {
			t.Fatal("environment input escaped the fixed error")
		}
	}
}

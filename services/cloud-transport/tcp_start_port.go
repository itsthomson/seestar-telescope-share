package proxy

import (
	"errors"
	"os"
)

var errTCPStartPort = errors.New("proxy: invalid cloud TCP start port configuration")

// Only the five native raw-protocol listeners are selectable. This changes
// neither authentication nor the policy after an authenticated relay refusal.
// Keep errors fixed: the environment may contain private or malformed input.
func configuredTCPStartPort(tcpOnly, udpRelayOnly bool) (uint16, error) {
	value := os.Getenv("TELESCOPE_CLOUD_TCP_START_PORT")
	if tcpOnly && udpRelayOnly || value != "" && !tcpOnly {
		return 0, errTCPStartPort
	}
	switch value {
	case "":
		return 0, nil
	case "80":
		return 80, nil
	case "443":
		return 443, nil
	case "21047":
		return 21047, nil
	case "8080":
		return 8080, nil
	case "8000":
		return 8000, nil
	default:
		return 0, errTCPStartPort
	}
}

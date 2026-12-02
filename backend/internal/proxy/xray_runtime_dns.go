package proxy

import (
	"fmt"
	"net"
	"strings"
)

const xrayBridgeDNSTag = "bridge-dns"

type DnsDiagnosticSummary struct {
	HasConfig                  bool     `json:"hasConfig"`
	SourceFormat               string   `json:"sourceFormat"`
	EnhancedMode               string   `json:"enhancedMode"`
	NameserverCount            int      `json:"nameserverCount"`
	FallbackCount              int      `json:"fallbackCount"`
	ProxyServerNameserverCount int      `json:"proxyServerNameserverCount"`
	XrayServerCount            int      `json:"xrayServerCount"`
	Unsupported                []string `json:"unsupported"`
}

func parseXrayDNSConfig(raw string) (map[string]interface{}, error) {
	cfg := parseClashBridgeDNS(raw)
	if strings.TrimSpace(raw) == "" || cfg.disabled() {
		return nil, nil
	}
	servers, _ := xrayDNSServers(cfg)
	if len(servers) == 0 {
		return nil, fmt.Errorf("Xray 桥接 DNS 没有可用地址，请提供 IP、DoH 或 TCP DNS 地址（Xray 不支持 DoT）")
	}
	return map[string]interface{}{"tag": xrayBridgeDNSTag, "servers": servers}, nil
}

func xrayDNSServers(cfg clashBridgeDNS) ([]interface{}, []string) {
	servers := make([]interface{}, 0)
	var unsupported []string
	seen := make(map[string]bool)
	// The internal resolver queries node addresses, while proxied application
	// traffic keeps the routing of the existing bridge outbound.
	for _, list := range [][]string{cfg.ProxyServerNameserver, cfg.Nameserver, cfg.Fallback, cfg.DefaultNameserver} {
		for _, value := range list {
			if seen[value] {
				continue
			}
			seen[value] = true
			if server := xrayDNSServer(value); server != nil {
				servers = append(servers, server)
			} else {
				unsupported = append(unsupported, value)
			}
		}
	}
	return servers, unsupported
}

func xrayDNSServer(raw string) interface{} {
	endpoint, ok := parseBridgeDNSEndpoint(raw)
	if !ok {
		return nil
	}
	switch endpoint.scheme {
	case "system":
		return "localhost"
	case "udp":
		// Xray expects a bare UDP IP and an optional separate port field.
		if net.ParseIP(endpoint.host) == nil {
			return nil
		}
		if endpoint.port == 0 {
			return endpoint.host
		}
		return map[string]interface{}{"address": endpoint.host, "port": endpoint.port}
	case "https", "https+local", "tcp", "tcp+local":
		return endpoint.url.String()
	default:
		return nil
	}
}

func buildDnsDiagnosticSummary(raw string) DnsDiagnosticSummary {
	if strings.TrimSpace(raw) == "" {
		return DnsDiagnosticSummary{}
	}
	cfg := parseClashBridgeDNS(raw)
	summary := DnsDiagnosticSummary{
		HasConfig:                  true,
		SourceFormat:               "list",
		EnhancedMode:               cfg.EnhancedMode,
		NameserverCount:            len(cfg.Nameserver),
		FallbackCount:              len(cfg.Fallback),
		ProxyServerNameserverCount: len(cfg.ProxyServerNameserver),
	}
	if cfg.IsYAML {
		summary.SourceFormat = "clash"
	}
	if !cfg.disabled() {
		servers, unsupported := xrayDNSServers(cfg)
		summary.XrayServerCount = len(servers)
		summary.Unsupported = unsupported
	}
	return summary
}

// applyXrayBridgeDNS configures only the physical proxy hop; chained subsequent
// hops are reached through their existing outbound routing.
func applyXrayBridgeDNS(outbounds, rules []interface{}) ([]interface{}, []interface{}) {
	if len(outbounds) > 0 {
		if first, ok := outbounds[0].(map[string]interface{}); ok {
			cloned := cloneStringInterfaceMap(first)
			stream, _ := cloned["streamSettings"].(map[string]interface{})
			stream = cloneStringInterfaceMap(stream)
			if stream == nil {
				stream = make(map[string]interface{})
			}
			cloned["streamSettings"] = stream
			socket, _ := stream["sockopt"].(map[string]interface{})
			socket = cloneStringInterfaceMap(socket)
			if socket == nil {
				socket = make(map[string]interface{})
			}
			stream["sockopt"] = socket
			socket["domainStrategy"] = "ForceIP"
			outbounds = append([]interface{}{cloned}, outbounds[1:]...)
		}
	}
	dnsRule := map[string]interface{}{
		"type":        "field",
		"inboundTag":  []string{xrayBridgeDNSTag},
		"outboundTag": "direct",
	}
	return outbounds, append([]interface{}{dnsRule}, rules...)
}

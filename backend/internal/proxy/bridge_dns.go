package proxy

import (
	"fmt"
	"net"
	"net/url"
	"strconv"
	"strings"
	"unicode"

	"ant-chrome/backend/internal/config"

	"gopkg.in/yaml.v3"
)

const (
	singBoxPublicDNSTag     = "public-dns"
	singBoxBackupDNSTag     = "backup-dns"
	singBoxProxyResolverTag = "proxy-server-dns"
)

// clashBridgeDNS 是 browser_proxies.dns_servers 的结构化视图。
// 订阅导入时该字段保存 Clash 的 "dns:" YAML 段（含 proxy-server-nameserver），
// 同时兼容历史逗号分隔的 DNS 列表。
type clashBridgeDNS struct {
	IsYAML                bool
	EnhancedMode          string
	Enable                *bool
	IPv6                  *bool
	UseHosts              *bool
	DefaultNameserver     []string
	Nameserver            []string
	Fallback              []string
	ProxyServerNameserver []string
	FallbackFilter        map[string]interface{}
}

func (c clashBridgeDNS) hasServers() bool {
	return len(c.Nameserver) > 0 || len(c.ProxyServerNameserver) > 0 ||
		len(c.DefaultNameserver) > 0 || len(c.Fallback) > 0
}

func (c clashBridgeDNS) disabled() bool {
	return c.Enable != nil && !*c.Enable
}

// BridgeDNSServers 返回可注入桥接配置的 DNS。
// 优先级：全局自定义 DNS（browser.bridge_custom_dns）> 节点自带订阅 DNS > 空（回退系统/公共 DNS）。
func BridgeDNSServers(cfg *config.Config, proxyConfig string, proxies []config.BrowserProxy, proxyId string) string {
	if custom := config.BridgeCustomDNSValue(cfg); custom != "" {
		return custom
	}
	return proxyDNSServersFor(proxyConfig, proxies, proxyId)
}

// proxyDNSServersFor 返回节点绑定的订阅 DNS。
// 先按 proxyId 精确匹配；proxyId 为空时按节点配置文本反查，避免桥接丢失订阅 DNS。
func proxyDNSServersFor(proxyConfig string, proxies []config.BrowserProxy, proxyId string) string {
	proxyId = strings.TrimSpace(proxyId)
	if proxyId != "" {
		for _, item := range proxies {
			if strings.EqualFold(strings.TrimSpace(item.ProxyId), proxyId) {
				return strings.TrimSpace(item.DnsServers)
			}
		}
	}
	src := strings.TrimSpace(proxyConfig)
	if src == "" {
		return ""
	}
	for _, item := range proxies {
		if strings.TrimSpace(item.ProxyConfig) == src {
			return strings.TrimSpace(item.DnsServers)
		}
	}
	return ""
}

func parseClashBridgeDNS(raw string) clashBridgeDNS {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return clashBridgeDNS{}
	}

	var wrapper struct {
		DNS map[string]interface{} `yaml:"dns"`
	}
	if err := yaml.Unmarshal([]byte(raw), &wrapper); err == nil && wrapper.DNS != nil {
		cfg := clashBridgeDNS{
			IsYAML:                true,
			Enable:                boolYAMLValue(wrapper.DNS["enable"]),
			IPv6:                  boolYAMLValue(wrapper.DNS["ipv6"]),
			UseHosts:              boolYAMLValue(wrapper.DNS["use-hosts"]),
			DefaultNameserver:     stringListYAMLValue(wrapper.DNS["default-nameserver"]),
			Nameserver:            stringListYAMLValue(wrapper.DNS["nameserver"]),
			Fallback:              stringListYAMLValue(wrapper.DNS["fallback"]),
			ProxyServerNameserver: stringListYAMLValue(wrapper.DNS["proxy-server-nameserver"]),
		}
		if filter, ok := wrapper.DNS["fallback-filter"].(map[string]interface{}); ok {
			cfg.FallbackFilter = filter
		}
		cfg.EnhancedMode, _ = wrapper.DNS["enhanced-mode"].(string)
		return cfg
	}

	list := splitDNSList(raw)
	if len(list) == 0 {
		return clashBridgeDNS{}
	}
	return clashBridgeDNS{Nameserver: list}
}

func boolYAMLValue(value interface{}) *bool {
	switch typed := value.(type) {
	case bool:
		return &typed
	case string:
		parsed, err := strconv.ParseBool(strings.TrimSpace(typed))
		if err == nil {
			return &parsed
		}
	}
	return nil
}

func stringListYAMLValue(value interface{}) []string {
	switch typed := value.(type) {
	case string:
		return splitDNSList(typed)
	case []string:
		return trimDNSList(typed)
	case []interface{}:
		list := make([]string, 0, len(typed))
		for _, item := range typed {
			if text, ok := item.(string); ok {
				list = append(list, text)
			}
		}
		return trimDNSList(list)
	}
	return nil
}

func splitDNSList(raw string) []string {
	parts := strings.FieldsFunc(raw, func(char rune) bool {
		return char == ',' || char == '\n' || char == '\r'
	})
	return trimDNSList(parts)
}

func trimDNSList(items []string) []string {
	list := make([]string, 0, len(items))
	for _, item := range items {
		item = strings.TrimSpace(item)
		if item != "" {
			list = append(list, item)
		}
	}
	return list
}

// buildMihomoDNSConfig 把订阅 DNS 转成 mihomo 的 dns 段。
// 桥接进程只服务单个节点，因此只透传节点域名解析相关字段：
// listen / fake-ip 等字段会带来端口占用与解析行为偏差，不下发。
func buildMihomoDNSConfig(raw string) map[string]interface{} {
	cfg := parseClashBridgeDNS(raw)
	if cfg.disabled() {
		return nil
	}
	// 过滤无法下发的地址：填错 DNS 时宁可不用，也不能让桥接配置被内核拒绝
	cfg.DefaultNameserver = filterMihomoDNS(cfg.DefaultNameserver, true)
	cfg.Nameserver = filterMihomoDNS(cfg.Nameserver, false)
	cfg.Fallback = filterMihomoDNS(cfg.Fallback, false)
	cfg.ProxyServerNameserver = filterMihomoDNS(cfg.ProxyServerNameserver, false)
	if !cfg.hasServers() {
		return nil
	}
	dns := map[string]interface{}{
		"enable": true,
		"ipv6":   false,
	}
	if cfg.Enable != nil {
		dns["enable"] = *cfg.Enable
	}
	if cfg.IPv6 != nil {
		dns["ipv6"] = *cfg.IPv6
	}
	if cfg.UseHosts != nil {
		dns["use-hosts"] = *cfg.UseHosts
	}
	if len(cfg.DefaultNameserver) > 0 {
		dns["default-nameserver"] = cfg.DefaultNameserver
	}
	for _, list := range [][]string{cfg.Nameserver, cfg.ProxyServerNameserver, cfg.Fallback, cfg.DefaultNameserver} {
		if len(list) > 0 {
			dns["nameserver"] = list
			break
		}
	}
	if len(cfg.Fallback) > 0 {
		dns["fallback"] = cfg.Fallback
	}
	if len(cfg.ProxyServerNameserver) > 0 {
		dns["proxy-server-nameserver"] = cfg.ProxyServerNameserver
	}
	if len(cfg.FallbackFilter) > 0 {
		dns["fallback-filter"] = cfg.FallbackFilter
	}
	return dns
}

func validateBridgeDNSConfig(raw string, engine string, configured bool) error {
	cfg := parseClashBridgeDNS(raw)
	if strings.TrimSpace(raw) == "" || cfg.disabled() || configured {
		return nil
	}
	return fmt.Errorf("%s 桥接 DNS 没有可用地址，请检查节点或全局 DNS 设置", engine)
}

// buildSingBoxDNSConfig 把订阅 DNS 转成 sing-box 的 dns 段。
// 返回的 resolverTag 用于给节点 outbound 指定 domain_resolver，
// 等价于 Clash 的 proxy-server-nameserver：只用订阅 DNS 解析节点域名。
func buildSingBoxDNSConfig(raw string) (map[string]interface{}, string) {
	cfg := parseClashBridgeDNS(raw)
	if cfg.disabled() || !cfg.hasServers() {
		return defaultSingBoxDNSConfig(), ""
	}

	servers := make([]interface{}, 0, 8)
	// 公共 DNS 始终保留：作为 final 兜底，也作为 DoH/DoT 域名的引导解析
	servers = append(servers,
		map[string]interface{}{"type": "udp", "tag": singBoxPublicDNSTag, "server": "223.5.5.5"},
		map[string]interface{}{"type": "udp", "tag": singBoxBackupDNSTag, "server": "119.29.29.29"},
	)

	bootstrapTag := singBoxPublicDNSTag
	if tags := appendSingBoxDNSServers(&servers, cfg.DefaultNameserver, "bootstrap-dns", singBoxPublicDNSTag); len(tags) > 0 {
		bootstrapTag = tags[0]
	}
	primaryTags := appendSingBoxDNSServers(&servers, cfg.Nameserver, "subscription-dns", bootstrapTag)
	fallbackTags := appendSingBoxDNSServers(&servers, cfg.Fallback, "subscription-fallback", bootstrapTag)
	proxyTags := appendSingBoxDNSServers(&servers, cfg.ProxyServerNameserver, singBoxProxyResolverTag, bootstrapTag)

	resolverTag := ""
	if len(proxyTags) > 0 {
		resolverTag = proxyTags[0]
	} else if len(primaryTags) > 0 {
		resolverTag = primaryTags[0]
	} else if len(fallbackTags) > 0 {
		resolverTag = fallbackTags[0]
	} else if bootstrapTag != singBoxPublicDNSTag {
		resolverTag = bootstrapTag
	}

	finalTag := singBoxPublicDNSTag
	if len(primaryTags) > 0 {
		finalTag = primaryTags[0]
	}
	strategy := "ipv4_only"
	if cfg.IPv6 != nil && *cfg.IPv6 {
		strategy = "prefer_ipv4"
	}

	return map[string]interface{}{
		"servers":  servers,
		"final":    finalTag,
		"strategy": strategy,
	}, resolverTag
}

func appendSingBoxDNSServers(target *[]interface{}, list []string, prefix string, bootstrapTag string) []string {
	tags := make([]string, 0, len(list))
	for index, raw := range list {
		tag := prefix
		if index > 0 {
			tag = fmt.Sprintf("%s-%d", prefix, index)
		}
		server := convertSingBoxDNSServer(raw, tag, bootstrapTag)
		if server == nil {
			continue
		}
		tags = append(tags, tag)
		*target = append(*target, server)
	}
	return tags
}

func convertSingBoxDNSServer(raw string, tag string, bootstrapTag string) map[string]interface{} {
	endpoint, ok := parseBridgeDNSEndpoint(raw)
	if !ok {
		return nil
	}
	if endpoint.scheme == "system" {
		return map[string]interface{}{"type": "local", "tag": tag}
	}
	scheme := strings.TrimSuffix(endpoint.scheme, "+local")
	server := map[string]interface{}{"type": scheme, "tag": tag, "server": endpoint.host}
	if endpoint.port != 0 {
		server["server_port"] = endpoint.port
	}
	if scheme == "https" {
		server["path"] = endpoint.url.EscapedPath()
		if server["path"] == "" || server["path"] == "/" {
			server["path"] = "/dns-query"
		}
	}
	if bootstrapTag != "" && net.ParseIP(endpoint.host) == nil {
		server["domain_resolver"] = bootstrapTag
	}
	return server
}

func filterMihomoDNS(list []string, bootstrap bool) []string {
	out := make([]string, 0, len(list))
	for _, item := range list {
		endpoint, ok := parseBridgeDNSEndpoint(item)
		if !ok || (bootstrap && endpoint.scheme != "system" && net.ParseIP(endpoint.host) == nil) {
			continue
		}
		switch endpoint.scheme {
		case "https+local", "tcp+local":
			out = append(out, strings.Replace(item, "+local://", "://", 1))
		case "system":
			out = append(out, "system://")
		case "udp":
			out = append(out, item)
		default:
			out = append(out, item)
		}
	}
	return out
}

// HasUsableDNS checks that at least one bridge kernel can use the configured DNS.
func HasUsableDNS(raw string) bool {
	cfg := parseClashBridgeDNS(raw)
	if cfg.disabled() {
		return false
	}
	for _, list := range [][]string{cfg.Nameserver, cfg.ProxyServerNameserver, cfg.Fallback, cfg.DefaultNameserver} {
		for _, value := range list {
			if _, ok := parseBridgeDNSEndpoint(value); ok {
				return true
			}
		}
	}
	return false
}

type bridgeDNSEndpoint struct {
	scheme string
	host   string
	port   int
	url    *url.URL
}

func parseBridgeDNSEndpoint(raw string) (bridgeDNSEndpoint, bool) {
	address, _, _ := strings.Cut(strings.TrimSpace(raw), "#")
	if strings.EqualFold(address, "localhost") || strings.EqualFold(address, "system") || strings.EqualFold(address, "system://") || strings.EqualFold(address, "dhcp://system") {
		return bridgeDNSEndpoint{scheme: "system"}, true
	}
	if address == "" || strings.ContainsFunc(address, unicode.IsSpace) {
		return bridgeDNSEndpoint{}, false
	}
	if ip := net.ParseIP(strings.Trim(address, "[]")); ip != nil {
		return bridgeDNSEndpoint{scheme: "udp", host: ip.String()}, true
	}
	if !strings.Contains(address, "://") {
		address = "udp://" + address
	}
	parsed, err := url.Parse(address)
	if err != nil || parsed.User != nil {
		return bridgeDNSEndpoint{}, false
	}
	scheme := strings.ToLower(parsed.Scheme)
	switch scheme {
	case "udp", "tcp", "tcp+local", "tls", "quic":
		if parsed.Path != "" || parsed.RawQuery != "" {
			return bridgeDNSEndpoint{}, false
		}
	case "https", "https+local":
	default:
		return bridgeDNSEndpoint{}, false
	}
	host := parsed.Hostname()
	if !validBridgeDNSHost(host) {
		return bridgeDNSEndpoint{}, false
	}
	port := 0
	if value := parsed.Port(); value != "" {
		port, err = strconv.Atoi(value)
		if err != nil || port < 1 || port > 65535 {
			return bridgeDNSEndpoint{}, false
		}
	}
	return bridgeDNSEndpoint{scheme: scheme, host: host, port: port, url: parsed}, true
}

func validBridgeDNSHost(host string) bool {
	if net.ParseIP(host) != nil {
		return true
	}
	host = strings.TrimSuffix(host, ".")
	if !strings.Contains(host, ".") || len(host) > 253 {
		return false
	}
	for _, label := range strings.Split(host, ".") {
		if len(label) == 0 || len(label) > 63 || strings.HasPrefix(label, "-") || strings.HasSuffix(label, "-") {
			return false
		}
		for _, char := range strings.ToLower(label) {
			if !(char >= 'a' && char <= 'z' || char >= '0' && char <= '9' || char == '-') {
				return false
			}
		}
	}
	return true
}

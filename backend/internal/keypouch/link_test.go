package keypouch

import (
	"strings"
	"testing"
)

func TestLinksOnlyAcceptRecognizedActionsAndAnOpaqueTicket(t *testing.T) {
	id := strings.Repeat("ab-_", 8)
	for _, action := range []string{"pair", "create-open", "login-gpt"} {
		op, ticket, ok := ParseLink("ant-browser://keypouch/" + action + "/" + id)
		if !ok || op != action || ticket != id {
			t.Fatal(action, ticket)
		}
	}
	if op, ticket, ok := ParseLink("ant-browser://keypouch/login-gpt-in-instance/" + id); !ok || op != "login-gpt" || ticket != id {
		t.Fatal("fixed-instance login link was not mapped to the signed login action")
	}
	for _, raw := range []string{
		"ant-browser://other/pair/" + id, "ant-browser://keypouch/pair/" + id + "?site=elsewhere",
		"ant-browser://keypouch/create-open/" + id + "#more", "ant-browser://keypouch/pair/../" + id,
		"ant-browser://keypouch/login-gpt-in-instance/" + id + "?profile=other",
		"ant-browser://keypouch/run/" + id, "ant-browser://keypouch/pair/" + id[:30],
	} {
		if _, _, ok := ParseLink(raw); ok {
			t.Errorf("invalid deep link accepted: %s", raw)
		}
	}
}

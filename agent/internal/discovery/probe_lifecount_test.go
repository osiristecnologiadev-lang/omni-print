package discovery

import (
	"net"
	"strings"
	"testing"
	"time"

	"github.com/gosnmp/gosnmp"
)

// startAgentServing answers v2c "public" GETs with the given OIDs and
// NoSuchObject for everything else.
func startAgentServing(t *testing.T, values map[string]gosnmp.SnmpPDU) uint16 {
	t.Helper()
	conn, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Skip("can't listen:", err)
	}
	t.Cleanup(func() { conn.Close() })
	go func() {
		dec := &gosnmp.GoSNMP{Version: gosnmp.Version2c, Logger: gosnmp.NewLogger(nil)}
		buf := make([]byte, 65535)
		for {
			n, from, err := conn.ReadFromUDP(buf)
			if err != nil {
				return
			}
			req, err := dec.SnmpDecodePacket(buf[:n])
			if err != nil || req.Community != "public" || req.PDUType != gosnmp.GetRequest {
				continue
			}
			var out []gosnmp.SnmpPDU
			for _, v := range req.Variables {
				name := strings.TrimPrefix(v.Name, ".")
				if pdu, ok := values[name]; ok {
					pdu.Name = name
					out = append(out, pdu)
				} else {
					out = append(out, gosnmp.SnmpPDU{Name: name, Type: gosnmp.NoSuchObject})
				}
			}
			resp := &gosnmp.SnmpPacket{Version: gosnmp.Version2c, Community: "public", PDUType: gosnmp.GetResponse, RequestID: req.RequestID, Variables: out}
			if b, err := resp.MarshalMsg(); err == nil {
				_, _ = conn.WriteToUDP(b, from)
			}
		}
	}()
	return uint16(conn.LocalAddr().(*net.UDPAddr).Port)
}

// Real case 2026-12-29: HP Color LaserJet Pro 4203 serves sysName and the
// page counter but no prtGeneralPrinterName.
func TestProbeHostAcceptsPrinterWithoutPrinterName(t *testing.T) {
	port := startAgentServing(t, map[string]gosnmp.SnmpPDU{
		oidProbeSysName:   {Type: gosnmp.OctetString, Value: []byte("HPIC1FBC0")},
		oidProbeLifeCount: {Type: gosnmp.Counter32, Value: uint(213)},
	})
	d, ok, err := probeHost("127.0.0.1", port, "public", false, 200*time.Millisecond)
	if err != nil || !ok || d.Name != "HPIC1FBC0" {
		t.Fatalf("got %+v ok=%v err=%v", d, ok, err)
	}
}

func TestProbeHostStillRejectsNonPrinters(t *testing.T) {
	port := startAgentServing(t, map[string]gosnmp.SnmpPDU{
		oidProbeSysName: {Type: gosnmp.OctetString, Value: []byte("switch-01")},
	})
	if d, ok, err := probeHost("127.0.0.1", port, "public", false, 200*time.Millisecond); err != nil || ok {
		t.Fatalf("a switch must not be a printer: %+v ok=%v err=%v", d, ok, err)
	}
}

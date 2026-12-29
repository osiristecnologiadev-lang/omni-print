// Package discovery finds printers on the network the agent's host is
// already connected to, so an admin doesn't have to type every IP by hand.
//
// This is deliberately different from "scan whatever network we find
// ourselves on, whenever": by default it only sweeps the subnet(s) actually
// configured on the host machine's own network interfaces (skipping obvious
// virtual/loopback/link-local adapters), it can be pointed at explicit
// ranges instead, it runs on a slow interval (not continuously), and every
// probe is a normal read-only SNMP GET - the same traffic pattern any
// network management tool produces. See agent/README.md for the reasoning.
//
// A single sweep can miss a real printer (SNMP over UDP, no delivery
// guarantee, confirmed against real hardware under concurrent load) - this
// is expected and self-heals on the next scheduled sweep, not a bug to chase
// away entirely. Don't treat one sweep's results as a complete inventory.
package discovery

import (
	"context"
	"log"
	"net"
	"strings"
	"sync"
	"time"

	"github.com/gosnmp/gosnmp"

	"github.com/omniprint/agent/internal/config"
)

// These mirror collector's OIDs; duplicated here so this package doesn't
// depend on collector's internals for two constants.
const (
	oidProbeSysName     = "1.3.6.1.2.1.1.5.0"
	oidProbePrinterName = "1.3.6.1.2.1.43.5.1.1.16.1" // only printers implement Printer-MIB
	oidProbeLifeCount   = "1.3.6.1.2.1.43.10.2.1.4.1.1" // prtMarkerLifeCount - for printers without the name above
)

// autoDetectMaxPrefix caps how large a subnet we'll sweep automatically from
// a detected interface (a /20 or smaller network, i.e. <=4096 addresses).
// Explicit config.Discovery.Ranges aren't capped - the admin asked for it.
const autoDetectMaxPrefix = 20

// See Run's concurrency bump for why.
const (
	largeSweepTargets     = 2048
	largeSweepConcurrency = 32
)

// Deliberately NOT "virtual"/"vethernet"/"hyper-v"/"vmware"/"virtualbox" -
// those used to be here, but a real install on a virtualized print server
// (Hyper-V/VMware guest - common for exactly this kind of dedicated print
// server) surfaced the bug: the guest's own primary, only, real network
// adapter is what Windows names things like "vEthernet (...)" or shows a
// hypervisor vendor in its description, so this filter was silently
// discarding the ONE interface that actually reaches the printers - zero
// subnets left to scan, zero printers ever found, with no error anywhere
// to point at (confirmed live: the same server monitored fine with a
// competitor's agent, ruling out a real network/VLAN separation issue).
// A name string alone can't reliably tell "this is an isolated
// hypervisor-internal NAT switch" apart from "this is a VM guest's real,
// only path to the LAN" - so only patterns that are NEVER a real LAN path
// to physical hardware stay here: container/WSL NAT networks and VPN/mesh
// tunnel interfaces. Worst case for keeping something that isn't a printer
// network is a few wasted probe seconds, bounded by autoDetectMaxPrefix
// and the usual timeout/concurrency settings - not a real cost.
var virtualNamePatterns = []string{
	"docker", "wsl", "loopback", "tap", "tunnel", "vpn", "zerotier", "tailscale",
}

type Options struct {
	Ranges []string // CIDRs to scan; empty = auto-detect the host's own subnet(s)
	// ExtraRanges are swept IN ADDITION to Ranges/the auto-detected
	// subnets, never instead of them - they come from the tenant panel
	// ("Redes adicionais" on the customer page), for printers on other
	// routed subnets/VLANs the agent can't find on its own. CIDRs or bare
	// IPv4 addresses.
	ExtraRanges []string
	// KnownHosts are the printers the agent already polls - hints, like a
	// print server's ports, for which neighbouring /24s to sweep (see
	// neighborNets). NoAutoNeighbors turns that off (config.yaml).
	KnownHosts      []string
	NoAutoNeighbors bool
	// NoAutoNetworks turns off sweeping the networks Active Directory and
	// the routing table name (see autoNetworks) - config.yaml.
	NoAutoNetworks bool
	Community      string
	Port           uint16
	Concurrency    int
	ProbeTimeout   time.Duration
	Delay          time.Duration // pause between each worker's requests
}

// Run sweeps the configured (or auto-detected) ranges and returns every host
// that answers SNMP with a Printer-MIB, i.e. an actual printer - not just
// any device that happens to speak SNMP (switches, UPSes, etc. don't
// implement prtGeneralTable, so they're excluded).
//
// Every source below is additive - each one exists because a real customer
// had printers the others couldn't see:
//   - the host's own subnet(s) (or config.yaml's explicit ranges);
//   - ranges configured in the tenant panel (Options.ExtraRanges);
//   - on a Windows print server, every network printer port it has
//     configured, whatever subnet it's on - see printports.go;
//   - printers published in Active Directory, plus the ports of the print
//     servers hosting them - see directory.go;
//   - the other networks Active Directory's subnet list and this host's
//     routing table name - see autonets.go;
//   - the /24s next to every printer the sources above (or earlier sweeps)
//     point at - see neighbors.go.
func Run(ctx context.Context, opts Options) []config.Device {
	nets := parseRanges(opts.Ranges)
	if len(nets) == 0 {
		nets = localSubnets()
	}

	var targets []target
	for _, n := range nets {
		hosts := hostsIn(n)
		log.Printf("discovery: scanning %s (%d hosts)", n.String(), len(hosts))
		for _, ip := range hosts {
			targets = append(targets, target{IP: ip, Community: opts.Community})
		}
	}
	for _, n := range parseRanges(opts.ExtraRanges) {
		hosts := hostsIn(n)
		log.Printf("discovery: scanning %s (%d hosts, configured in the panel)", n.String(), len(hosts))
		extra := make([]target, 0, len(hosts))
		for _, ip := range hosts {
			extra = append(extra, target{IP: ip, Community: opts.Community})
		}
		targets = mergeTargets(targets, extra)
	}
	scanned := append(append([]*net.IPNet{}, nets...), parseRanges(opts.ExtraRanges)...)
	others := parseRanges(opts.ExtraRanges) // for the tcp/9100 check's scope - see jetdirectScope
	var neighbours []*net.IPNet
	if !opts.NoAutoNetworks {
		for _, a := range autoNetworks(ctx, scanned) {
			hosts := hostsIn(a.Net)
			log.Printf("discovery: scanning %s (%d hosts, found in the %s)", a.Net.String(), len(hosts), a.Source)
			auto := make([]target, 0, len(hosts))
			for _, ip := range hosts {
				auto = append(auto, target{IP: ip, Community: opts.Community})
			}
			targets = mergeTargets(targets, auto)
			scanned = append(scanned, a.Net)
			others = append(others, a.Net)
		}
	}
	targets = mergeTargets(targets, printServerTargets(ctx, opts.Community))
	targets = mergeTargets(targets, directoryTargets(ctx, opts.Community))

	if !opts.NoAutoNeighbors {
		var hints []net.IP
		for _, t := range targets {
			if t.Label != "" { // a print server port / AD queue, not a sweep address
				hints = append(hints, t.IP)
			}
		}
		for _, h := range opts.KnownHosts {
			if ip := net.ParseIP(h); ip != nil {
				hints = append(hints, ip)
			}
		}
		for _, n := range neighborNets(hints, scanned, maxAutoNeighborNets) {
			neighbours = append(neighbours, n)
			hosts := hostsIn(n)
			log.Printf("discovery: scanning %s (%d hosts, next to known printers)", n.String(), len(hosts))
			near := make([]target, 0, len(hosts))
			for _, ip := range hosts {
				near = append(near, target{IP: ip, Community: opts.Community})
			}
			targets = mergeTargets(targets, near)
		}
	}

	// The default 8 workers sweep ~5 hosts/s (most addresses on a big range
	// never answer, and each silent one costs a full timeout + retry) - fine
	// for a /24, but a /16 configured in the panel would take ~4 hours. Still
	// one lightweight read-only GET per host, just more of them in flight.
	if len(targets) > largeSweepTargets && opts.Concurrency < largeSweepConcurrency {
		log.Printf("discovery: %d addresses to probe - raising concurrency from %d to %d", len(targets), opts.Concurrency, largeSweepConcurrency)
		opts.Concurrency = largeSweepConcurrency
	}

	if len(targets) == 0 {
		log.Printf("discovery: nothing to scan (no subnets configured or auto-detected, no print-server ports)")
		return nil
	}

	found, counts, silent, timedOut := probeAll(ctx, targets, opts)
	// Always logged, even when found is empty - a scan that silently
	// produces nothing is exactly the ambiguous case that cost real
	// diagnosis time on a real customer (Amecor, 2026-09): the log alone
	// couldn't say whether that meant "no printers on this network" or
	// "something is dropping/blocking every SNMP reply" (traced there to
	// AV/EDR interference, confirmed via an A/B test with the antivirus
	// toggled off, since the log had nothing decisive on its own). A high
	// timeout count relative to hosts probed is the signature of the
	// latter; a high notPrinter count with few timeouts means the network
	// path is fine and there just aren't printers here.
	log.Printf("discovery: scan complete - %d printer(s) found, %d host(s) answered SNMP but aren't printers, %d timed out (no reply), %d errored",
		len(found), counts.notPrinter, counts.timeout, counts.errored)

	if len(silent) > 0 {
		found = append(found, aliveWithoutSNMP(ctx, silent, opts.ProbeTimeout)...)
	}

	known := map[string]bool{}
	for _, d := range found {
		known[d.Host] = true
	}
	for _, t := range silent {
		known[t.IP.String()] = true // named targets were already checked above
	}
	for _, h := range opts.KnownHosts {
		known[h] = true
	}
	candidates := jetdirectCandidates(timedOut, jetdirectScope(nets, neighbours, others), known)
	found = append(found, jetdirectPrinters(ctx, candidates, opts.Community)...)
	return found
}

// SmallRanges keeps the entries of ranges (CIDRs or bare IPs, as typed in
// the panel) that are small enough for RunTargeted: up to jetdirectSmallNet
// hosts each - single printers and /24s, never the /16s.
func SmallRanges(ranges []string) []string {
	var out []string
	for _, r := range ranges {
		nets := parseRanges([]string{r})
		if len(nets) != 1 {
			continue
		}
		ones, bits := nets[0].Mask.Size()
		if bits-ones <= 10 && 1<<uint(bits-ones) <= jetdirectSmallNet {
			out = append(out, r)
		}
	}
	return out
}

// RunTargeted probes ONLY the given ranges - no own subnet, print servers,
// Active Directory or neighbours - including the tcp/9100 check for the
// ones that don't answer SNMP. It is the quick first phase of a sweep: a
// printer typed into the panel by IP used to wait behind the full sweep,
// which only reports at the very end (DAC, 2026-12-01: two IPs queued
// behind 262k addresses = ~4h for an answer that takes seconds).
func RunTargeted(ctx context.Context, ranges []string, opts Options) []config.Device {
	nets := parseRanges(ranges)
	var targets []target
	for _, n := range nets {
		hosts := hostsIn(n)
		log.Printf("discovery: quick check of %s (%d hosts, configured in the panel)", n.String(), len(hosts))
		extra := make([]target, 0, len(hosts))
		for _, ip := range hosts {
			extra = append(extra, target{IP: ip, Community: opts.Community})
		}
		targets = mergeTargets(targets, extra)
	}
	if len(targets) == 0 {
		return nil
	}
	found, counts, _, timedOut := probeAll(ctx, targets, opts)
	log.Printf("discovery: quick check complete - %d printer(s) answered SNMP, %d host(s) answered SNMP but aren't printers, %d timed out (no reply), %d errored",
		len(found), counts.notPrinter, counts.timeout, counts.errored)
	known := map[string]bool{}
	for _, d := range found {
		known[d.Host] = true
	}
	candidates := jetdirectCandidates(timedOut, nets, known)
	return append(found, jetdirectPrinters(ctx, candidates, opts.Community)...)
}

func parseRanges(ranges []string) []*net.IPNet {
	var nets []*net.IPNet
	for _, r := range ranges {
		r = strings.TrimSpace(r)
		if !strings.Contains(r, "/") {
			r += "/32" // a single address, e.g. one printer typed in the panel
		}
		_, ipnet, err := net.ParseCIDR(r)
		if err != nil {
			log.Printf("discovery: ignoring invalid range %q: %v", r, err)
			continue
		}
		nets = append(nets, ipnet)
	}
	return nets
}

// isVirtualInterfaceName reports whether an interface's name matches one of
// virtualNamePatterns - a substring match, case-insensitive, since
// real-world interface names vary by driver/OS ("docker0", "Docker Desktop
// Backend", "vpn0", etc). See virtualNamePatterns' own comment for why this
// list is deliberately short.
func isVirtualInterfaceName(name string) bool {
	lname := strings.ToLower(name)
	for _, pat := range virtualNamePatterns {
		if strings.Contains(lname, pat) {
			return true
		}
	}
	return false
}

// localSubnets enumerates the host's own network interfaces and returns the
// IPv4 subnets worth sweeping - skipping loopback, link-local, down
// interfaces, obviously-virtual adapters, and ranges too large to sweep
// safely without an explicit admin opt-in via Options.Ranges.
func localSubnets() []*net.IPNet {
	ifaces, err := net.Interfaces()
	if err != nil {
		log.Printf("discovery: failed to list network interfaces: %v", err)
		return nil
	}

	var nets []*net.IPNet
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		if isVirtualInterfaceName(iface.Name) {
			log.Printf("discovery: skipping interface %q (looks virtual)", iface.Name)
			continue
		}

		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			ipnet, ok := addr.(*net.IPNet)
			if !ok {
				continue
			}
			ip4 := ipnet.IP.To4()
			if ip4 == nil || ip4.IsLoopback() || ip4.IsLinkLocalUnicast() {
				continue
			}
			mask := ipnet.Mask
			if len(mask) == 16 {
				mask = mask[12:]
			}
			ones, _ := mask.Size()
			if ones < autoDetectMaxPrefix {
				log.Printf("discovery: skipping %s/%d on %q - too large to auto-scan; set discovery.ranges explicitly if you need it", ip4, ones, iface.Name)
				continue
			}
			n := &net.IPNet{IP: ip4, Mask: mask}
			nets = append(nets, n)
			log.Printf("discovery: will scan %s (interface %q)", n.String(), iface.Name)
		}
	}
	return nets
}

// hostsIn lists every usable host address in ipnet (network and broadcast
// addresses excluded), capped at 65536 as a hard safety limit.
func hostsIn(ipnet *net.IPNet) []net.IP {
	base := ipnet.IP.Mask(ipnet.Mask).To4()
	if base == nil {
		return nil
	}
	ones, bits := ipnet.Mask.Size()
	total := 1 << uint(bits-ones)
	if total > 65536 {
		log.Printf("discovery: %s has %d addresses, capping scan to the first 65536", ipnet.String(), total)
		total = 65536
	}

	ips := make([]net.IP, 0, total)
	cur := append(net.IP{}, base...)
	for i := 0; i < total; i++ {
		ips = append(ips, append(net.IP{}, cur...))
		incIP(cur)
	}
	if len(ips) > 2 {
		ips = ips[1 : len(ips)-1] // drop network + broadcast addresses
	}
	return ips
}

func incIP(ip net.IP) {
	for i := len(ip) - 1; i >= 0; i-- {
		ip[i]++
		if ip[i] != 0 {
			return
		}
	}
}

// scanCounts tallies non-printer probe outcomes across a sweep, for the
// scan-completion summary Run logs - see its own comment for why this
// exists.
type scanCounts struct {
	notPrinter int // answered SNMP, but isn't a printer (switch, UPS, etc.)
	timeout    int // no reply at all - the ambiguous "blocked or just not there" case
	errored    int // any other failure (e.g. a local socket error)
}

// probeAll fans out probes across a bounded worker pool so a full sweep
// doesn't take forever, while staying far short of "every host at once" -
// each worker also pauses between requests.
// silent returns the named targets (target.Label set) that never answered
// - see aliveWithoutSNMP; timedOut the plain sweep addresses that didn't -
// see jetdirectPrinters.
func probeAll(ctx context.Context, targets []target, opts Options) (found []config.Device, counts scanCounts, silent []target, timedOut []net.IP) {
	concurrency := opts.Concurrency
	if concurrency <= 0 {
		concurrency = 8
	}
	port := opts.Port
	if port == 0 {
		port = 161
	}

	type outcome struct {
		target    target
		device    config.Device
		isPrinter bool
		err       error
	}

	jobs := make(chan target)
	results := make(chan outcome)
	var wg sync.WaitGroup

	for w := 0; w < concurrency; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for t := range jobs {
				d, isPrinter, err := probeHost(t.IP.String(), port, t.Community, false, opts.ProbeTimeout)
				select {
				case results <- outcome{t, d, isPrinter, err}:
				case <-ctx.Done():
					return
				}
				if opts.Delay > 0 {
					time.Sleep(opts.Delay)
				}
			}
		}()
	}

	go func() {
		defer close(jobs)
		for _, t := range targets {
			select {
			case jobs <- t:
			case <-ctx.Done():
				return
			}
		}
	}()

	go func() {
		wg.Wait()
		close(results)
	}()

	for o := range results {
		switch {
		case o.err == nil && o.isPrinter:
			found = append(found, o.device)
		case o.err == nil:
			counts.notPrinter++
		case strings.Contains(o.err.Error(), "timeout"):
			counts.timeout++
			if o.target.Label != "" {
				silent = append(silent, o.target)
			} else {
				timedOut = append(timedOut, o.target.IP)
			}
		default:
			counts.errored++
			if o.target.Label != "" {
				silent = append(silent, o.target)
			}
		}
	}
	return found, counts, silent, timedOut
}

// probeHost sends one lightweight SNMP GET and reports whether the host
// implements the Printer-MIB (i.e. is an actual printer, not just any
// SNMP-speaking device on the network). err is nil whenever the host
// answered at all, printer or not - only a missing/failed reply sets it.
func probeHost(host string, port uint16, community string, v1 bool, timeout time.Duration) (config.Device, bool, error) {
	version := gosnmp.Version2c
	if v1 {
		version = gosnmp.Version1
	}
	g := &gosnmp.GoSNMP{
		Target:    host,
		Port:      port,
		Community: community,
		Version:   version,
		Timeout:   timeout,
		// SNMP rides on UDP - a single lost packet during a concurrent sweep
		// shouldn't read as "not a printer". One retry was confirmed
		// necessary against real hardware: a printer that answered instantly
		// to a direct probe was missed by a Retries:0 sweep under load.
		Retries: 1,
	}
	if err := g.Connect(); err != nil {
		return config.Device{}, false, err
	}
	defer g.Conn.Close()

	result, err := g.Get([]string{oidProbePrinterName, oidProbeSysName})
	if err != nil {
		return config.Device{}, false, err
	}

	isPrinter := false
	name := ""
	for _, v := range result.Variables {
		switch v.Name {
		case "." + oidProbePrinterName:
			if v.Type != gosnmp.NoSuchObject && v.Type != gosnmp.NoSuchInstance {
				isPrinter = true
				if b, ok := v.Value.([]byte); ok && len(strings.TrimSpace(string(b))) > 0 {
					name = strings.TrimSpace(string(b))
				}
			}
		case "." + oidProbeSysName:
			if name == "" {
				if b, ok := v.Value.([]byte); ok {
					name = strings.TrimSpace(string(b))
				}
			}
		}
	}
	if !isPrinter {
		// Some printers leave prtGeneralPrinterName out of their Printer-MIB
		// but do serve the page counter - found for real 2026-12-29: an HP
		// Color LaserJet Pro 4203 (fw 6.28) at the Cartório answered "public"
		// with sysName only, so every sweep counted it as "not a printer",
		// although the collector had read its counter fine when it was
		// polled by address. Asked separately (not in the Get above) so an
		// SNMPv1 agent's noSuchName for one OID can't fail both.
		if r2, err2 := g.Get([]string{oidProbeLifeCount}); err2 == nil {
			for _, v := range r2.Variables {
				if v.Type != gosnmp.NoSuchObject && v.Type != gosnmp.NoSuchInstance && v.Type != gosnmp.Null {
					isPrinter = true
				}
			}
		}
	}
	if !isPrinter {
		return config.Device{}, false, nil
	}
	if name == "" {
		name = host
	}
	return config.Device{Name: name, Host: host, Community: community, Port: port, SNMPv1: v1}, true, nil
}

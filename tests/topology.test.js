'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const carbonSrc = fs.readFileSync('htdocs/luci-static/carbon/carbon.js', 'utf8');
const topoPath = 'htdocs/luci-static/carbon/topology.js';

function loadAll({ lang = 'en', catalogue = null } = {}) {
	const topoSrc = fs.readFileSync(topoPath, 'utf8');
	const element = () => ({
		setAttribute() {}, getAttribute: () => null, removeAttribute() {},
		classList: { toggle() {}, contains: () => false, add() {}, remove() {} },
		addEventListener() {}, appendChild() {}, removeChild() {}, insertBefore() {},
		style: { setProperty() {} }, childNodes: [], dataset: {}
	});
	const window = {
		localStorage: { getItem: () => null, setItem() {} },
		matchMedia: () => ({ matches: false, addEventListener() {} }),
		addEventListener() {},
		atob: (b64) => Buffer.from(b64, 'base64').toString('latin1'),
		Carbon: catalogue ? { I18N: catalogue } : undefined
	};
	const document = {
		currentScript: { src: '/luci-static/carbon/carbon.js?v=1.2.0' },
		documentElement: { getAttribute: (n) => (n === 'lang' ? lang : null), setAttribute() {}, classList: { toggle() {}, contains: () => false } },
		querySelector: () => null, getElementById: () => null,
		createElement: element, createElementNS: element, createTextNode: (t) => ({ nodeType: 3, data: t }),
		addEventListener() {}
	};
	const ctx = { window, document, navigator: { language: lang }, Intl, Map, Set, WeakSet, setTimeout, clearTimeout, console };
	vm.runInNewContext(carbonSrc, ctx);
	vm.runInNewContext(topoSrc, ctx);
	return window.Carbon;
}

const plain = (x) => JSON.parse(JSON.stringify(x));

test('topologyModel resolves multi-WAN, dual-stack merge, softwire, full-tunnel VPN, NAT and AP mode', () => {
	const C = loadAll();
	const M = C.topologyModel;

	const devs = {
		wan: { devtype: 'dsa', up: true, carrier: true, speed: '2500F', statistics: { rx_bytes: 1000, tx_bytes: 500 } },
		'pppoe-wan': { devtype: 'ppp', up: true, carrier: true, statistics: { rx_bytes: 900, tx_bytes: 400 } },
		eth2: { devtype: 'ethernet', up: true, carrier: true, speed: '1000F', 'link-supported': ['1000baseT-F'] },
		wg0: { devtype: 'wireguard', up: true },
		'br-lan': { type: 'bridge', up: true, 'bridge-members': ['lan1', 'lan2', 'phy0-ap0'] },
		lan1: { devtype: 'dsa', up: true, carrier: true, speed: '2500F', macaddr: '00:11:22:33:44:01' },
		lan2: { devtype: 'dsa', up: true, carrier: true, speed: '1000F', macaddr: '00:11:22:33:44:02' }
	};
	const ifs = [
		{ interface: 'loopback', up: true, proto: 'static', device: 'lo', l3_device: 'lo', route: [] },
		{ interface: 'lan', up: true, proto: 'static', device: 'br-lan', l3_device: 'br-lan', 'ipv4-address': [{ address: '192.168.1.1', mask: 24 }], route: [] },
		{ interface: 'wan', up: true, proto: 'pppoe', device: 'wan', l3_device: 'pppoe-wan', metric: 10, 'ipv4-address': [{ address: '100.64.23.18', mask: 32 }], 'dns-server': ['1.1.1.1'], route: [{ target: '0.0.0.0', mask: 0, nexthop: '100.64.0.1' }] },
		{ interface: 'wan6', up: true, proto: 'dhcpv6', device: 'pppoe-wan', l3_device: 'pppoe-wan', 'ipv6-address': [{ address: '240e:3a1::1', mask: 64 }], route: [{ target: '::', mask: 0 }] },
		{ interface: 'wan2', up: true, proto: 'dhcp', device: 'eth2', l3_device: 'eth2', metric: 20, 'ipv4-address': [{ address: '192.168.50.2', mask: 24 }], route: [{ target: '0.0.0.0', mask: 0, nexthop: '192.168.50.1' }] },
		{ interface: 'wg_global', up: true, proto: 'wireguard', device: 'wg0', l3_device: 'wg0', metric: 5, route: [{ target: '0.0.0.0', mask: 0 }] }
	];

	const model = plain(M.build({
		board: { hostname: 'OpenWrt', model: 'Redmi AX6000' },
		info: { uptime: 3600 },
		ifs, devs,
		routes: [{ family: 4, dev: 'wg0', metric: 5 }],
		devRates: new Map([['wan', { rx: 1048576, tx: 262144 }], ['eth2', { rx: 50000, tx: 10000 }], ['wg0', { rx: 900000, tx: 200000 }]])
	}));

	assert.equal(model.mode, 'router');
	assert.equal(model.router.online, true);
	assert.equal(model.router.ip, '192.168.1.1');
	assert.equal(model.uplinks.length, 2, 'wan+wan6 merge into 1; wan2 is secondary; wg_global rides on main');
	assert.equal(model.overflowUplinks, 0);
	assert.equal(model.uplinks[0].iface, 'wan');
	assert.deepEqual(model.uplinks[0].ifaces, ['wan', 'wan6'], 'dual-stack merge records both interfaces');
	assert.deepEqual(model.uplinks[0].ipv6, ['240e:3a1::1/64'], 'dual-stack merge absorbs IPv6 addresses');
	assert.equal(model.uplinks[0].nat, 'shared', '100.64/10 detected as CGNAT');
	assert.equal(model.uplinks[0].statsDev, 'wan', 'PPPoE uses underlying physical port stats');
	assert.deepEqual(model.uplinks[0].rate, { down: 1048576, up: 262144 });
	assert.equal(model.uplinks[0].tunnel.iface, 'wg_global');
	assert.deepEqual(model.uplinks[0].tunnel.rate, { down: 900000, up: 200000 });
	assert.equal(model.uplinks[0].speed.mbps, 2500);
	assert.equal(model.uplinks[1].iface, 'wan2');
	assert.equal(model.uplinks[1].nat, 'private', '192.168/16 detected as double NAT');
	assert.deepEqual(model.uplinks[1].rate, { down: 50000, up: 10000 });
});

test('topologyModel detects AP / side-router mode and resolves upstream bridge port via gateway FDB', () => {
	const C = loadAll();
	const M = C.topologyModel;

	const devs = {
		'br-lan': { type: 'bridge', up: true, 'bridge-members': ['lan1', 'lan2', 'phy0-ap0'], macaddr: 'aa:00:00:00:00:10' },
		lan1: { devtype: 'dsa', up: true, carrier: true, speed: '2500F' },
		lan2: { devtype: 'dsa', up: true, carrier: true, speed: '1000F' }
	};
	const ifs = [
		{ interface: 'loopback', up: true, proto: 'static', device: 'lo', l3_device: 'lo', route: [] },
		{
			interface: 'lan', up: true, proto: 'static', device: 'br-lan', l3_device: 'br-lan',
			'ipv4-address': [{ address: '192.168.1.2', mask: 24 }],
			route: [{ target: '0.0.0.0', mask: 0, nexthop: '192.168.1.1' }]
		}
	];
	const fdb = [
		{ mac: 'aa:bb:cc:dd:ee:01', port: 'lan1', bridge: 'br-lan', seen: 2 },
		{ mac: 'aa:bb:cc:dd:ee:02', port: 'lan2', bridge: 'br-lan', seen: 4 }
	];
	const devices = [
		{ macaddr: 'aa:bb:cc:dd:ee:01', hostname: 'Gateway', ipaddr: '192.168.1.1', wifi: null, gateway: true, port: 'lan1' },
		{ macaddr: 'aa:bb:cc:dd:ee:02', hostname: 'Workstation', ipaddr: '192.168.1.50', wifi: null, gateway: false, port: 'lan2' }
	];

	const model = plain(M.build({
		board: { hostname: 'AP-LivingRoom', board_name: 'xiaomi,ax3600', model: 'Qualcomm Technologies, Inc. IPQ8074/AP-HK01-C1' },
		info: { uptime: 7200 },
		ifs, devs, devices, fdb, crowded: false
	}));

	assert.equal(model.mode, 'ap');
	assert.equal(model.router.online, true);
	assert.equal(model.router.ip, '192.168.1.2');
	assert.equal(model.router.model, 'Xiaomi AX3600', 'generic Qualcomm reference model falls back to board_name');
	assert.equal(model.uplinks.length, 1);
	assert.equal(model.uplinks[0].iface, 'lan');
	assert.equal(model.uplinks[0].port, 'lan1', 'upstream bridge member identified via gateway MAC in FDB');
	assert.equal(model.uplinks[0].speed.mbps, 2500);
	assert.equal(model.uplinks[0].nat, null, 'non-WAN AP uplink is not flagged as double NAT');
	assert.equal(model.wired.mode, 'ports');
	assert.deepEqual(model.wired.ports.map((p) => p.port), ['lan2'], 'upstream port lan1 excluded from wired client ports');

	// Uppercase gwMac in AP mode resolves upstream port lan2 and keeps LAN client on lan1
	const apFdb = [
		{ mac: 'aa:bb:cc:dd:ee:01', port: 'lan2', bridge: 'br-lan', seen: 2 },
		{ mac: 'aa:bb:cc:dd:ee:99', port: 'lan2', bridge: 'br-lan', seen: 3 },
		{ mac: 'aa:bb:cc:dd:ee:02', port: 'lan1', bridge: 'br-lan', seen: 4 }
	];
	const apResolved = plain(M.resolveFdbPorts({
		fdb: apFdb, devs, ifs, wireless: {}, switches: null,
		gwMac: 'AA:BB:CC:DD:EE:01'
	}));
	assert.deepEqual(apResolved, [{ mac: 'aa:bb:cc:dd:ee:02', port: 'lan1' }], 'uppercase gwMac excludes upstream lan2 and preserves lan1 client');

	// Multi-port AP bridge without known gwMac does not misclassify lan1 as uplink
	const unknownGwDevices = [
		{ macaddr: 'aa:bb:cc:dd:ee:11', hostname: 'PC1', ipaddr: '192.168.1.51', wifi: null, gateway: false, port: 'lan1' },
		{ macaddr: 'aa:bb:cc:dd:ee:12', hostname: 'PC2', ipaddr: '192.168.1.52', wifi: null, gateway: false, port: 'lan2' }
	];
	const unknownGwFdb = [
		{ mac: 'aa:bb:cc:dd:ee:11', port: 'lan1', bridge: 'br-lan', seen: 2 },
		{ mac: 'aa:bb:cc:dd:ee:12', port: 'lan2', bridge: 'br-lan', seen: 3 }
	];
	const noGwModel = plain(M.build({
		board: { hostname: 'AP-NoGW' }, info: { uptime: 100 },
		ifs, devs, devices: unknownGwDevices, fdb: unknownGwFdb, crowded: false
	}));
	assert.equal(noGwModel.mode, 'ap');
	assert.equal(noGwModel.uplinks[0].port, null);
	assert.equal(noGwModel.uplinks[0].dev, 'br-lan', 'ambiguous multi-port bridge keeps bridge dev instead of hijacking lan1');
	assert.equal(noGwModel.uplinks[0].statsDev, 'br-lan', 'ambiguous multi-port bridge keeps bridge statsDev');
	assert.equal(noGwModel.uplinks[0].speed, null, 'ambiguous multi-port bridge does not report arbitrary lan1 speed');
	assert.equal(noGwModel.wired.mode, 'ports');
	assert.deepEqual(noGwModel.wired.ports.map((p) => p.port), ['lan1', 'lan2'], 'lan1 client preserved when uplink port is ambiguous');
	assert.deepEqual(noGwModel.wired.activePorts.map((p) => p.port), ['lan1', 'lan2'], 'lan1 preserved in activePorts');

	// Multi-port AP bridge with crowded: true ignores crowded FDB for uplink port resolution and keeps all activePorts
	const crowdedApModel = plain(M.build({
		board: { hostname: 'AP-Crowded' }, info: { uptime: 100 },
		ifs, devs, devices, fdb, crowded: true
	}));
	assert.equal(crowdedApModel.mode, 'ap');
	assert.equal(crowdedApModel.uplinks[0].port, null, 'crowded FDB is not trusted for gateway port resolution');
	assert.equal(crowdedApModel.uplinks[0].dev, 'br-lan', 'crowded multi-port AP bridge keeps bridge dev');
	assert.equal(crowdedApModel.uplinks[0].statsDev, 'br-lan', 'crowded multi-port AP bridge keeps bridge statsDev');
	assert.equal(crowdedApModel.wired.mode, 'aggregate');
	assert.deepEqual(crowdedApModel.wired.activePorts.map((p) => p.port), ['lan1', 'lan2'], 'all active LAN ports preserved when FDB is crowded');
});

test('topologyModel promotes softwire (dslite / map / 464xlat) to underlying IPv6 carrier without leaking into networks', () => {
	const C = loadAll();
	const M = C.topologyModel;

	for (const proto of ['dslite', 'map', '464xlat']) {
		const devs = {
			wan: { devtype: 'dsa', up: true, carrier: true, speed: '1000F' },
			['sw-' + proto]: { devtype: 'tunnel', up: true },
			'br-lan': { type: 'bridge', up: true, 'bridge-members': ['lan1'] }
		};
		const ifs = [
			{
				interface: 'lan', up: true, proto: 'static', device: 'br-lan', l3_device: 'br-lan',
				'ipv4-address': [{ address: '192.168.1.1', mask: 24 }], route: []
			},
			{
				interface: 'wan', up: true, proto, device: 'sw-' + proto, l3_device: 'sw-' + proto,
				metric: 15, route: [{ target: '0.0.0.0', mask: 0 }]
			},
			{
				interface: 'wan6', up: true, proto: 'dhcpv6', device: 'wan', l3_device: 'wan',
				metric: 512, 'ipv6-address': [{ address: '2001:db8:1::10', mask: 64 }],
				route: [{ target: '::', mask: 0, nexthop: 'fe80::1' }]
			}
		];

		const model = plain(M.build({ board: { hostname: 'SW' }, info: { uptime: 60 }, ifs, devs }));
		assert.equal(model.uplinks.length, 1, `${proto} collapses onto its IPv6 carrier`);
		assert.equal(model.uplinks[0].iface, 'wan6', `${proto} promotes IPv6 carrier as main uplink`);
		assert.equal(model.uplinks[0].l3dev, 'wan');
		assert.equal(model.uplinks[0].metric, 15, `${proto} carrier inherits primary IPv4 softwire metric`);
		assert.equal(model.uplinks[0].speed.mbps, 1000);
		assert.deepEqual(model.networks.map((n) => n.name), ['lan'], `${proto} softwire does not leak into pure-wired networks`);
	}
});

test('topologyModel maps DSA FDB hosts per port, excludes uplink/gateway/own MACs, and degrades cleanly on swconfig or crowded FDB', () => {
	const C = loadAll();
	const M = C.topologyModel;

	const devs = {
		wan: { devtype: 'dsa', up: true, carrier: true, speed: '1000F', macaddr: 'aa:00:00:00:00:01' },
		'br-lan': { type: 'bridge', up: true, 'bridge-members': ['lan1', 'lan2', 'lan10', 'phy1-ap0'], macaddr: 'aa:00:00:00:00:02' },
		lan1: { devtype: 'dsa', up: true, carrier: true, speed: '2500F' },
		lan2: { devtype: 'dsa', up: true, carrier: true, speed: '1000F' },
		lan10: { devtype: 'dsa', up: true, carrier: true, speed: '1000F' }
	};
	const ifs = [
		{ interface: 'wan', up: true, proto: 'dhcp', device: 'wan', l3_device: 'wan', 'ipv4-address': [{ address: '203.0.113.10', mask: 24 }], route: [{ target: '0.0.0.0', mask: 0, nexthop: '203.0.113.1' }] },
		{ interface: 'lan', up: true, proto: 'static', device: 'br-lan', l3_device: 'br-lan', 'ipv4-address': [{ address: '192.168.1.1', mask: 24 }], route: [] }
	];
	const fdb = [
		{ mac: '00:11:22:33:44:11', port: 'lan2', bridge: 'br-lan', seen: 4 },
		{ mac: '00:11:22:33:44:12', port: 'lan1', bridge: 'br-lan', seen: 12 },
		{ mac: '00:11:22:33:44:13', port: 'lan10', bridge: 'br-lan', seen: 3 },
		{ mac: 'aa:00:00:00:00:02', port: 'lan1', bridge: 'br-lan', seen: 1 }, // router own MAC
		{ mac: '00:11:22:33:44:99', port: 'phy1-ap0', bridge: 'br-lan', seen: 1 } // wireless port
	];
	const fdbPorts = plain(M.resolveFdbPorts({ fdb, devs, ifs, wireless: {}, switches: null }));
	assert.deepEqual(fdbPorts.map((x) => x.mac).sort(), ['00:11:22:33:44:11', '00:11:22:33:44:12', '00:11:22:33:44:13']);

	const devices = [
		{ macaddr: '00:11:22:33:44:11', hostname: 'PC', ipaddr: '192.168.1.11', wifi: null, gateway: false, port: 'lan2' },
		{ macaddr: '00:11:22:33:44:12', hostname: 'NAS', ipaddr: '192.168.1.12', wifi: null, gateway: false, port: 'lan1' },
		{ macaddr: '00:11:22:33:44:13', hostname: 'TV', ipaddr: '192.168.1.13', wifi: null, gateway: false, port: 'lan10' },
		{ macaddr: '00:11:22:33:44:99', hostname: 'Phone', ipaddr: '192.168.1.20', wifi: { band: '5 GHz', signal: -50 }, wifiIfname: 'phy1-ap0', gateway: false, port: null }
	];
	const model = plain(M.build({ board: { hostname: 'R' }, info: { uptime: 10 }, ifs, devs, devices, fdb, crowded: false, devRates: new Map([['lan1', { rx: 1000, tx: 5000 }]]) }));
	assert.equal(model.wired.mode, 'ports');
	assert.equal(model.wired.totalCount, 3);
	assert.deepEqual(model.wired.ports.map((p) => p.port), ['lan1', 'lan2', 'lan10'], 'natural numeric sort places lan2 before lan10');
	assert.equal(model.wired.ports[0].rate.down, 5000, 'LAN port tx is client download');
	assert.equal(model.wired.ports[0].rate.up, 1000, 'LAN port rx is client upload');

	// Crowded or missing FDB degrades cleanly to aggregate mode with active physical port badges
	const degraded = plain(M.build({ board: { hostname: 'R' }, info: { uptime: 10 }, ifs, devs, devices, fdb: [], crowded: true }));
	assert.equal(degraded.wired.mode, 'aggregate');
	assert.equal(degraded.wired.totalCount, 3);
	assert.deepEqual(degraded.wired.activePorts.map((p) => p.port), ['lan1', 'lan2', 'lan10']);

	// Pure wired router without Wi-Fi includes active non-uplink interfaces
	assert.equal(degraded.radios.length, 0);
	assert.deepEqual(degraded.networks.map((n) => n.name), ['lan']);
});

test('topologyModel.resolveFdbPorts excludes swconfig shared CPU ports, gateway MAC, and picks lowest seen age on multi-port duplicates', () => {
	const C = loadAll();
	const M = C.topologyModel;

	const devs = {
		'eth0.1': { devtype: 'vlan', up: true, carrier: true },
		'eth0.2': { devtype: 'vlan', up: true, carrier: true },
		lan1: { devtype: 'dsa', up: true, carrier: true, speed: '1000F' },
		lan2: { devtype: 'dsa', up: true, carrier: true, speed: '1000F' }
	};
	const ifs = [
		{ interface: 'wan', up: true, proto: 'dhcp', device: 'eth0.2', l3_device: 'eth0.2', route: [{ target: '0.0.0.0', mask: 0 }] },
		{ interface: 'lan', up: true, proto: 'static', device: 'br-lan', l3_device: 'br-lan', route: [] }
	];
	const switches = {
		'eth0.1': { name: 'switch0', vlan: 1, ports: [{ num: 1 }, { num: 2 }] }
	};
	const fdb = [
		{ mac: '00:aa:bb:cc:dd:01', port: 'eth0.1', bridge: 'br-lan', seen: 1 }, // swconfig shared CPU port -> excluded
		{ mac: '00:aa:bb:cc:dd:02', port: 'lan1', bridge: 'br-lan', seen: 2 },   // gateway MAC -> excluded
		{ mac: '00:aa:bb:cc:dd:03', port: 'lan1', bridge: 'br-lan', seen: 20 },  // older seen
		{ mac: '00:aa:bb:cc:dd:03', port: 'lan2', bridge: 'br-lan', seen: 3 },   // newer seen -> wins
		{ mac: '00:aa:bb:cc:dd:03', port: 'lan1', bridge: 'br-lan', seen: 9 },   // older than 3 -> ignored
		{ mac: '00:aa:bb:cc:dd:04', port: 'lan2', bridge: 'br-lan' },            // unknown seen
		{ mac: '00:aa:bb:cc:dd:04', port: 'lan1', bridge: 'br-lan', seen: 7 }    // finite seen beats unknown
	];

	const resolved = plain(M.resolveFdbPorts({
		fdb, devs, ifs, wireless: {}, switches,
		gwMac: '00:AA:BB:CC:DD:02'
	}));

	assert.deepEqual(resolved, [
		{ mac: '00:aa:bb:cc:dd:03', port: 'lan2' },
		{ mac: '00:aa:bb:cc:dd:04', port: 'lan1' }
	]);

	// build() degrades to aggregate when all FDB entries sit on a shared multi-port swconfig CPU port
	const swDevices = [
		{ macaddr: '00:aa:bb:cc:dd:01', hostname: 'ClientA', ipaddr: '192.168.1.10', wifi: null, gateway: false, port: 'eth0.1' },
		{ macaddr: '00:aa:bb:cc:dd:05', hostname: 'ClientB', ipaddr: '192.168.1.11', wifi: null, gateway: false }
	];
	const swFdb = [
		{ mac: '00:aa:bb:cc:dd:01', port: 'eth0.1', bridge: 'br-lan', seen: 1 },
		{ mac: '00:aa:bb:cc:dd:05', port: 'eth0.1', bridge: 'br-lan', seen: 2 }
	];
	const swDevs = {
		'br-lan': { type: 'bridge', up: true, 'bridge-members': ['eth0.1'] },
		'eth0.1': { devtype: 'vlan', up: true, carrier: true },
		'eth0.2': { devtype: 'vlan', up: true, carrier: true }
	};
	const swModel = plain(M.build({
		board: { hostname: 'SwconfigRouter' }, info: { uptime: 100 },
		ifs, devs: swDevs, devices: swDevices, fdb: swFdb, switches, crowded: false
	}));
	assert.equal(swModel.wired.mode, 'aggregate', 'shared swconfig CPU port degrades cleanly to aggregate mode');
	assert.equal(swModel.wired.totalCount, 2);
	assert.deepEqual(swModel.wired.ports, []);
});

test('topologyModel integrates wireless radio/SSID summary, wifiGen standards, client counts and client-oriented rates', () => {
	const C = loadAll();
	const M = C.topologyModel;

	assert.equal(M.wifiGen('EHT320', '6g'), 'Wi-Fi 7');
	assert.equal(M.wifiGen('EHT160', '5g'), 'Wi-Fi 7');
	assert.equal(M.wifiGen('HE160', '6g'), 'Wi-Fi 6E');
	assert.equal(M.wifiGen('HE80', '5g'), 'Wi-Fi 6');
	assert.equal(M.wifiGen('VHT80', '5g'), 'Wi-Fi 5');
	assert.equal(M.wifiGen('HT40', '2g'), 'Wi-Fi 4');
	assert.equal(M.wifiGen('NOHT', '2g'), null);

	const wireless = {
		radio0: {
			up: true,
			config: { band: '2g', channel: '6', htmode: 'HT40' },
			interfaces: [
				{ ifname: 'phy0-ap0', config: { mode: 'ap', ssid: 'Home-2G', encryption: 'psk2' } }
			]
		},
		radio1: {
			up: true,
			config: { band: '5g', channel: '36', htmode: 'HE160' },
			interfaces: [
				{ ifname: 'phy1-ap0', config: { mode: 'ap', ssid: 'Home-5G', encryption: 'sae-mixed' } },
				{ ifname: 'phy1-ap1', config: { mode: 'ap', ssid: 'Guest-5G', encryption: 'none' } }
			]
		},
		radio2: {
			up: true,
			config: { band: '6g', channel: '37', htmode: 'HE160' },
			interfaces: [
				{ ifname: 'phy2-ap0', config: { mode: 'ap', ssid: 'Home-6E', encryption: 'sae' } }
			]
		},
		radio3: {
			up: false,
			config: { band: '5g', channel: '149', htmode: 'EHT320', disabled: '1' },
			interfaces: [
				{ ifname: 'phy3-ap0', config: { mode: 'ap', ssid: 'Lab-7', encryption: 'sae' } }
			]
		}
	};
	const stations = [
		{ ifname: 'phy0-ap0', mac: 'aa:bb:cc:00:00:01' },
		{ ifname: 'phy1-ap0', mac: 'aa:bb:cc:00:00:02' },
		{ ifname: 'phy1-ap0', mac: 'aa:bb:cc:00:00:03' },
		{ ifname: 'phy1-ap1', mac: 'aa:bb:cc:00:00:04' }
	];
	const devRates = new Map([
		['phy0-ap0', { rx: 300, tx: 1200 }],
		['phy1-ap0', { rx: 1000, tx: 8000 }],
		['phy1-ap1', { rx: 500, tx: 2000 }]
	]);

	const model = plain(M.build({
		board: { hostname: 'TriBand' },
		info: { uptime: 120 },
		ifs: [{ interface: 'lan', up: true, proto: 'static', device: 'br-lan', l3_device: 'br-lan', 'ipv4-address': [{ address: '192.168.1.1', mask: 24 }], route: [] }],
		devs: {},
		wireless, stations, devRates
	}));

	assert.equal(model.radios.length, 4);
	assert.equal(model.networks.length, 0, 'logical networks list is only surfaced for pure wired routers');

	const [r0, r1, r2, r3] = model.radios;
	assert.equal(r0.gen, 'Wi-Fi 4');
	assert.equal(r0.totalClients, 1);
	assert.deepEqual(r0.rate, { down: 1200, up: 300 }, 'AP tx is client download, rx is client upload');

	assert.equal(r1.gen, 'Wi-Fi 6');
	assert.equal(r1.totalClients, 3);
	assert.deepEqual(r1.rate, { down: 10000, up: 1500 }, 'radio rate sums SSID rates');
	assert.equal(r1.ssids.length, 2);
	assert.equal(r1.ssids[0].open, false);
	assert.deepEqual(r1.ssids[0].rate, { down: 8000, up: 1000 });
	assert.equal(r1.ssids[1].open, true, 'active unencrypted SSID marked open');
	assert.equal(r1.ssids[1].clients, 1);

	assert.equal(r2.gen, 'Wi-Fi 6E');
	assert.equal(r2.totalClients, 0);

	assert.equal(r3.gen, 'Wi-Fi 7');
	assert.equal(r3.up, false);
	assert.equal(r3.totalClients, null);
});

test('topologyModel.updateRates computes monotonic Byte/s deltas and rejects wraps or spikes', () => {
	const C = loadAll();
	const M = C.topologyModel;

	const t1 = M.updateRates(null, { wan: { statistics: { rx_bytes: 10000, tx_bytes: 5000 } } }, 1000);
	assert.equal(t1.rates.size, 0, 'first sample establishes baseline only');

	const t2 = M.updateRates(t1.next, { wan: { statistics: { rx_bytes: 30000, tx_bytes: 15000 } } }, 3000);
	assert.deepEqual(plain(t2.rates.get('wan')), { rx: 10000, tx: 5000 });

	// Sub-second poll preserves baseline and skips rate calculation
	const tSub = M.updateRates(t2.next, { wan: { statistics: { rx_bytes: 35000, tx_bytes: 17000 } } }, 3500);
	assert.equal(tSub.rates.has('wan'), false);
	assert.equal(tSub.next.get('wan').at, 3000);

	// Counter reset (lower value) drops rate safely
	const t3 = M.updateRates(t2.next, { wan: { statistics: { rx_bytes: 500, tx_bytes: 200 } } }, 5000);
	assert.equal(t3.rates.has('wan'), false);

	// Stale interval > 15s (suspended tab) resets safely
	const t4 = M.updateRates(t3.next, { wan: { statistics: { rx_bytes: 50000, tx_bytes: 50000 } } }, 25000);
	assert.equal(t4.rates.has('wan'), false);

	// Unrealistic spike (> 50 GB/s) rejected safely
	const t5 = M.updateRates(t4.next, { wan: { statistics: { rx_bytes: 50000 + 200e9, tx_bytes: 50000 } } }, 27000);
	assert.equal(t5.rates.has('wan'), false);

	// Backward clock step (dt < 0) drops delta AND resets baseline so subsequent valid sample computes normally
	const tBack = M.updateRates(t5.next, { wan: { statistics: { rx_bytes: 60000, tx_bytes: 55000 } } }, 20000);
	assert.equal(tBack.rates.has('wan'), false);
	assert.equal(tBack.next.get('wan').at, 20000, 'backward clock step resets stored timestamp');
	const tRecover = M.updateRates(tBack.next, { wan: { statistics: { rx_bytes: 70000, tx_bytes: 65000 } } }, 22000);
	assert.deepEqual(plain(tRecover.rates.get('wan')), { rx: 5000, tx: 5000 }, 'sample after backward clock step computes normally');

	// Non-finite now is ignored cleanly
	for (const badNow of [NaN, Infinity, -Infinity, undefined, null]) {
		const tBad = M.updateRates(tRecover.next, { wan: { statistics: { rx_bytes: 80000, tx_bytes: 70000 } } }, badNow);
		assert.equal(tBad.rates.size, 0);
		assert.equal(tBad.next.size, 0);
	}
});

test('topologyModel helper functions and empty/fallback edge cases behave defensively', () => {
	const C = loadAll();
	const M = C.topologyModel;

	// Speed parsing and formatting
	assert.deepEqual(plain(M.parseSpeed('2500F')), { mbps: 2500, duplex: 'full' });
	assert.deepEqual(plain(M.parseSpeed('100H')), { mbps: 100, duplex: 'half' });
	assert.deepEqual(plain(M.parseSpeed('1000')), { mbps: 1000, duplex: null });
	assert.equal(M.parseSpeed('0F'), null);
	assert.equal(M.parseSpeed('unknown'), null);
	assert.equal(M.formatSpeed(M.parseSpeed('2500F')), '2.5G FD');
	assert.equal(M.formatSpeed(M.parseSpeed('100H')), '100M HD');
	assert.equal(M.formatSpeed(M.parseSpeed('1000')), '1G');
	assert.equal(M.formatSpeed(null), '');

	// NAT classification boundaries
	assert.equal(M.lineNat({ isWan: true, ipv4: ['10.0.0.2/8'] }), 'private');
	assert.equal(M.lineNat({ isWan: true, ipv4: ['172.16.0.1/16'] }), 'private');
	assert.equal(M.lineNat({ isWan: true, ipv4: ['172.31.255.1/16'] }), 'private');
	assert.equal(M.lineNat({ isWan: true, ipv4: ['172.15.0.1/16'] }), null);
	assert.equal(M.lineNat({ isWan: true, ipv4: ['172.32.0.1/16'] }), null);
	assert.equal(M.lineNat({ isWan: true, ipv4: ['100.64.0.1/10'] }), 'shared');
	assert.equal(M.lineNat({ isWan: true, ipv4: ['100.127.255.1/10'] }), 'shared');
	assert.equal(M.lineNat({ isWan: true, ipv4: ['100.63.0.1/10'] }), null);
	assert.equal(M.lineNat({ isWan: true, ipv4: ['100.128.0.1/10'] }), null);
	assert.equal(M.lineNat({ isWan: true, ipv4: ['192.168.1.2/24', '203.0.113.5/24'] }), null, 'public + private is not NAT-only');
	assert.equal(M.lineNat({ isWan: false, ipv4: ['192.168.1.2/24'] }), null);

	// Empty build() returns safe baseline
	const empty = plain(M.build());
	assert.equal(empty.mode, 'router');
	assert.equal(empty.router.hostname, 'OpenWrt');
	assert.equal(empty.router.online, false);
	assert.deepEqual(empty.uplinks, []);
	assert.deepEqual(empty.radios, []);
	assert.equal(empty.wired.mode, 'aggregate');
	assert.equal(empty.wired.totalCount, null);
	assert.equal(empty.totalDevices, null);

	// build() resolves wired client ports from FDB even when device objects omit port
	const fdbOnly = plain(M.build({
		ifs: [{ interface: 'lan', up: true, proto: 'static', device: 'br-lan', l3_device: 'br-lan', route: [] }],
		devs: { lan1: { devtype: 'dsa', up: true, carrier: true, speed: '1000F' } },
		devices: [{ macaddr: '00:11:22:33:44:55', hostname: 'Server', wifi: null, gateway: false }],
		fdb: [{ mac: '00:11:22:33:44:55', port: 'lan1', bridge: 'br-lan', seen: 2 }],
		crowded: false
	}));
	assert.equal(fdbOnly.wired.mode, 'ports');
	assert.equal(fdbOnly.wired.ports.length, 1);
	assert.equal(fdbOnly.wired.ports[0].port, 'lan1');
	assert.equal(fdbOnly.wired.ports[0].count, 1);
});

test('topologyModel keeps offline router in router mode with wan down and lan up', () => {
	const C = loadAll();
	const M = C.topologyModel;

	const devs = {
		wan: { devtype: 'dsa', up: true, carrier: false, speed: '1000F' },
		'br-lan': { type: 'bridge', up: true, 'bridge-members': ['lan1'] },
		lan1: { devtype: 'dsa', up: true, carrier: true, speed: '1000F' }
	};
	const ifs = [
		{ interface: 'loopback', up: true, proto: 'static', device: 'lo', l3_device: 'lo', route: [] },
		{ interface: 'lan', up: true, proto: 'static', device: 'br-lan', l3_device: 'br-lan', 'ipv4-address': [{ address: '192.168.1.1', mask: 24 }], route: [] },
		{ interface: 'wan', up: false, proto: 'pppoe', device: 'wan', route: [] }
	];

	const model = plain(M.build({ board: { hostname: 'OfflineRouter' }, info: { uptime: 300 }, ifs, devs }));
	assert.equal(model.mode, 'router', 'offline router with wan down must never flip to AP mode');
	assert.equal(model.router.online, false);
	assert.equal(model.router.ip, '192.168.1.1');
	assert.equal(model.uplinks.length, 1);
	assert.equal(model.uplinks[0].iface, 'wan');
	assert.equal(model.uplinks[0].up, false);
	assert.deepEqual(model.networks.map((n) => n.name), ['lan'], 'lan remains in pure-wired networks when wan is down');
});

test('topologyModel excludes VLAN-tagged WAN parents and swconfig base CPU ports from activePorts and wired.rate', () => {
	const C = loadAll();
	const M = C.topologyModel;

	// Case 1: VLAN-tagged WAN (wan.35 over physical wan)
	const vlanDevs = {
		wan: { devtype: 'dsa', up: true, carrier: true, speed: '2500F' },
		'wan.35': { devtype: 'vlan', parent: 'wan', up: true, carrier: true },
		'br-lan': { type: 'bridge', up: true, 'bridge-members': ['lan1'] },
		lan1: { devtype: 'dsa', up: true, carrier: true, speed: '1000F' }
	};
	const vlanIfs = [
		{ interface: 'wan', up: true, proto: 'dhcp', device: 'wan.35', l3_device: 'wan.35', 'ipv4-address': [{ address: '203.0.113.5', mask: 24 }], route: [{ target: '0.0.0.0', mask: 0 }] },
		{ interface: 'lan', up: true, proto: 'static', device: 'br-lan', l3_device: 'br-lan', 'ipv4-address': [{ address: '192.168.1.1', mask: 24 }], route: [] }
	];
	const vlanRates = new Map([
		['wan', { rx: 90000, tx: 80000 }],
		['lan1', { rx: 1000, tx: 4000 }]
	]);
	const vlanModel = plain(M.build({
		board: { hostname: 'VlanWan' }, info: { uptime: 60 },
		ifs: vlanIfs, devs: vlanDevs, devRates: vlanRates
	}));
	assert.deepEqual(vlanModel.wired.activePorts.map((p) => p.port), ['lan1'], 'physical parent of wan.35 excluded from activePorts');
	assert.deepEqual(vlanModel.wired.rate, { down: 4000, up: 1000 }, 'wan parent traffic excluded from wired.rate');

	// Case 2: swconfig base CPU port eth0 with switches['eth0.1']
	const swDevs = {
		eth0: { devtype: 'ethernet', up: true, carrier: true, speed: '1000F', 'link-supported': ['1000baseT-F'] },
		'eth0.1': { devtype: 'vlan', parent: 'eth0', up: true, carrier: true },
		'eth0.2': { devtype: 'vlan', parent: 'eth0', up: true, carrier: true },
		'br-lan': { type: 'bridge', up: true, 'bridge-members': ['eth0.1'] }
	};
	const swIfs = [
		{ interface: 'wan', up: true, proto: 'dhcp', device: 'eth0.2', l3_device: 'eth0.2', route: [{ target: '0.0.0.0', mask: 0 }] },
		{ interface: 'lan', up: true, proto: 'static', device: 'br-lan', l3_device: 'br-lan', 'ipv4-address': [{ address: '192.168.1.1', mask: 24 }], route: [] }
	];
	const switches = { 'eth0.1': { name: 'switch0', vlan: 1, ports: [{ num: 1 }, { num: 2 }] } };
	const swModel = plain(M.build({
		board: { hostname: 'SwBase' }, info: { uptime: 60 },
		ifs: swIfs, devs: swDevs, switches,
		devRates: new Map([['eth0', { rx: 50000, tx: 50000 }]])
	}));
	assert.deepEqual(swModel.wired.activePorts, [], 'swconfig base CPU port eth0 excluded from activePorts');
	assert.equal(swModel.wired.rate, null, 'swconfig base CPU port excluded from wired.rate');
});

test('topologyModel promotes DSA hw-tc-offload statsDev to conduit only when conduit is dedicated', () => {
	const C = loadAll();
	const M = C.topologyModel;

	const ifs = [
		{ interface: 'wan', up: true, proto: 'dhcp', device: 'wan', l3_device: 'wan', route: [{ target: '0.0.0.0', mask: 0 }] },
		{ interface: 'lan', up: true, proto: 'static', device: 'br-lan', l3_device: 'br-lan', 'ipv4-address': [{ address: '192.168.1.1', mask: 24 }], route: [] }
	];

	// Single-conduit DSA (MT7621 / MT7981): wan + lan1 share conduit eth0 -> keep statsDev = 'wan'
	const singleConduitDevs = {
		eth0: { devtype: 'ethernet', up: true, carrier: true },
		wan: { devtype: 'dsa', up: true, carrier: true, speed: '1000F', 'hw-tc-offload': true, conduit: 'eth0' },
		lan1: { devtype: 'dsa', up: true, carrier: true, speed: '1000F', conduit: 'eth0' },
		'br-lan': { type: 'bridge', up: true, 'bridge-members': ['lan1'] }
	};
	const singleModel = plain(M.build({ ifs, devs: singleConduitDevs }));
	assert.equal(singleModel.uplinks[0].statsDev, 'wan', 'shared DSA conduit does not hijack statsDev');

	// Dedicated WAN conduit (dual-GMAC MT7986): only wan uses eth1 -> promote statsDev = 'eth1'
	const dualConduitDevs = {
		eth0: { devtype: 'ethernet', up: true, carrier: true },
		eth1: { devtype: 'ethernet', up: true, carrier: true },
		wan: { devtype: 'dsa', up: true, carrier: true, speed: '2500F', 'hw-tc-offload': true, conduit: 'eth1' },
		lan1: { devtype: 'dsa', up: true, carrier: true, speed: '1000F', conduit: 'eth0' },
		'br-lan': { type: 'bridge', up: true, 'bridge-members': ['lan1'] }
	};
	const dualModel = plain(M.build({ ifs, devs: dualConduitDevs }));
	assert.equal(dualModel.uplinks[0].statsDev, 'eth1', 'dedicated DSA conduit promotes statsDev');
});

test('topologyModel recognizes non-wan-named router uplinks (PPPoE isp / DHCP fiber alongside lan)', () => {
	const C = loadAll();
	const M = C.topologyModel;

	const devs = {
		eth0: { devtype: 'ethernet', up: true, carrier: true, speed: '1000F', 'link-supported': ['1000baseT-F'] },
		'pppoe-isp': { devtype: 'ppp', up: true, carrier: true },
		'br-lan': { type: 'bridge', up: true, 'bridge-members': ['lan1'] },
		lan1: { devtype: 'dsa', up: true, carrier: true, speed: '1000F' }
	};

	// Case 1: PPPoE named 'isp'
	const ispModel = plain(M.build({
		ifs: [
			{ interface: 'lan', up: true, proto: 'static', device: 'br-lan', l3_device: 'br-lan', 'ipv4-address': [{ address: '192.168.10.1', mask: 24 }], route: [] },
			{ interface: 'isp', up: true, proto: 'pppoe', device: 'eth0', l3_device: 'pppoe-isp', 'ipv4-address': [{ address: '100.64.1.2', mask: 32 }], route: [{ target: '0.0.0.0', mask: 0 }] }
		],
		devs
	}));
	assert.equal(ispModel.mode, 'router');
	assert.equal(ispModel.router.ip, '192.168.10.1');
	assert.equal(ispModel.uplinks[0].isWan, true);
	assert.equal(ispModel.uplinks[0].nat, 'shared');

	// Case 2: DHCP named 'fiber' alongside separate 'lan'
	const fiberModel = plain(M.build({
		ifs: [
			{ interface: 'lan', up: true, proto: 'static', device: 'br-lan', l3_device: 'br-lan', 'ipv4-address': [{ address: '192.168.20.1', mask: 24 }], route: [] },
			{ interface: 'fiber', up: true, proto: 'dhcp', device: 'eth0', l3_device: 'eth0', 'ipv4-address': [{ address: '192.168.100.2', mask: 24 }], route: [{ target: '0.0.0.0', mask: 0, nexthop: '192.168.100.1' }] }
		],
		devs
	}));
	assert.equal(fiberModel.mode, 'router');
	assert.equal(fiberModel.router.ip, '192.168.20.1');
	assert.equal(fiberModel.uplinks[0].isWan, true);
	assert.equal(fiberModel.uplinks[0].nat, 'private');
});

test('topologyModel caps uplinks at MAX_LINES, reports overflowUplinks, and excludes excess uplinks from networks', () => {
	const C = loadAll();
	const M = C.topologyModel;

	const devs = {
		'br-lan': { type: 'bridge', up: true, 'bridge-members': ['lan1'] },
		lan1: { devtype: 'dsa', up: true, carrier: true, speed: '1000F' }
	};
	const ifs = [
		{ interface: 'lan', up: true, proto: 'static', device: 'br-lan', l3_device: 'br-lan', 'ipv4-address': [{ address: '192.168.1.1', mask: 24 }], route: [] }
	];
	for (let k = 1; k <= 6; k++) {
		const dev = 'eth' + k;
		devs[dev] = { devtype: 'ethernet', up: true, carrier: true, speed: '1000F', 'link-supported': ['1000baseT-F'] };
		ifs.push({
			interface: k === 1 ? 'wan' : 'wan' + k,
			up: true, proto: 'dhcp', device: dev, l3_device: dev, metric: k * 10,
			'ipv4-address': [{ address: `203.0.113.${k}`, mask: 24 }],
			route: [{ target: '0.0.0.0', mask: 0, nexthop: '203.0.113.254' }]
		});
	}

	const model = plain(M.build({ ifs, devs }));
	assert.equal(model.uplinks.length, M.MAX_LINES);
	assert.equal(model.overflowUplinks, 2);
	assert.deepEqual(model.networks.map((n) => n.name), ['lan'], 'excess uplinks beyond MAX_LINES do not leak into networks');
});

test('topologyModel excludes roamed Wi-Fi clients with stale wired FDB entries and resists malformed/prototype-key inputs', () => {
	const C = loadAll();
	const M = C.topologyModel;

	// Client roamed from lan1 (seen: 120) to phy1-ap0 (seen: 2) must not leave a stale wired ghost
	const roamedFdb = [
		{ mac: '00:11:22:33:44:88', port: 'lan1', bridge: 'br-lan', seen: 120 },
		{ mac: '00:11:22:33:44:88', port: 'phy1-ap0', bridge: 'br-lan', seen: 2 },
		{ mac: '00:11:22:33:44:77', port: 'lan2', bridge: 'br-lan', seen: 5 }
	];
	const resolved = plain(M.resolveFdbPorts({
		fdb: roamedFdb,
		devs: {
			lan1: { devtype: 'dsa', up: true, carrier: true },
			lan2: { devtype: 'dsa', up: true, carrier: true }
		},
		ifs: [{ interface: 'lan', up: true, proto: 'static', device: 'br-lan', l3_device: 'br-lan', route: [] }]
	}));
	assert.deepEqual(resolved, [{ mac: '00:11:22:33:44:77', port: 'lan2' }], 'freshest wireless FDB entry suppresses stale wired ghost');

	// Prototype-key and malformed ubus payloads do not throw or leak Object.prototype
	const malformed = plain(M.build({
		board: { hostname: 'Safe', board_name: 12345 },
		ifs: [
			{
				interface: 'wan', up: true, proto: 'dhcp', device: 'toString', l3_device: '__proto__',
				'ipv4-address': [{ address: '203.0.113.1', mask: null }],
				route: [{ target: '0.0.0.0', mask: null }]
			},
			{
				interface: 'lan', up: true, proto: 'static', device: 'constructor', l3_device: 'constructor',
				'ipv4-address': [{ address: '192.168.1.1', mask: 24 }],
				route: []
			}
		],
		devs: {},
		routes: [{ family: 99, dev: 'toString', metric: 1 }],
		devices: [
			{ macaddr: '00:11:22:33:44:66', hostname: 'Ghost', wifi: null, gateway: false, port: 'phy0-ap0' },
			{ macaddr: '00:11:22:33:44:67', hostname: 'MissingDev', wifi: null, gateway: false, port: 'lan9' }
		],
		fdb: [{ mac: '00:11:22:33:44:67', port: 'lan9', bridge: 'br-lan', seen: 1 }],
		crowded: false
	}));
	assert.equal(malformed.router.online, false, 'route with mask: null is not treated as /0 default route');
	assert.equal(malformed.router.model, '12345');
	assert.deepEqual(malformed.uplinks[0].ipv4, [], 'address with null mask is omitted from CIDRs');
	assert.equal(malformed.wired.ports.length, 1, 'wireless d.port is filtered out');
	assert.equal(malformed.wired.ports[0].port, 'lan9');
	assert.equal(malformed.wired.ports[0].carrier, null, 'port absent from devs reports carrier: null');

	// Non-Map prevMap in updateRates does not throw
	const nonMapRes = M.updateRates({ not: 'a map' }, { wan: { statistics: { rx_bytes: 100, tx_bytes: 50 } } }, 1000);
	assert.equal(nonMapRes.rates.size, 0);
	assert.equal(nonMapRes.next.get('wan').rx, 100);
});

test('topologyWires generates horizontal S-curves, mobile rounded elbows, non-crossing multi-WAN lanes and resampled keyframes', () => {
	const C = loadAll();
	const W = C.topologyWires;

	assert.equal(W.speedTier(0), 0);
	assert.equal(W.speedTier(5000), 0);
	assert.equal(W.speedTier(10000), 1);
	assert.equal(W.speedTier(1000000), 2);
	assert.equal(W.speedTier(20000000), 3);

	// Horizontal S-curve
	const a = { l: 0, r: 180, t: 20, b: 100, cy: 60 };
	const b = { l: 280, r: 460, t: 80, b: 160, cy: 120 };
	const horiz = W.curve(a, b);
	assert.match(horiz.d, /^M180\.0 60\.0C230\.0 60\.0 230\.0 120\.0 280\.0 120\.0$/);
	assert.equal(horiz.pts.length, 33);
	assert.deepEqual(plain(horiz.pts[0]), [180, 60]);
	assert.deepEqual(plain(horiz.pts[16]), [230, 90]);
	assert.deepEqual(plain(horiz.pts[32]), [280, 120]);

	// Vertical stacked elbow (phone layout)
	const top = { l: 0, r: 320, t: 0, b: 80, cy: 40 };
	const child = { l: 24, r: 320, t: 100, b: 160, cy: 130 };
	const elbow = W.curve(top, child);
	assert.match(elbow.d, /^M18\.0 80\.0V.*Q18\.0 130\.0 .*H24\.0$/);
	assert.deepEqual(plain(elbow.pts[0]), [18, 80]);
	assert.deepEqual(plain(elbow.pts[5]), [19.5, 128.5], 'quadratic corner midpoint matches B(0.5)');
	assert.deepEqual(plain(elbow.pts[elbow.pts.length - 1]), [24, 130]);

	// Multi-WAN extra line bends under router without crossing main rate capsule
	const wan2 = { l: 0, r: 180, t: 130, b: 200, cy: 165 };
	const router = { l: 320, r: 520, t: 20, b: 110, cy: 65 };
	const line0 = W.extraLine(wan2, router, 0);
	const line1 = W.extraLine(wan2, router, 1);
	const line50 = W.extraLine(wan2, router, 50);
	assert.match(line0.d, /^M180\.0 165\.0H.*V110\.0$/);
	assert.notEqual(line0.d, line1.d, 'subsequent WAN lines offset horizontally to avoid overlap');
	assert.equal(line50.d, 'M180.0 165.0H412.0Q420.0 165.0 420.0 157.0V110.0', 'large k clamps x2 at router midpoint');
	assert.deepEqual(plain(line50.pts[line50.pts.length - 1]), [420, 110]);

	// Resampling & WAAPI keyframes
	const rs = W.resample(horiz.pts, 8);
	assert.ok(rs.len > 100);
	assert.ok(rs.pts.length >= 10);
	assert.ok(Math.hypot(rs.pts[0][0] - 180, rs.pts[0][1] - 60) < 1e-6, 'resample preserves start point');
	const rsLast = rs.pts[rs.pts.length - 1];
	assert.ok(Math.hypot(rsLast[0] - 280, rsLast[1] - 120) < 1e-6, 'resample preserves end point');
	const expectedSpacing = rs.len / (rs.pts.length - 1);
	for (let i = 1; i < rs.pts.length; i++) {
		const dist = Math.hypot(rs.pts[i][0] - rs.pts[i - 1][0], rs.pts[i][1] - rs.pts[i - 1][1]);
		assert.ok(Math.abs(dist - expectedSpacing) < 0.25, `uniform arc-length spacing (got ${dist}, expected ~${expectedSpacing})`);
	}
	const kf = W.keyframes(rs.pts);
	assert.equal(kf.length, rs.pts.length);
	const kfRe = /^translate\(-?\d+\.\d{2}px, -?\d+\.\d{2}px\) rotate\(-?\d+\.\ddeg\)$/;
	kf.forEach((frame) => assert.match(frame.transform, kfRe));
	assert.ok(W.dotCount(2000) <= 16, 'dot count is capped for ultra-wide screens');
	assert.ok(W.playbackRate(3) > W.playbackRate(2) && W.playbackRate(2) > W.playbackRate(1));
});

test('topologyWires handles vertical straight connectors, stacked extraLine, degenerate resample, angle unwrapping, tripMs and invalid bounds', () => {
	const C = loadAll();
	const W = C.topologyWires;

	// speedTier boundaries & invalid inputs
	assert.equal(W.speedTier(-500), 0);
	assert.equal(W.speedTier(NaN), 0);
	assert.equal(W.speedTier(Infinity), 0);
	assert.equal(W.speedTier(null), 0);
	assert.equal(W.speedTier(undefined), 0);
	assert.equal(W.speedTier(6144), 0);
	assert.equal(W.speedTier(6145), 1);
	assert.equal(W.speedTier(625000), 1);
	assert.equal(W.speedTier(625001), 2);
	assert.equal(W.speedTier(12.5e6), 2);
	assert.equal(W.speedTier(12.5e6 + 1), 3);

	// Vertical straight connector (when child.l <= parent.l + 20)
	const parent = { l: 0, r: 320, t: 0, b: 80, cy: 40 };
	const directBelow = { l: 0, r: 320, t: 100, b: 180, cy: 140 };
	const straight = W.curve(parent, directBelow);
	assert.equal(straight.d, 'M18.0 80.0V100.0');
	assert.deepEqual(plain(straight.pts), [[18, 80], [18, 100]]);

	const nearBoundary = { l: 20, r: 320, t: 100, b: 180, cy: 140 };
	assert.equal(W.curve(parent, nearBoundary).d, 'M18.0 80.0V100.0', 'x2 === x1 + 2 stays vertical straight');

	// Zero-radius elbow fallback emits crisp V/H without zero-radius Q or duplicate corner points
	const zeroRadChild = { l: 40, r: 320, t: 50, b: 110, cy: 80 };
	const zeroRad = W.curve(parent, zeroRadChild);
	assert.equal(zeroRad.d, 'M18.0 80.0V80.0H40.0');
	assert.deepEqual(plain(zeroRad.pts), [[18, 80], [18, 80], [40, 80]]);

	// Stacked extraLine (secondary WAN indented above router in mobile layout)
	const stackedWan = { l: 48, r: 320, t: 60, b: 110, cy: 85 };
	const stackedRouter = { l: 0, r: 320, t: 130, b: 210, cy: 170 };
	const stacked = W.extraLine(stackedWan, stackedRouter, 0);
	assert.equal(stacked.d, 'M48.0 85.0H36.0Q28.0 85.0 28.0 93.0V130.0');
	assert.equal(stacked.pts.length, 11);

	// extraLine falls back to curve() when geometry cannot form a rounded elbow (rad <= 0 or non-offset alignment)
	const narrowStackedWan = { l: 24, r: 320, t: 60, b: 110, cy: 85 };
	assert.equal(W.extraLine(narrowStackedWan, stackedRouter, 0).d, W.curve(narrowStackedWan, stackedRouter).d);
	const alignedWan = { l: 0, r: 180, t: 20, b: 100, cy: 60 };
	const alignedRouter = { l: 320, r: 520, t: 20, b: 110, cy: 65 };
	assert.equal(W.extraLine(alignedWan, alignedRouter, 0).d, W.curve(alignedWan, alignedRouter).d);

	// Degenerate / empty / invalid resample inputs
	for (const bad of [null, undefined, 'pts', [], [[10, 20]], [[5, 5], [5, 5], [5, 5]], [[0, 0], [Infinity, 0]], [[0, 0], [NaN, 10]]]) {
		assert.deepEqual(plain(W.resample(bad, 8)), { pts: [], len: 0 });
	}
	assert.deepEqual(plain(W.keyframes(null)), []);
	assert.deepEqual(plain(W.keyframes([])), []);

	// Invalid step falls back to default step (8)
	const fallbackStep = W.resample([[0, 0], [80, 0]], 0);
	assert.equal(fallbackStep.len, 80);
	assert.equal(fallbackStep.pts.length, 11);
	assert.equal(W.resample([[0, 0], [80, 0]], -4).pts.length, 11);
	assert.equal(W.resample([[0, 0], [80, 0]], NaN).pts.length, 11);

	// Leading and trailing duplicate points preserve true tangent angle (never collapse to 0°)
	const leadDup = W.resample([[0, 0], [0, 0], [0, 40]], 10);
	assert.equal(leadDup.len, 40);
	assert.ok(Math.abs(leadDup.pts[0][2] - 90) < 0.01, 'leading duplicate inherits forward segment tangent');

	const trailDup = W.resample([[0, 0], [0, 40], [0, 40]], 10);
	assert.equal(trailDup.len, 40);
	assert.ok(Math.abs(trailDup.pts[trailDup.pts.length - 1][2] - 90) < 0.01, 'trailing duplicate preserves previous segment tangent');

	// Tight vertical extraLine whose Q curve ends exactly on y2 produces trailing duplicate; final tangent points upward (~ -90°)
	const tightWan = { l: 0, r: 180, t: 108, b: 120, cy: 114 };
	const tightRouter = { l: 320, r: 520, t: 20, b: 110, cy: 65 };
	const tightRs = W.resample(W.extraLine(tightWan, tightRouter, 0).pts, 4);
	assert.ok(tightRs.pts[tightRs.pts.length - 1][2] < -60, 'tight upward corner endpoint tangent stays upward, not 0°');

	// Angle unwrapping across ±180° branch cut (both +170° -> -170° and -170° -> +170°)
	const crossPosToNeg = W.resample([[100, 100], [0, 117.6327], [-100, 100]], 20);
	for (let i = 1; i < crossPosToNeg.pts.length; i++) {
		const diff = Math.abs(crossPosToNeg.pts[i][2] - crossPosToNeg.pts[i - 1][2]);
		assert.ok(diff <= 45, `angle step across +180° stays continuous (got ${diff})`);
	}
	assert.ok(crossPosToNeg.pts[crossPosToNeg.pts.length - 1][2] > 180, 'unwraps +170° -> -170° to > 180°');

	const crossNegToPos = W.resample([[100, 100], [0, 82.3673], [-100, 100]], 20);
	for (let i = 1; i < crossNegToPos.pts.length; i++) {
		const diff = Math.abs(crossNegToPos.pts[i][2] - crossNegToPos.pts[i - 1][2]);
		assert.ok(diff <= 45, `angle step across -180° stays continuous (got ${diff})`);
	}
	assert.ok(crossNegToPos.pts[crossNegToPos.pts.length - 1][2] < -180, 'unwraps -170° -> +170° to < -180°');

	// tripMs, dotCount and playbackRate edge cases
	assert.equal(W.tripMs(36), 1800);
	assert.equal(W.tripMs(72), 3600);
	for (const badLen of [0, -10, NaN, Infinity, -Infinity, null, undefined]) {
		assert.equal(W.tripMs(badLen), 1800, `tripMs(${String(badLen)}) falls back to base period`);
		assert.equal(W.dotCount(badLen), 1, `dotCount(${String(badLen)}) falls back to 1`);
	}
	assert.equal(W.dotCount(5), 1);
	assert.equal(W.dotCount(100), 5);
	assert.equal(W.dotCount(2000), 16);

	assert.equal(W.playbackRate(1), 1);
	assert.equal(W.playbackRate(0), 1);
	assert.equal(W.playbackRate(99), 1);
	assert.equal(W.playbackRate('toString'), 1);
	assert.equal(W.playbackRate(null), 1);
});

test('topologyWires.resample caps sample count for tiny steps and avoids intermediate length overflow', () => {
	const C = loadAll();
	const W = C.topologyWires;

	const horiz = W.curve(
		{ l: 0, r: 180, t: 20, b: 100, cy: 60 },
		{ l: 280, r: 460, t: 80, b: 160, cy: 120 }
	);

	// Guard against hanging before cap is implemented: 0.05 fails immediately if uncapped
	const rsDense = W.resample(horiz.pts, 0.05);
	assert.ok(rsDense.pts.length <= 513, `dense resample capped at <= 513 samples (got ${rsDense.pts.length})`);

	// Extreme tiny step caps cleanly at <= 513 samples without hanging
	const rsExtreme = W.resample(horiz.pts, 1e-9);
	assert.ok(rsExtreme.pts.length <= 513, `extreme tiny step capped at <= 513 samples (got ${rsExtreme.pts.length})`);
	assert.ok(Math.hypot(rsExtreme.pts[0][0] - 180, rsExtreme.pts[0][1] - 60) < 1e-6);
	const last = rsExtreme.pts[rsExtreme.pts.length - 1];
	assert.ok(Math.hypot(last[0] - 280, last[1] - 120) < 1e-6);

	// Large finite length avoids len * i intermediate overflow to Infinity
	const rsHuge = W.resample([[0, 0], [1e307, 0]], 5e305);
	assert.equal(rsHuge.pts.length, 21);
	assert.ok(rsHuge.pts.every((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]) && Number.isFinite(p[2])));
});
